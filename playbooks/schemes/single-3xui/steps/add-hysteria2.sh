# shellcheck shell=bash
# 通过面板 API 创建 Hysteria2 入站（3x-ui 自带的 hysteria 入站，Xray 原生实现，version 2）。
# 端口号与 Reality 相同（UDP）；证书是自签 ECDSA P-256（10 年，CN / SAN = Reality 伪装目标域名），
# 客户端用证书指纹钉扎（pinSHA256），不用 insecure。masquerade 反代到伪装目标，不开混淆、不做端口跳跃、不声明带宽。
# 入站 JSON 由编排器在本地生成（含 hy2 密码），以 base64 放在 SECRET_HY2_INBOUND_JSON_B64。
# 证书目录 /etc/x-ui/vps-pilot-hy2（0700，key 0600）：已存在且 CN 与当前伪装目标一致时复用（指纹不变）。
# ufw 已开启时通过适配层放行 UDP 端口，并把端口记到状态目录（fw-inbound-udp-port），供 reset 撤销。
# 输出事实：hy2_pin_sha256（冒号分隔大写十六进制）、hy2_cert_b64（证书 PEM 的 base64，公开内容）、hy2_sni、hy2_inbound_tag。
# 输入：WITH_INBOUND_PORT（优先；relay-landing 复用时传入）或 IN_INBOUND_PORT、IN_REALITY_TARGET、
#       SECRET_PANEL_PORT、SECRET_PANEL_BASE_PATH、SECRET_HY2_INBOUND_JSON_B64

XUI_BIN=/usr/local/x-ui/x-ui
HY2_DIR=/etc/x-ui/vps-pilot-hy2
HY2_FW_FILE="${VP_STATE_DIR}/fw-inbound-udp-port"
HY2_PORT="${WITH_INBOUND_PORT:-${IN_INBOUND_PORT:-}}"
HY2_TAG="vps-pilot-hy2-${HY2_PORT}"
# 同端口号的 Reality（TCP）入站的 tag，不算端口冲突
HY2_REALITY_TAG="vps-pilot-${HY2_PORT}"
HY2_CERT_NEW=0

hy2__crt() { printf '%s/server.crt' "$HY2_DIR"; }
hy2__key() { printf '%s/server.key' "$HY2_DIR"; }

hy2__api_base() {
  printf 'http://127.0.0.1:%s/%s/panel/api' "$SECRET_PANEL_PORT" "$SECRET_PANEL_BASE_PATH"
}

# 每次需要时轮换一个专用 Token（名为 vps-pilot），不影响用户自己创建的 Token
hy2__token() {
  "$XUI_BIN" setting -getApiToken -tokenName vps-pilot </dev/null 2>/dev/null |
    awk '/^apiToken:/ && !f {print $2; f = 1}'
}

# hy2__api <METHOD> <path> [body-file]
# Token 写进 0600 临时文件，用 -H @文件 传给 curl（不出现在进程参数里），用完立即删除
hy2__api() {
  local method="$1" path="$2" body="${3:-}" hdr rc=0
  hdr="$(mktemp)"
  chmod 600 "$hdr"
  printf 'Authorization: Bearer %s\n' "$HY2_TOKEN" >"$hdr"
  local args=(-fsS --max-time 20 -X "$method" -H "@${hdr}")
  if [[ -n "$body" ]]; then
    args+=(-H 'Content-Type: application/json' --data-binary "@${body}")
  fi
  curl "${args[@]}" "$(hy2__api_base)${path}" </dev/null || rc=$?
  rm -f "$hdr"
  return "$rc"
}

# 输出本工具创建的 Hysteria2 入站（按 tag 匹配）的 JSON，没有则输出空
hy2__ours() {
  hy2__api GET /inbounds/list | jq -c --arg tag "$HY2_TAG" '.obj[]? | select(.tag == $tag)'
}

# 端口被其他入站占用（不是我们的 hy2 入站，也不是同端口号的 Reality 入站）
hy2__port_taken_by_other() {
  hy2__api GET /inbounds/list |
    jq -e --argjson port "$HY2_PORT" --arg tag "$HY2_TAG" --arg rtag "$HY2_REALITY_TAG" \
      '[.obj[]? | select(.port == $port and .tag != $tag and .tag != $rtag)] | length > 0' >/dev/null
}

hy2__xray_listening() {
  ss -Hlunp "sport = :${HY2_PORT}" | grep xray >/dev/null
}

# 入站里决定行为的字段（面板可能补充其他字段，所以不整体比较）
# settings / streamSettings 在不同 3x-ui 版本里形态不同：提交时要字符串，取回的列表接口给的是对象，
# 所以统一用 asobj 归一化（字符串则解析，对象直接用，其他形态按空对象处理）。
hy2__key_fields() {
  jq -c "$VP_JQ_ASOBJ"'
    [.port, .protocol, .enable,
    (.settings | asobj | .clients[0].auth),
    (.streamSettings | asobj | [.network, .security, .tlsSettings.alpn,
      .tlsSettings.certificates[0].certificateFile, .tlsSettings.certificates[0].keyFile,
      .hysteriaSettings.masquerade.url])]'
}

# hy2__inbound_matches <ours-json>：面板里的入站与本地生成的期望一致
# jq 解析失败（输出为空）一律当作“不一致”，不能因为两边都读不出来就判成一致。
hy2__inbound_matches() {
  local want ours_fields want_fields
  want="$(base64 -d <<<"$SECRET_HY2_INBOUND_JSON_B64")" || return 1
  want_fields="$(hy2__key_fields <<<"$want")" || return 1
  ours_fields="$(hy2__key_fields <<<"$1")" || return 1
  [[ -n "$want_fields" && -n "$ours_fields" && "$ours_fields" == "$want_fields" ]]
}

# 面板返回的入站里 settings / streamSettings 的形态（排查不一致时用）
hy2__ours_shape() {
  jq -r '"settings=\(.settings | type) streamSettings=\(.streamSettings | type)"' <<<"$1" 2>/dev/null ||
    echo "无法解析"
}

# 路径的权限恰好是给定的八进制模式（find -perm 在 GNU / BSD 上写法一致）
hy2__mode_is() {
  [[ -n "$(find "$1" -maxdepth 0 -perm "$2" 2>/dev/null)" ]]
}

# 证书的 CN（输出空表示读不到）
hy2__cert_cn() {
  local subj
  subj="$(openssl x509 -in "$(hy2__crt)" -noout -subject -nameopt RFC2253 </dev/null 2>/dev/null)" || return 0
  if [[ "$subj" =~ (^|[=,[:space:]])CN=([^,]+) ]]; then
    printf '%s' "${BASH_REMATCH[2]}"
  fi
}

# 证书和私钥都在、CN 是当前伪装目标、与私钥成对、至少还有 30 天有效期
hy2__cert_ok() {
  local crt key
  crt="$(hy2__crt)"
  key="$(hy2__key)"
  [[ -s "$crt" && -s "$key" ]] || return 1
  [[ "$(hy2__cert_cn)" == "$IN_REALITY_TARGET" ]] || return 1
  openssl x509 -in "$crt" -noout -checkend 2592000 </dev/null >/dev/null 2>&1 || return 1
  [[ "$(openssl x509 -in "$crt" -noout -pubkey </dev/null 2>/dev/null)" == \
    "$(openssl pkey -in "$key" -pubout </dev/null 2>/dev/null)" ]]
}

# 权限：目录 0700、私钥 0600
hy2__perms_ok() {
  hy2__mode_is "$HY2_DIR" 700 && hy2__mode_is "$(hy2__key)" 600
}

# 生成自签证书（先写临时文件再替换，中途失败不留下半成品）
hy2__gen_cert() {
  local key crt
  key="$(hy2__key)"
  crt="$(hy2__crt)"
  vp_log "生成自签证书（ECDSA P-256，10 年，CN=${IN_REALITY_TARGET}）"
  mkdir -p "$HY2_DIR"
  chmod 700 "$HY2_DIR"
  (
    umask 077
    openssl ecparam -genkey -name prime256v1 -noout -out "${key}.new" </dev/null 2>/dev/null
  ) || vp_fail E_HY2_CERT "生成私钥失败（openssl ecparam）"
  openssl req -new -x509 -sha256 -days 3650 -key "${key}.new" \
    -subj "/CN=${IN_REALITY_TARGET}" -addext "subjectAltName=DNS:${IN_REALITY_TARGET}" \
    -out "${crt}.new" </dev/null 2>/dev/null || vp_fail E_HY2_CERT "生成自签证书失败（openssl req）"
  chmod 600 "${key}.new"
  chmod 644 "${crt}.new"
  mv -f "${key}.new" "$key"
  mv -f "${crt}.new" "$crt"
  HY2_CERT_NEW=1
}

# 证书不满足要求时（不存在 / CN 变了 / 临近过期 / 不成对）才重新生成；满足时只修正权限
hy2__ensure_cert() {
  if hy2__cert_ok; then
    vp_log "复用已有证书（CN 与伪装目标一致，指纹不变）"
    chmod 700 "$HY2_DIR"
    chmod 600 "$(hy2__key)"
  else
    hy2__gen_cert
  fi
}

# ufw 已开启时放行 UDP 端口（幂等）
hy2__fw_open() {
  local ufw_conf="${UFW_DEFAULT_CONF:-/etc/default/ufw}"
  if fw_is_active; then
    if [[ "${WITH_IPV6:-false}" =~ ^(true|1|yes|on)$ ]] && [[ -f "$ufw_conf" ]] &&
      grep -Eq '^[[:space:]]*IPV6[[:space:]]*=[[:space:]]*no\b' "$ufw_conf"; then
      vp_warn "已开启 IPv6 入口，但 ${ufw_conf} 中 IPV6=no，ufw 可能不会放行 IPv6 UDP 流量"
    fi
    # 规则原来就有（用户自己加的）时不记录，reset 不会删它
    if ! fw_allows_udp_anywhere "$HY2_PORT"; then
      # 先记录再放行：中途中断时 reset 也能撤销（删除不存在的规则无害）
      mkdir -p "$VP_STATE_DIR"
      printf '%s\n' "$HY2_PORT" >>"$HY2_FW_FILE"
      fw_allow_udp "$HY2_PORT"
    fi
  fi
}

step_check() {
  HY2_TOKEN="$(hy2__token || true)"
  [[ -n "$HY2_TOKEN" ]] || return 1
  hy2__cert_ok || return 1
  hy2__perms_ok || return 1
  local ours
  ours="$(hy2__ours)" || return 1
  if fw_is_active && ! fw_allows_udp_anywhere "$HY2_PORT"; then
    return 1
  fi
  [[ -n "$ours" ]] && [[ "$(jq -r '.enable' <<<"$ours")" == "true" ]] &&
    hy2__inbound_matches "$ours" && hy2__xray_listening
}

step_apply() {
  [[ "$HY2_PORT" =~ ^[0-9]+$ ]] || vp_fail E_INBOUND_PORT_MISSING "缺少入站端口（with.inboundPort 或方案输入 inboundPort）"
  [[ -n "${IN_REALITY_TARGET:-}" ]] || vp_fail E_HY2_TARGET_MISSING "缺少伪装目标（输入 realityTarget）"
  [[ -n "${SECRET_HY2_INBOUND_JSON_B64:-}" ]] || vp_fail E_HY2_INBOUND_JSON "缺少 Hysteria2 入站配置（SECRET_HY2_INBOUND_JSON_B64）"
  HY2_TOKEN="$(hy2__token || true)"
  [[ -n "$HY2_TOKEN" ]] || vp_fail E_XUI_API_TOKEN "无法获取面板 API Token"
  hy2__api GET /inbounds/list >/dev/null || vp_fail E_XUI_API "面板 API 无法访问：$(hy2__api_base)"

  if hy2__port_taken_by_other; then
    vp_fail E_PORT_IN_USE "端口 ${HY2_PORT} 已被面板里的其他入站使用"
  fi
  if ss -Hlunp "sport = :${HY2_PORT}" | grep . >/dev/null && ! hy2__xray_listening; then
    vp_fail E_PORT_IN_USE "UDP 端口 ${HY2_PORT} 已被其他程序占用：$(ss -Hlunp "sport = :${HY2_PORT}" | awk 'NR == 1')"
  fi

  pkg_install openssl
  hy2__ensure_cert

  # 之前创建过：配置一致且证书没变就保留（断点续跑），否则删掉重建，保证与本地密钥库、证书一致
  local ours id
  ours="$(hy2__ours)" || vp_fail E_XUI_API "面板 API 无法访问"
  if [[ -n "$ours" ]]; then
    if ((HY2_CERT_NEW == 0)) && [[ "$(jq -r '.enable' <<<"$ours")" == "true" ]] &&
      hy2__inbound_matches "$ours" && hy2__xray_listening; then
      vp_log "Hysteria2 入站已存在、配置一致且 xray 正在监听，保留"
      hy2__fw_open
      return 0
    fi
    id="$(jq -r '.id' <<<"$ours")"
    vp_log "删除旧的 Hysteria2 入站 #${id} 后重建"
    hy2__api POST "/inbounds/del/${id}" >/dev/null || vp_fail E_XUI_API "删除旧入站失败"
  fi

  local body resp
  body="$(mktemp)"
  chmod 600 "$body"
  base64 -d <<<"$SECRET_HY2_INBOUND_JSON_B64" >"$body"
  resp="$(hy2__api POST /inbounds/add "$body" || true)"
  rm -f "$body"
  if [[ "$(jq -r '.success // false' <<<"$resp" 2>/dev/null)" != "true" ]]; then
    vp_fail E_XUI_ADD_INBOUND "创建 Hysteria2 入站失败：$(jq -r '.msg // empty' <<<"$resp" 2>/dev/null || echo "$resp")"
  fi
  hy2__fw_open
}

step_verify() {
  HY2_TOKEN="${HY2_TOKEN:-$(hy2__token || true)}"
  [[ -n "$HY2_TOKEN" ]] || vp_fail E_XUI_API_TOKEN "无法获取面板 API Token"
  hy2__cert_ok || vp_fail E_HY2_CERT "证书缺失、与私钥不匹配、CN 不是 ${IN_REALITY_TARGET} 或即将过期：${HY2_DIR}"
  hy2__perms_ok || vp_fail E_HY2_CERT_PERM "证书目录应为 0700、私钥应为 0600：${HY2_DIR}"
  local ours
  ours="$(hy2__ours)" || vp_fail E_XUI_API "面板 API 无法访问"
  [[ -n "$ours" ]] || vp_fail E_XUI_INBOUND_MISSING "面板里找不到入站 ${HY2_TAG}"
  [[ "$(jq -r '.enable' <<<"$ours")" == "true" ]] || vp_fail E_XUI_INBOUND_DISABLED "入站未启用"
  # 错误文案保持稳定（错题本按文案归一化匹配），形态信息写进日志
  vp_log "面板返回的入站形态：$(hy2__ours_shape "$ours")"
  hy2__inbound_matches "$ours" || vp_fail E_XUI_INBOUND_MISMATCH "面板里的 Hysteria2 入站配置与预期不一致"
  # 面板会在后台任务里重启 xray，最多等 90 秒
  if ! vp_wait_until 90 3 hy2__xray_listening; then
    vp_fail E_XRAY_NOT_LISTENING "xray 没有在 UDP ${HY2_PORT} 端口监听，查看日志：journalctl -u x-ui -n 100"
  fi
  if fw_is_active && ! fw_allows_udp_anywhere "$HY2_PORT"; then
    vp_fail E_FW_RULE_MISSING "ufw 已开启，但节点端口 ${HY2_PORT}/udp 没有放行"
  fi

  local pin line
  line="$(openssl x509 -in "$(hy2__crt)" -noout -fingerprint -sha256 </dev/null 2>/dev/null)" || line=""
  pin="$(printf '%s' "${line#*=}" | tr 'a-f' 'A-F')"
  [[ "$pin" =~ ^([0-9A-F]{2}:){31}[0-9A-F]{2}$ ]] || vp_fail E_HY2_CERT "读不到证书的 SHA-256 指纹"
  vp_fact hy2_pin_sha256 "$pin"
  vp_fact hy2_cert_b64 "$(base64 <"$(hy2__crt)" | tr -d '\n')"
  vp_fact hy2_sni "$(hy2__cert_cn)"
  vp_fact hy2_inbound_tag "$HY2_TAG"
}
