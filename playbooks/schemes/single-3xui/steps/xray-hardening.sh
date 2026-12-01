# shellcheck shell=bash
# 加固 xray 出站（通过面板 API 修改 xray 配置模板，不直接改数据库）：
#   - log：loglevel=warning、access=none
#   - 路由：geoip:private、bittorrent、25/465/587 端口 -> blocked（用 ruleTag 标记本工具加的规则）
#   - direct（freedom）出站：sockopt.domainStrategy=UseIPv4；finalRules 追加 25/465/587 block；
#     sendThrough = 本机默认网卡上的 IPv4（FACT_LOCAL_IPV4；NAT 环境下不能用公网地址）
#   - blocked（blackhole）出站存在
# 读：POST <api>/xray/（obj 是 JSON 字符串，要解析两次）；写：POST <api>/xray/update（表单字段 xraySetting）。
# 步骤脚本是逐个拼接执行的，不能 source 其他文件，所以 token / API 的最小实现在这里保留一份（add-inbound.sh 里还有一份）。
# 输入：IN_INBOUND_PORT、SECRET_PANEL_PORT、SECRET_PANEL_BASE_PATH；事实 FACT_LOCAL_IPV4

XUI_BIN=/usr/local/x-ui/x-ui
XH_CONFIG=/usr/local/x-ui/bin/config.json
XH_SMTP_PORTS="25,465,587"

# 补丁：输入完整的 xray 模板（JSON），输出补丁后的模板。--arg st <sendThrough 或空>
# shellcheck disable=SC2016  # $ 是 jq 变量，不是 shell 变量
XH_JQ_PATCH='
def blocks_private: any(.[]?; .outboundTag == "blocked" and ((.ip // []) | index("geoip:private")) != null);
def blocks_bt: any(.[]?; .outboundTag == "blocked" and ((.protocol // []) | index("bittorrent")) != null);
if ([.outbounds[]? | select(.tag == "direct" and .protocol == "freedom")] | length) == 0
then error("模板里没有 tag 为 direct 的 freedom 出站")
else . end
| .log = ((.log // {}) + {loglevel: "warning", access: "none"})
| .routing = (.routing // {})
| .routing.rules = (.routing.rules // [])
| (if (.routing.rules | blocks_private) then .
   else .routing.rules += [{type: "field", ruleTag: "vps-pilot-private", ip: ["geoip:private"], outboundTag: "blocked"}] end)
| (if (.routing.rules | blocks_bt) then .
   else .routing.rules += [{type: "field", ruleTag: "vps-pilot-bittorrent", protocol: ["bittorrent"], outboundTag: "blocked"}] end)
| .routing.rules = ([.routing.rules[] | select(.ruleTag != "vps-pilot-smtp")]
    + [{type: "field", ruleTag: "vps-pilot-smtp", network: "tcp", port: $ports, outboundTag: "blocked"}])
| .outbounds = (.outbounds // [])
| (if any(.outbounds[]; .tag == "blocked") then .
   else .outbounds += [{tag: "blocked", protocol: "blackhole", settings: {}}] end)
| .outbounds |= map(
    if .tag == "direct" and .protocol == "freedom" then
      .streamSettings = ((.streamSettings // {}) | .sockopt = ((.sockopt // {}) + {domainStrategy: "UseIPv4"}))
      | .settings = ((.settings // {}) | .finalRules = ((.finalRules // [])
          | if any(.[]; .action == "block" and .port == $ports) then .
            else . + [{action: "block", network: "tcp", port: $ports}] end))
      | (if $st != "" then .sendThrough = $st else . end)
    else . end)
'

# 检查：输入模板，输出缺失项（每行一个）；没有输出表示全部满足。--arg st / --arg ports
# shellcheck disable=SC2016
XH_JQ_MISSING='
def direct: [.outbounds[]? | select(.tag == "direct" and .protocol == "freedom")] | first // {};
(if .log.loglevel == "warning" then empty else "log.loglevel=warning" end),
(if .log.access == "none" then empty else "log.access=none" end),
(if any(.routing.rules[]?; .outboundTag == "blocked" and ((.ip // []) | index("geoip:private")) != null)
 then empty else "路由：geoip:private -> blocked" end),
(if any(.routing.rules[]?; .outboundTag == "blocked" and ((.protocol // []) | index("bittorrent")) != null)
 then empty else "路由：bittorrent -> blocked" end),
(if any(.routing.rules[]?; .outboundTag == "blocked" and .port == $ports)
 then empty else "路由：端口 \($ports) -> blocked" end),
(if any(.outbounds[]?; .tag == "blocked" and .protocol == "blackhole")
 then empty else "出站：blocked（blackhole）" end),
(if (direct | .streamSettings.sockopt.domainStrategy) == "UseIPv4"
 then empty else "direct：sockopt.domainStrategy=UseIPv4" end),
(if any(direct | .settings.finalRules[]?; .action == "block" and .port == $ports)
 then empty else "direct：finalRules 屏蔽端口 \($ports)" end),
(if $st == "" or (direct | .sendThrough) == $st
 then empty else "direct：sendThrough=\($st)" end)
'

# 实际生效的 config.json 检查（3x-ui 重启 xray 时由模板生成）。输出缺失项，没有输出表示全部满足。
# shellcheck disable=SC2016
XH_JQ_LIVE_MISSING='
(if any(.outbounds[]?; .tag == "direct" and .streamSettings.sockopt.domainStrategy == "UseIPv4")
 then empty else "config.json：direct 缺少 UseIPv4" end),
(if (any(.routing.rules[]?; .outboundTag == "blocked" and ((.port // "") | tostring | contains("25")))
      or any(.outbounds[]?; .tag == "direct" and any(.settings.finalRules[]?; .action == "block" and ((.port // "") | tostring | contains("25")))))
 then empty else "config.json：缺少 25 端口的 block" end)
'

xh__api_base() {
  printf 'http://127.0.0.1:%s/%s/panel/api' "$SECRET_PANEL_PORT" "$SECRET_PANEL_BASE_PATH"
}

# 每次需要时轮换专用 Token（名为 vps-pilot），不影响用户自己创建的 Token
xh__token() {
  "$XUI_BIN" setting -getApiToken -tokenName vps-pilot </dev/null 2>/dev/null |
    awk '/^apiToken:/ && !f {print $2; f = 1}'
}

# xh__post <path> [curl 额外参数...]
xh__post() {
  local path="$1"
  shift
  curl -fsS --max-time 30 -X POST -H "Authorization: Bearer ${XH_TOKEN}" "$@" "$(xh__api_base)${path}"
}

# 模板里要写入的 sendThrough：本机默认网卡的 IPv4；没有则为空
xh__send_through() {
  printf '%s' "${FACT_LOCAL_IPV4:-}"
}

# xh__fetch <输出文件>：读取当前模板（完整响应写到 <文件>.raw，模板写到 <文件>）
# 返回 1 = API 不可用或响应不成功；返回 2 = 响应里没有可解析的模板
xh__fetch() {
  local out="$1" resp
  resp="$(xh__post /xray/ </dev/null)" || return 1
  printf '%s' "$resp" >"${out}.raw"
  [[ "$(jq -r '.success // false' "${out}.raw" 2>/dev/null)" == "true" ]] || return 1
  jq -c '.obj | (if type == "string" then fromjson else . end) | .xraySetting
         | (if type == "string" then fromjson else . end)' "${out}.raw" >"$out" 2>/dev/null || return 2
  jq -e 'type == "object"' "$out" >/dev/null 2>&1 || return 2
}

# 输出模板的缺失项（每行一个）
xh__missing() {
  jq -r --arg st "$(xh__send_through)" --arg ports "$XH_SMTP_PORTS" "$XH_JQ_MISSING" "$1"
}

xh__live_missing() {
  [[ -f "$XH_CONFIG" ]] || {
    echo "config.json 不存在：${XH_CONFIG}"
    return 0
  }
  jq -r "$XH_JQ_LIVE_MISSING" "$XH_CONFIG"
}

xh__xray_listening() {
  ss -Hltnp "sport = :${IN_INBOUND_PORT}" | grep xray >/dev/null
}

# 全部满足（模板 + 实际配置 + xray 监听）
xh__all_ok() {
  local tpl missing live
  tpl="$(mktemp)"
  if ! xh__fetch "$tpl"; then
    rm -f "$tpl" "${tpl}.raw"
    return 1
  fi
  missing="$(xh__missing "$tpl")"
  rm -f "$tpl" "${tpl}.raw"
  [[ -z "$missing" ]] || return 1
  live="$(xh__live_missing)"
  if [[ -n "$live" ]]; then
    return 1
  fi
  xh__xray_listening
}

step_check() {
  XH_TOKEN="$(xh__token)"
  [[ -n "$XH_TOKEN" ]] || return 1
  xh__all_ok
}

step_apply() {
  XH_TOKEN="$(xh__token)"
  [[ -n "$XH_TOKEN" ]] || vp_fail E_XUI_API_TOKEN "无法获取面板 API Token"
  local st
  st="$(xh__send_through)"
  if [[ -z "$st" ]]; then
    vp_warn "没有探测到本机默认网卡的 IPv4（local_ipv4），不设置 sendThrough"
  fi

  local tpl new rc=0
  tpl="$(mktemp)"
  new="$(mktemp)"
  chmod 600 "$tpl" "$new"
  xh__fetch "$tpl" || rc=$?
  if ((rc == 1)); then
    rm -f "$tpl" "${tpl}.raw" "$new"
    vp_fail E_XUI_API "读取 xray 模板失败：$(xh__api_base)/xray/"
  elif ((rc != 0)); then
    rm -f "$tpl" "${tpl}.raw" "$new"
    vp_fail E_XRAY_TEMPLATE "面板返回的 xray 模板无法解析"
  fi

  if ! jq -c --arg st "$st" --arg ports "$XH_SMTP_PORTS" "$XH_JQ_PATCH" "$tpl" >"$new"; then
    rm -f "$tpl" "${tpl}.raw" "$new"
    vp_fail E_XRAY_TEMPLATE "无法给 xray 模板打补丁（模板结构不符合预期，例如没有 tag 为 direct 的 freedom 出站）"
  fi

  # 保留面板里原有的出站测试地址（update 接口缺省时会重置为默认值）
  local test_url resp args
  test_url="$(jq -r '.obj | (if type == "string" then fromjson else . end) | .outboundTestUrl // empty' "${tpl}.raw" 2>/dev/null || true)"
  args=(--data-urlencode "xraySetting@${new}")
  if [[ -n "$test_url" ]]; then
    args+=(--data-urlencode "outboundTestUrl=${test_url}")
  fi
  resp="$(xh__post /xray/update "${args[@]}" </dev/null || true)"
  rm -f "$tpl" "${tpl}.raw" "$new"
  if [[ "$(jq -r '.success // false' <<<"$resp" 2>/dev/null)" != "true" ]]; then
    vp_fail E_XUI_API "写回 xray 模板失败：$(jq -r '.msg // empty' <<<"$resp" 2>/dev/null || echo "$resp")"
  fi
}

step_verify() {
  XH_TOKEN="${XH_TOKEN:-$(xh__token)}"
  local tpl missing rc=0
  tpl="$(mktemp)"
  chmod 600 "$tpl"
  xh__fetch "$tpl" || rc=$?
  if ((rc == 1)); then
    rm -f "$tpl" "${tpl}.raw"
    vp_fail E_XUI_API "面板 API 无法访问：$(xh__api_base)/xray/"
  elif ((rc != 0)); then
    rm -f "$tpl" "${tpl}.raw"
    vp_fail E_XRAY_TEMPLATE "面板返回的 xray 模板无法解析"
  fi
  missing="$(xh__missing "$tpl")"
  rm -f "$tpl" "${tpl}.raw"
  if [[ -n "$missing" ]]; then
    vp_fail E_XRAY_HARDENING_MISSING "xray 模板缺少：${missing//$'\n'/；}"
  fi

  # 面板在后台重启 xray 并重新生成 config.json，最多等 90 秒
  vp_wait_until 90 3 xh__live_ok || true
  local live
  live="$(xh__live_missing)"
  if [[ -n "$live" ]]; then
    vp_fail E_XRAY_HARDENING_MISSING "实际生效的配置缺少：${live//$'\n'/；}（xray 可能没有重启成功，查看：journalctl -u x-ui -n 100）"
  fi
  if ! vp_wait_until 60 3 xh__xray_listening; then
    vp_fail E_XRAY_NOT_LISTENING "加固后 xray 没有在 ${IN_INBOUND_PORT} 端口监听，查看日志：journalctl -u x-ui -n 100"
  fi
  vp_fact xray_hardened 1
  vp_fact xray_send_through "$(xh__send_through)"
}

xh__live_ok() {
  [[ -z "$(xh__live_missing)" ]]
}
