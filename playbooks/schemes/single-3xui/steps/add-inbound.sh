# shellcheck shell=bash
# 通过面板 API 创建 VLESS + Reality + Vision 入站。
# 入站 JSON 由编排器在本地生成（含 Reality 私钥），以 base64 放在 SECRET_INBOUND_JSON_B64。
# ufw 已开启时（不论本方案是否管理防火墙）通过适配层放行节点端口，并把端口记到状态目录，供 reset 撤销。
# 输入：WITH_INBOUND_PORT（优先；relay-landing 复用时传入）或 IN_INBOUND_PORT、IN_REMARK、SECRET_PANEL_PORT、SECRET_PANEL_BASE_PATH、SECRET_INBOUND_JSON_B64

XUI_BIN=/usr/local/x-ui/x-ui
INB_FW_FILE="${VP_STATE_DIR}/fw-inbound-port"
# 入站端口：with.inboundPort 优先，没有再用方案输入 inboundPort
INB_PORT="${WITH_INBOUND_PORT:-${IN_INBOUND_PORT:-}}"
INB_TAG="vps-pilot-${INB_PORT}"

inb__api_base() {
  printf 'http://127.0.0.1:%s/%s/panel/api' "$SECRET_PANEL_PORT" "$SECRET_PANEL_BASE_PATH"
}

# 每次需要时轮换一个专用 Token（名为 vps-pilot），不影响用户自己创建的 Token
inb__token() {
  "$XUI_BIN" setting -getApiToken -tokenName vps-pilot </dev/null 2>/dev/null |
    awk '/^apiToken:/ && !f {print $2; f = 1}'
}

# inb__api <METHOD> <path> [body-file]
# Token 写进 0600 临时文件，用 -H @文件 传给 curl（不出现在进程参数里），用完立即删除
inb__api() {
  local method="$1" path="$2" body="${3:-}" hdr rc=0
  hdr="$(mktemp)"
  chmod 600 "$hdr"
  printf 'Authorization: Bearer %s\n' "$INB_TOKEN" >"$hdr"
  local args=(-fsS --max-time 20 -X "$method" -H "@${hdr}")
  if [[ -n "$body" ]]; then
    args+=(-H 'Content-Type: application/json' --data-binary "@${body}")
  fi
  curl "${args[@]}" "$(inb__api_base)${path}" </dev/null || rc=$?
  rm -f "$hdr"
  return "$rc"
}

# 输出本工具创建的入站（按 tag 匹配）的 JSON，没有则输出空
inb__ours() {
  inb__api GET /inbounds/list | jq -c --arg tag "$INB_TAG" '.obj[]? | select(.tag == $tag)'
}

# 端口被其他入站占用（不是我们的）。只有占用 TCP 的入站才算冲突：纯 UDP 的入站
# （hysteria、wireguard、amneziawg、tuic，以及传输层为 kcp / quic 的入站，与 3x-ui port_conflict.go 的判定一致）
# 可以和 TCP 入站共用端口号，例如同端口的 Hysteria2 入站（add-hysteria2 创建）。
inb__port_taken_by_other() {
  inb__api GET /inbounds/list |
    jq -e --argjson port "$INB_PORT" --arg tag "$INB_TAG" "$VP_JQ_ASOBJ"'
      def udp_only:
        (.protocol | IN("hysteria", "wireguard", "amneziawg", "tuic")) or
        (((.streamSettings | asobj) | .network // "") | IN("kcp", "quic"));
      [.obj[]? | select(.port == $port and .tag != $tag and (udp_only | not))] | length > 0' >/dev/null
}

inb__xray_listening() {
  ss -Hltnp "sport = :${INB_PORT}" | grep xray >/dev/null
}

# 入站里决定凭据的字段（客户端 UUID / Reality 私钥 / short id）。
# 面板可能补充其他字段，所以只比这几个；settings / streamSettings 在不同 3x-ui 版本里
# 形态不同（提交时是字符串，取回的列表接口给的是对象），统一用 asobj 归一化。
inb__key_fields() {
  jq -c "$VP_JQ_ASOBJ"'
    [.port, .protocol, .enable,
    (.settings | asobj | .clients[0].id),
    (.streamSettings | asobj | .realitySettings.privateKey),
    (.streamSettings | asobj | .realitySettings.shortIds[0])]'
}

# 面板里的入站与本地生成的期望一致（凭据一致才认为“已经是这个节点”）。
# jq 解析失败（输出为空）一律当作“不一致”，不能因为两边都读不出来就判成一致。
inb__inbound_matches() {
  local want ours_fields want_fields
  want="$(base64 -d <<<"${SECRET_INBOUND_JSON_B64:-}")" || return 1
  want_fields="$(inb__key_fields <<<"$want")" || return 1
  ours_fields="$(inb__key_fields <<<"$1")" || return 1
  [[ -n "$want_fields" && -n "$ours_fields" && "$ours_fields" == "$want_fields" ]]
}

# ufw 已开启时放行节点端口（幂等）
inb__fw_open() {
  local ufw_conf="${UFW_DEFAULT_CONF:-/etc/default/ufw}"
  if fw_is_active; then
    if [[ "${WITH_IPV6:-false}" =~ ^(true|1|yes|on)$ ]] && [[ -f "$ufw_conf" ]] &&
      grep -Eq '^[[:space:]]*IPV6[[:space:]]*=[[:space:]]*no\b' "$ufw_conf"; then
      vp_warn "已开启 IPv6 入口，但 ${ufw_conf} 中 IPV6=no，ufw 可能不会放行 IPv6 流量"
    fi
    # 规则原来就有（用户自己加的）时不记录，reset 不会删它
    if ! fw_allows_tcp_anywhere "$INB_PORT"; then
      # 先记录再放行：中途中断时 reset 也能撤销（删除不存在的规则无害）
      mkdir -p "$VP_STATE_DIR"
      printf '%s\n' "$INB_PORT" >>"$INB_FW_FILE"
      fw_allow_tcp "$INB_PORT"
    fi
  fi
}

step_check() {
  INB_TOKEN="$(inb__token || true)"
  [[ -n "$INB_TOKEN" ]] || return 1
  local ours
  ours="$(inb__ours)" || return 1
  if fw_is_active && ! fw_allows_tcp_anywhere "$INB_PORT"; then
    return 1
  fi
  [[ -n "$ours" ]] && [[ "$(jq -r '.enable' <<<"$ours")" == "true" ]] &&
    inb__inbound_matches "$ours" && inb__xray_listening
}

step_apply() {
  [[ "$INB_PORT" =~ ^[0-9]+$ ]] || vp_fail E_INBOUND_PORT_MISSING "缺少入站端口（with.inboundPort 或方案输入 inboundPort）"
  INB_TOKEN="$(inb__token || true)"
  [[ -n "$INB_TOKEN" ]] || vp_fail E_XUI_API_TOKEN "无法获取面板 API Token"
  inb__api GET /inbounds/list >/dev/null || vp_fail E_XUI_API "面板 API 无法访问：$(inb__api_base)"

  if inb__port_taken_by_other; then
    vp_fail E_PORT_IN_USE "端口 ${INB_PORT} 已被面板里的其他入站使用"
  fi
  if ss -Hltnp "sport = :${INB_PORT}" | grep . >/dev/null && ! inb__xray_listening; then
    vp_fail E_PORT_IN_USE "端口 ${INB_PORT} 已被其他程序占用：$(ss -Hltnp "sport = :${INB_PORT}" | awk 'NR == 1')"
  fi

  # 之前创建过但状态不对（断点续跑），删掉重建，保证与本地密钥库一致
  local ours id
  ours="$(inb__ours)" || vp_fail E_XUI_API "面板 API 无法访问"
  if [[ -n "$ours" ]]; then
    id="$(jq -r '.id' <<<"$ours")"
    vp_log "删除旧的入站 #${id} 后重建"
    inb__api POST "/inbounds/del/${id}" >/dev/null || vp_fail E_XUI_API "删除旧入站失败"
  fi

  local body resp
  body="$(mktemp)"
  chmod 600 "$body"
  base64 -d <<<"$SECRET_INBOUND_JSON_B64" >"$body"
  resp="$(inb__api POST /inbounds/add "$body" || true)"
  rm -f "$body"
  if [[ "$(jq -r '.success // false' <<<"$resp" 2>/dev/null)" != "true" ]]; then
    vp_fail E_XUI_ADD_INBOUND "创建入站失败：$(jq -r '.msg // empty' <<<"$resp" 2>/dev/null || echo "$resp")"
  fi
  inb__fw_open
}

step_verify() {
  INB_TOKEN="${INB_TOKEN:-$(inb__token || true)}"
  [[ -n "$INB_TOKEN" ]] || vp_fail E_XUI_API_TOKEN "无法获取面板 API Token"
  local ours
  ours="$(inb__ours)" || vp_fail E_XUI_API "面板 API 无法访问"
  [[ -n "$ours" ]] || vp_fail E_XUI_INBOUND_MISSING "面板里找不到入站 ${INB_TAG}"
  [[ "$(jq -r '.enable' <<<"$ours")" == "true" ]] || vp_fail E_XUI_INBOUND_DISABLED "入站未启用"
  # 面板会在后台任务里重启 xray，最多等 90 秒
  if ! vp_wait_until 90 3 inb__xray_listening; then
    vp_fail E_XRAY_NOT_LISTENING "xray 没有在 ${INB_PORT} 端口监听，查看日志：journalctl -u x-ui -n 100"
  fi
  if fw_is_active && ! fw_allows_tcp_anywhere "$INB_PORT"; then
    vp_fail E_FW_RULE_MISSING "ufw 已开启，但节点端口 ${INB_PORT}/tcp 没有放行"
  fi
  vp_fact inbound_id "$(jq -r '.id' <<<"$ours")"
  vp_fact inbound_tag "$INB_TAG"
}
