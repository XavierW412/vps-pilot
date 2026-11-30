# shellcheck shell=bash
# 通过面板 API 创建 VLESS + Reality + Vision 入站。
# 入站 JSON 由编排器在本地生成（含 Reality 私钥），以 base64 放在 SECRET_INBOUND_JSON_B64。
# 输入：IN_INBOUND_PORT、IN_REMARK、SECRET_PANEL_PORT、SECRET_PANEL_BASE_PATH、SECRET_INBOUND_JSON_B64

XUI_BIN=/usr/local/x-ui/x-ui
INB_TAG="vps-pilot-${IN_INBOUND_PORT}"

inb__api_base() {
  printf 'http://127.0.0.1:%s/%s/panel/api' "$SECRET_PANEL_PORT" "$SECRET_PANEL_BASE_PATH"
}

# 每次需要时轮换一个专用 Token（名为 vps-pilot），不影响用户自己创建的 Token
inb__token() {
  "$XUI_BIN" setting -getApiToken -tokenName vps-pilot </dev/null 2>/dev/null |
    awk '/^apiToken:/ && !f {print $2; f = 1}'
}

# inb__api <METHOD> <path> [body-file]
inb__api() {
  local method="$1" path="$2" body="${3:-}"
  local args=(-fsS --max-time 20 -X "$method" -H "Authorization: Bearer ${INB_TOKEN}")
  if [[ -n "$body" ]]; then
    args+=(-H 'Content-Type: application/json' --data-binary "@${body}")
  fi
  curl "${args[@]}" "$(inb__api_base)${path}"
}

# 输出本工具创建的入站（按 tag 匹配）的 JSON，没有则输出空
inb__ours() {
  inb__api GET /inbounds/list | jq -c --arg tag "$INB_TAG" '.obj[]? | select(.tag == $tag)'
}

# 端口被其他入站占用（不是我们的）
inb__port_taken_by_other() {
  inb__api GET /inbounds/list |
    jq -e --argjson port "$IN_INBOUND_PORT" --arg tag "$INB_TAG" \
      '[.obj[]? | select(.port == $port and .tag != $tag)] | length > 0' >/dev/null
}

inb__xray_listening() {
  ss -Hltnp "sport = :${IN_INBOUND_PORT}" | grep xray >/dev/null
}

step_check() {
  INB_TOKEN="$(inb__token)"
  [[ -n "$INB_TOKEN" ]] || return 1
  local ours
  ours="$(inb__ours)" || return 1
  [[ -n "$ours" ]] && [[ "$(jq -r '.enable' <<<"$ours")" == "true" ]] && inb__xray_listening
}

step_apply() {
  INB_TOKEN="$(inb__token)"
  [[ -n "$INB_TOKEN" ]] || vp_fail E_XUI_API_TOKEN "无法获取面板 API Token"
  inb__api GET /inbounds/list >/dev/null || vp_fail E_XUI_API "面板 API 无法访问：$(inb__api_base)"

  if inb__port_taken_by_other; then
    vp_fail E_PORT_IN_USE "端口 ${IN_INBOUND_PORT} 已被面板里的其他入站使用"
  fi
  if ss -Hltnp "sport = :${IN_INBOUND_PORT}" | grep . >/dev/null && ! inb__xray_listening; then
    vp_fail E_PORT_IN_USE "端口 ${IN_INBOUND_PORT} 已被其他程序占用：$(ss -Hltnp "sport = :${IN_INBOUND_PORT}" | awk 'NR == 1')"
  fi

  # 之前创建过但状态不对（断点续跑），删掉重建，保证与本地密钥库一致
  local ours id
  ours="$(inb__ours)"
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
}

step_verify() {
  INB_TOKEN="${INB_TOKEN:-$(inb__token)}"
  local ours
  ours="$(inb__ours)" || vp_fail E_XUI_API "面板 API 无法访问"
  [[ -n "$ours" ]] || vp_fail E_XUI_INBOUND_MISSING "面板里找不到入站 ${INB_TAG}"
  [[ "$(jq -r '.enable' <<<"$ours")" == "true" ]] || vp_fail E_XUI_INBOUND_DISABLED "入站未启用"
  # 面板会在后台任务里重启 xray，最多等 90 秒
  if ! vp_wait_until 90 3 inb__xray_listening; then
    vp_fail E_XRAY_NOT_LISTENING "xray 没有在 ${IN_INBOUND_PORT} 端口监听，查看日志：journalctl -u x-ui -n 100"
  fi
  vp_fact inbound_id "$(jq -r '.id' <<<"$ours")"
  vp_fact inbound_tag "$INB_TAG"
}
