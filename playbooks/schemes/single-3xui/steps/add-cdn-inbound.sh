# shellcheck shell=bash
# 通过面板 API 创建 CDN 备用入站：VLESS + XHTTP + TLS（Cloudflare 回源，不能用 Reality）。
# 先把 Cloudflare Origin CA 证书和私钥（由编排器在本地申请，作为 SECRET_CDN_CERT / SECRET_CDN_KEY 注入，只给出口机）
# 写到 /etc/x-ui/cf-origin/<域名>.{crt,key}（目录 0700，私钥 0600）。
# 入站 JSON 由编排器在本地生成（含随机路径和独立 UUID），以 base64 放在 SECRET_CDN_INBOUND_JSON_B64：
# network xhttp、mode packet-up（stream-up 需要 Cloudflare 开 gRPC 且只能用 443）、security tls、证书用文件。
# 续跑：按 tag（vps-pilot-cdn-<端口>）识别；关键字段一致、证书没变、xray 在监听就保留，否则删掉重建。
# 端口冲突沿用 add-inbound 的规则：只有占用 TCP 的其他入站才算冲突。
# 端口或域名变了：删除旧的 vps-pilot-cdn-<旧端口> 入站和旧证书文件（旧端口的 ufw 规则由 common/cdn-allow 按记录清理）。
# 防火墙：回源端口只对 Cloudflare 网段开放，由后面的 common/cdn-allow 处理（本步骤不对任意来源放行）。
# 输入：WITH_CDN_PORT、WITH_CDN_HOSTNAME、SECRET_CDN_CERT、SECRET_CDN_KEY、SECRET_CDN_INBOUND_JSON_B64、
#       SECRET_PANEL_PORT、SECRET_PANEL_BASE_PATH
# 输出事实：cdn_inbound_tag、cdn_cert_not_after

XUI_BIN=/usr/local/x-ui/x-ui
CDNI_DIR=/etc/x-ui/cf-origin
CDNI_PORT="${WITH_CDN_PORT:-${IN_CDN_PORT:-}}"
CDNI_HOST="${WITH_CDN_HOSTNAME:-}"
CDNI_TAG="vps-pilot-cdn-${CDNI_PORT}"
CDNI_CERT_NEW=0

cdni__crt() { printf '%s/%s.crt' "$CDNI_DIR" "$CDNI_HOST"; }
cdni__key() { printf '%s/%s.key' "$CDNI_DIR" "$CDNI_HOST"; }

cdni__api_base() {
  printf 'http://127.0.0.1:%s/%s/panel/api' "$SECRET_PANEL_PORT" "$SECRET_PANEL_BASE_PATH"
}

# 每次需要时轮换一个专用 Token（名为 vps-pilot），不影响用户自己创建的 Token
cdni__token() {
  "$XUI_BIN" setting -getApiToken -tokenName vps-pilot </dev/null 2>/dev/null |
    awk '/^apiToken:/ && !f {print $2; f = 1}'
}

# cdni__api <METHOD> <path> [body-file]：Token 写进 0600 临时文件，用 -H @文件 传给 curl（不出现在进程参数里）
cdni__api() {
  local method="$1" path="$2" body="${3:-}" hdr rc=0
  hdr="$(mktemp)"
  chmod 600 "$hdr"
  printf 'Authorization: Bearer %s\n' "$CDNI_TOKEN" >"$hdr"
  local args=(-fsS --max-time 20 -X "$method" -H "@${hdr}")
  if [[ -n "$body" ]]; then
    args+=(-H 'Content-Type: application/json' --data-binary "@${body}")
  fi
  curl "${args[@]}" "$(cdni__api_base)${path}" </dev/null || rc=$?
  rm -f "$hdr"
  return "$rc"
}

cdni__ours() {
  cdni__api GET /inbounds/list | jq -c --arg tag "$CDNI_TAG" '.obj[]? | select(.tag == $tag)'
}

# 端口被其他入站占用（只有占用 TCP 的入站才算冲突，规则同 add-inbound.sh）
cdni__port_taken_by_other() {
  cdni__api GET /inbounds/list |
    jq -e --argjson port "$CDNI_PORT" --arg tag "$CDNI_TAG" "$VP_JQ_ASOBJ"'
      def udp_only:
        (.protocol | IN("hysteria", "wireguard", "amneziawg", "tuic")) or
        (((.streamSettings | asobj) | .network // "") | IN("kcp", "quic"));
      [.obj[]? | select(.port == $port and .tag != $tag and (udp_only | not))] | length > 0' >/dev/null
}

cdni__xray_listening() {
  ss -Hltnp "sport = :${CDNI_PORT}" | grep xray >/dev/null
}

cdni__key_fields() {
  jq -c "$VP_JQ_ASOBJ"'
    [.port, .protocol, .enable,
    (.settings | asobj | .clients[0].id),
    (.streamSettings | asobj | [.network, .security, .tlsSettings.alpn,
      .tlsSettings.certificates[0].certificateFile, .tlsSettings.certificates[0].keyFile,
      .xhttpSettings.path, .xhttpSettings.host, .xhttpSettings.mode])]'
}

# jq 解析失败（输出为空）一律当作“不一致”，不能因为两边都读不出来就判成一致。
cdni__inbound_matches() {
  local want ours_fields want_fields
  want="$(base64 -d <<<"$SECRET_CDN_INBOUND_JSON_B64")" || return 1
  want_fields="$(cdni__key_fields <<<"$want")" || return 1
  ours_fields="$(cdni__key_fields <<<"$1")" || return 1
  [[ -n "$want_fields" && -n "$ours_fields" && "$ours_fields" == "$want_fields" ]]
}

# 面板返回的入站里 settings / streamSettings 的形态（排查不一致时用）
cdni__ours_shape() {
  jq -r '"settings=\(.settings | type) streamSettings=\(.streamSettings | type)"' <<<"$1" 2>/dev/null ||
    echo "无法解析"
}

# 路径的权限恰好是给定的八进制模式
cdni__mode_is() {
  [[ -n "$(find "$1" -maxdepth 0 -perm "$2" 2>/dev/null)" ]]
}

cdni__perms_ok() {
  cdni__mode_is "$CDNI_DIR" 700 && cdni__mode_is "$(cdni__key)" 600
}

# 文件内容与期望一致（期望内容用 printf 重建，避免命令替换吃掉末尾换行造成的差异）
cdni__file_is() {
  [[ -s "$1" ]] && [[ "$(cat "$1")" == "$2" ]]
}

cdni__files_ok() {
  cdni__file_is "$(cdni__crt)" "$SECRET_CDN_CERT" && cdni__file_is "$(cdni__key)" "$SECRET_CDN_KEY"
}

# 先写临时文件再替换，中途失败不留下半成品
cdni__write_file() {
  local dest="$1" content="$2" mode="$3"
  (
    umask 077
    printf '%s\n' "$content" >"${dest}.new"
  ) || vp_fail E_CDN_CERT "写入 ${dest} 失败"
  chmod "$mode" "${dest}.new"
  mv -f "${dest}.new" "$dest"
}

cdni__ensure_files() {
  mkdir -p "$CDNI_DIR"
  chmod 700 "$CDNI_DIR"
  if cdni__files_ok; then
    chmod 600 "$(cdni__key)"
    return 0
  fi
  vp_log "写入 Origin CA 证书与私钥：${CDNI_DIR}/${CDNI_HOST}.{crt,key}"
  cdni__write_file "$(cdni__crt)" "$SECRET_CDN_CERT" 644
  cdni__write_file "$(cdni__key)" "$SECRET_CDN_KEY" 600
  CDNI_CERT_NEW=1
}

# 本工具以前创建的其他 CDN 入站的 id（端口变了 / 重建过：tag 是 vps-pilot-cdn-<别的端口>），每行一个
cdni__stale_ids() {
  cdni__api GET /inbounds/list |
    jq -r --arg tag "$CDNI_TAG" '.obj[]? | select((.tag // "") | test("^vps-pilot-cdn-[0-9]+$")) | select(.tag != $tag) | .id'
}

# 目录里不属于当前域名的旧证书 / 私钥文件（域名变了留下的），每行一个
cdni__stale_files() {
  local f
  for f in "$CDNI_DIR"/*.crt "$CDNI_DIR"/*.key; do
    if [[ -e "$f" && "$f" != "$(cdni__crt)" && "$f" != "$(cdni__key)" ]]; then
      printf '%s\n' "$f"
    fi
  done
}

# 端口或域名变了：删除旧入站和旧证书文件（先删入站再删证书，xray 不会引用已删除的文件）
cdni__prune() {
  local ids id f
  ids="$(cdni__stale_ids)" || vp_fail E_XUI_API "面板 API 无法访问"
  while IFS= read -r id; do
    if [[ -n "$id" ]]; then
      vp_log "删除旧的 CDN 入站 #${id}（端口或域名已变化）"
      cdni__api POST "/inbounds/del/${id}" >/dev/null || vp_fail E_XUI_API "删除旧 CDN 入站失败"
    fi
  done <<<"$ids"
  while IFS= read -r f; do
    if [[ -n "$f" ]]; then
      vp_log "删除旧的证书文件 ${f}"
      rm -f "$f"
    fi
  done < <(cdni__stale_files)
}

step_check() {
  CDNI_TOKEN="$(cdni__token || true)"
  [[ -n "$CDNI_TOKEN" ]] || return 1
  cdni__files_ok || return 1
  cdni__perms_ok || return 1
  local ours
  ours="$(cdni__ours)" || return 1
  [[ -z "$(cdni__stale_ids)" && -z "$(cdni__stale_files)" ]] || return 1
  [[ -n "$ours" ]] && [[ "$(jq -r '.enable' <<<"$ours")" == "true" ]] &&
    cdni__inbound_matches "$ours" && cdni__xray_listening
}

step_apply() {
  [[ "$CDNI_PORT" =~ ^[0-9]+$ ]] || vp_fail E_CDN_PORT_MISSING "缺少 CDN 回源端口（with.cdnPort）"
  [[ -n "$CDNI_HOST" ]] || vp_fail E_CDN_HOSTNAME_MISSING "缺少 CDN 域名（事实 cdn_hostname，由 cdn-prepare 产生）"
  [[ -n "${SECRET_CDN_CERT:-}" && -n "${SECRET_CDN_KEY:-}" ]] ||
    vp_fail E_CDN_CERT_MISSING "缺少 Origin CA 证书或私钥（应由 cdn-prepare 申请）"
  [[ -n "${SECRET_CDN_INBOUND_JSON_B64:-}" ]] || vp_fail E_CDN_INBOUND_JSON "缺少 CDN 入站配置（SECRET_CDN_INBOUND_JSON_B64）"
  CDNI_TOKEN="$(cdni__token || true)"
  [[ -n "$CDNI_TOKEN" ]] || vp_fail E_XUI_API_TOKEN "无法获取面板 API Token"
  cdni__api GET /inbounds/list >/dev/null || vp_fail E_XUI_API "面板 API 无法访问：$(cdni__api_base)"

  if cdni__port_taken_by_other; then
    vp_fail E_PORT_IN_USE "端口 ${CDNI_PORT} 已被面板里的其他入站使用"
  fi
  if ss -Hltnp "sport = :${CDNI_PORT}" | grep . >/dev/null && ! cdni__xray_listening; then
    vp_fail E_PORT_IN_USE "端口 ${CDNI_PORT} 已被其他程序占用：$(ss -Hltnp "sport = :${CDNI_PORT}" | awk 'NR == 1')"
  fi

  cdni__ensure_files

  local ours id
  ours="$(cdni__ours)" || vp_fail E_XUI_API "面板 API 无法访问"
  if [[ -n "$ours" ]]; then
    if ((CDNI_CERT_NEW == 0)) && [[ "$(jq -r '.enable' <<<"$ours")" == "true" ]] &&
      cdni__inbound_matches "$ours" && cdni__xray_listening; then
      vp_log "CDN 入站已存在、配置一致且 xray 正在监听，保留"
      cdni__prune
      return 0
    fi
    id="$(jq -r '.id' <<<"$ours")"
    vp_log "删除旧的 CDN 入站 #${id} 后重建"
    cdni__api POST "/inbounds/del/${id}" >/dev/null || vp_fail E_XUI_API "删除旧入站失败"
  fi

  local body resp
  body="$(mktemp)"
  chmod 600 "$body"
  base64 -d <<<"$SECRET_CDN_INBOUND_JSON_B64" >"$body"
  resp="$(cdni__api POST /inbounds/add "$body" || true)"
  rm -f "$body"
  if [[ "$(jq -r '.success // false' <<<"$resp" 2>/dev/null)" != "true" ]]; then
    vp_fail E_XUI_ADD_INBOUND "创建 CDN 入站失败：$(jq -r '.msg // empty' <<<"$resp" 2>/dev/null || echo "$resp")"
  fi
  cdni__prune
}

step_verify() {
  CDNI_TOKEN="${CDNI_TOKEN:-$(cdni__token || true)}"
  [[ -n "$CDNI_TOKEN" ]] || vp_fail E_XUI_API_TOKEN "无法获取面板 API Token"
  cdni__files_ok || vp_fail E_CDN_CERT "证书或私钥缺失 / 与密钥库不一致：${CDNI_DIR}"
  cdni__perms_ok || vp_fail E_CDN_CERT_PERM "证书目录应为 0700、私钥应为 0600：${CDNI_DIR}"
  local ours
  ours="$(cdni__ours)" || vp_fail E_XUI_API "面板 API 无法访问"
  [[ -n "$ours" ]] || vp_fail E_XUI_INBOUND_MISSING "面板里找不到入站 ${CDNI_TAG}"
  [[ "$(jq -r '.enable' <<<"$ours")" == "true" ]] || vp_fail E_XUI_INBOUND_DISABLED "入站未启用"
  # 错误文案保持稳定（错题本按文案归一化匹配），形态信息写进日志
  vp_log "面板返回的入站形态：$(cdni__ours_shape "$ours")"
  cdni__inbound_matches "$ours" || vp_fail E_XUI_INBOUND_MISMATCH "面板里的 CDN 入站配置与预期不一致"
  # 面板会在后台任务里重启 xray，最多等 90 秒
  if ! vp_wait_until 90 3 cdni__xray_listening; then
    vp_fail E_XRAY_NOT_LISTENING "xray 没有在 ${CDNI_PORT} 端口监听，查看日志：journalctl -u x-ui -n 100"
  fi
  local end
  end="$(openssl x509 -in "$(cdni__crt)" -noout -enddate </dev/null 2>/dev/null || true)"
  vp_fact cdn_inbound_tag "$CDNI_TAG"
  vp_fact cdn_cert_not_after "${end#*=}"
}
