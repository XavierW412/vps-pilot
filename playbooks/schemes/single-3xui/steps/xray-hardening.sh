# shellcheck shell=bash
# 加固 xray 出站（通过面板 API 修改 xray 配置模板，不直接改数据库）：
#   - log：loglevel=warning、access=none
#   - 路由：geoip:private、bittorrent、25/465/587 端口 -> blocked（用 ruleTag 标记本工具加的规则；
#     插在 api 规则之后、其他规则之前，使它们先于用户的分流规则生效）
#   - direct（freedom）出站：sockopt.domainStrategy=UseIPv4（并删除已废弃、会绕过它的 settings.domainStrategy）；
#     finalRules 最前面是 geoip:private 的 block（SSRF 兜底），再追加 25/465/587 block；
#     sendThrough = 本机默认网卡上的 IPv4（FACT_LOCAL_IPV4；NAT 环境下不能用公网地址）
#   - blocked（blackhole）出站存在
# 读：POST <api>/xray/（obj 是 JSON 字符串，要解析两次）；写：POST <api>/xray/update（表单字段 xraySetting），
# 写回后显式 POST <api>/server/restartXrayService（update 是否自动重启没有证实，重启本身幂等）。
# 安全网：本次运行前的模板保存到 ${VP_STATE_DIR}/xray-template.prev.json（每次覆盖，回滚写它），最初的模板保存到 xray-template.orig.json（只存一次）；写回前用 3x-ui 自带的 xray 预检；
# 写回并重启后 xray 不监听节点端口、config.json 没有生效、或重启失败（API 与 systemctl 都失败），就写回 prev 模板并重启，然后报 E_XRAY_HARDENING_ROLLED_BACK。
# 面板 Token 不进命令行参数：请求头写入 0600 临时文件，用 curl -H @文件 读取，用完删除。
# 步骤脚本是逐个拼接执行的，不能 source 其他文件，所以 token / API 的最小实现在这里保留一份（add-inbound.sh 里还有一份）。
# 输入：WITH_INBOUND_PORT（优先）或 IN_INBOUND_PORT、SECRET_PANEL_PORT、SECRET_PANEL_BASE_PATH；事实 FACT_LOCAL_IPV4、FACT_PUBLIC_IPV4

XUI_BIN=/usr/local/x-ui/x-ui
XH_BIN_DIR=/usr/local/x-ui/bin
XH_CONFIG=/usr/local/x-ui/bin/config.json
XH_SMTP_PORTS="25,465,587"
# 最初的模板（只在第一次保存，仅作“最初状态”参考）；prev 是本次运行前读到的模板（每次覆盖），回滚写它
XH_ORIG_FILE="${VP_STATE_DIR}/xray-template.orig.json"
XH_PREV_FILE="${VP_STATE_DIR}/xray-template.prev.json"
# 入站端口：with.inboundPort 优先，没有再用方案输入 inboundPort
XH_PORT="${WITH_INBOUND_PORT:-${IN_INBOUND_PORT:-}}"

# 补丁：输入完整的 xray 模板（JSON），输出补丁后的模板。--arg st <sendThrough 或空> --arg ports
# shellcheck disable=SC2016  # $ 是 jq 变量，不是 shell 变量
XH_JQ_PATCH='
def blocks_private: any(.[]?; .outboundTag == "blocked" and ((.ip // []) | index("geoip:private")) != null);
def blocks_bt: any(.[]?; .outboundTag == "blocked" and ((.protocol // []) | index("bittorrent")) != null);
def is_priv_final: .action == "block" and ((.ip // []) | index("geoip:private")) != null;
# 开头连续的 api 规则的个数（本工具的规则插在它们之后）
def lead_api: . as $r | ([range(0; ($r | length))] | map(select(($r[.].outboundTag // "") != "api")) | first) // ($r | length);
{type: "field", ruleTag: "vps-pilot-smtp", network: "tcp", port: $ports, outboundTag: "blocked"} as $smtp
| if ([.outbounds[]? | select(.tag == "direct" and .protocol == "freedom")] | length) == 0
  then error("模板里没有 tag 为 direct 的 freedom 出站")
  else . end
| .log = ((.log // {}) + {loglevel: "warning", access: "none"})
| .routing = (.routing // {})
| .routing.rules = (.routing.rules // [])
| .routing.rules |= (
    lead_api as $i
    | ([ (if blocks_private then empty
          else {type: "field", ruleTag: "vps-pilot-private", ip: ["geoip:private"], outboundTag: "blocked"} end),
         (if blocks_bt then empty
          else {type: "field", ruleTag: "vps-pilot-bittorrent", protocol: ["bittorrent"], outboundTag: "blocked"} end),
         (if any(.[]; . == $smtp) then empty else $smtp end) ]) as $add
    | map(select((.ruleTag // "") != "vps-pilot-smtp" or . == $smtp))
    | .[:$i] + $add + .[$i:])
| .outbounds = (.outbounds // [])
| (if any(.outbounds[]; .tag == "blocked") then .
   else .outbounds += [{tag: "blocked", protocol: "blackhole", settings: {}}] end)
| .outbounds |= map(
    if .tag == "direct" and .protocol == "freedom" then
      .streamSettings = ((.streamSettings // {}) | .sockopt = ((.sockopt // {}) + {domainStrategy: "UseIPv4"}))
      | .settings = ((.settings // {})
          | del(.domainStrategy)
          | .finalRules = ((.finalRules // [])
              | (if length > 0 and (.[0] | is_priv_final) then .
                 else [{action: "block", ip: ["geoip:private"]}] + . end)
              | (if any(.[]; .action == "block" and .port == $ports) then .
                 else . + [{action: "block", network: "tcp", port: $ports}] end)))
      | (if $st != "" then .sendThrough = $st else . end)
    else . end)
'

# 检查：输入模板，输出缺失项（每行一个）；没有输出表示全部满足。--arg st / --arg ports
# shellcheck disable=SC2016
XH_JQ_MISSING='
def direct: [.outbounds[]? | select(.tag == "direct" and .protocol == "freedom")] | first // {};
def is_priv_final: .action == "block" and ((.ip // []) | index("geoip:private")) != null;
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
(if (direct | .settings | has("domainStrategy") // false) then "direct：settings.domainStrategy（已废弃，应删除）" else empty end),
(if ((direct | .settings.finalRules[0]?) // null) as $f | $f != null and ($f | is_priv_final)
 then empty else "direct：finalRules 最前面应是 geoip:private 的 block" end),
(if any(direct | .settings.finalRules[]?; .action == "block" and .port == $ports)
 then empty else "direct：finalRules 屏蔽端口 \($ports)" end),
(if $st == "" or (direct | .sendThrough) == $st
 then empty else "direct：sendThrough=\($st)" end)
'

# 实际生效的 config.json 检查（3x-ui 重启 xray 时由模板生成）。--arg st / --arg ports。输出缺失项，没有输出表示全部满足。
# shellcheck disable=SC2016
XH_JQ_LIVE_MISSING='
def direct: [.outbounds[]? | select(.tag == "direct")] | first // {};
def is_priv_final: .action == "block" and ((.ip // []) | index("geoip:private")) != null;
(if .log.access == "none" then empty else "config.json：log.access 不是 none" end),
(if (direct | .streamSettings.sockopt.domainStrategy) == "UseIPv4"
 then empty else "config.json：direct 缺少 UseIPv4" end),
(if any(.routing.rules[]?; .outboundTag == "blocked" and .port == $ports)
 then empty else "config.json：缺少 port 精确等于 \($ports) 的 block 路由规则" end),
(if any(direct | .settings.finalRules[]?; is_priv_final)
 then empty else "config.json：direct finalRules 缺少 geoip:private 的 block" end),
(if any(direct | .settings.finalRules[]?; .action == "block" and .port == $ports)
 then empty else "config.json：direct finalRules 缺少端口 \($ports) 的 block" end),
(if $st == "" or (direct | .sendThrough) == $st
 then empty else "config.json：direct 的 sendThrough 不是 \($st)" end)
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
# Token 写进 0600 临时文件，用 -H @文件 传给 curl（不出现在进程参数里），用完立即删除
xh__post() {
  local path="$1" hdr rc=0
  shift
  hdr="$(mktemp)"
  chmod 600 "$hdr"
  printf 'Authorization: Bearer %s\n' "$XH_TOKEN" >"$hdr"
  curl -fsS --max-time 30 -X POST -H "@${hdr}" "$@" "$(xh__api_base)${path}" || rc=$?
  rm -f "$hdr"
  return "$rc"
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

# xh__put <模板文件>：写回模板（保留面板里原有的出站测试地址 XH_TEST_URL）。失败时消息在 XH_PUT_MSG
xh__put() {
  local file="$1" resp args
  args=(--data-urlencode "xraySetting@${file}")
  if [[ -n "${XH_TEST_URL:-}" ]]; then
    args+=(--data-urlencode "outboundTestUrl=${XH_TEST_URL}")
  fi
  resp="$(xh__post /xray/update "${args[@]}" </dev/null || true)"
  XH_PUT_MSG="$(jq -r '.msg // empty' <<<"$resp" 2>/dev/null || true)"
  [[ "$(jq -r '.success // false' <<<"$resp" 2>/dev/null)" == "true" ]]
}

# 重启 xray（幂等）：先调面板 API；失败就退回 systemctl restart x-ui。都失败返回 1，消息在 XH_PUT_MSG
xh__restart() {
  local resp
  resp="$(xh__post /server/restartXrayService </dev/null || true)"
  XH_PUT_MSG="$(jq -r '.msg // empty' <<<"$resp" 2>/dev/null || true)"
  if [[ "$(jq -r '.success // false' <<<"$resp" 2>/dev/null)" == "true" ]]; then
    return 0
  fi
  vp_warn "面板 API 重启 xray 失败（${XH_PUT_MSG:-无响应}），改用 systemctl restart x-ui"
  systemctl restart x-ui </dev/null
}

# 输出模板的缺失项（每行一个）
xh__missing() {
  jq -r --arg st "$(xh__send_through)" --arg ports "$XH_SMTP_PORTS" "$XH_JQ_MISSING" "$1"
}

xh__live_missing() {
  if [[ ! -f "$XH_CONFIG" ]]; then
    echo "config.json 不存在：${XH_CONFIG}"
    return 0
  fi
  if ! jq -e . "$XH_CONFIG" >/dev/null 2>&1 </dev/null; then
    echo "config.json 不是合法的 JSON：${XH_CONFIG}"
    return 0
  fi
  jq -r --arg st "$(xh__send_through)" --arg ports "$XH_SMTP_PORTS" "$XH_JQ_LIVE_MISSING" "$XH_CONFIG"
}

xh__live_ok() {
  [[ -z "$(xh__live_missing)" ]]
}

xh__xray_listening() {
  ss -Hltnp "sport = :${XH_PORT}" | grep xray >/dev/null
}

# 3x-ui 自带的 xray 二进制（匹配当前架构）；找不到返回 1
xh__xray_bin() {
  local arch bin
  case "$(uname -m)" in
    x86_64 | amd64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    armv7l | armv7) arch=armv7 ;;
    armv6l) arch=armv6 ;;
    i386 | i686) arch=386 ;;
    s390x) arch=s390x ;;
    *) arch="" ;;
  esac
  [[ -n "$arch" ]] || return 1
  bin="${XH_BIN_DIR}/xray-linux-${arch}"
  [[ -x "$bin" ]] || return 1
  printf '%s' "$bin"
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

# 写回原模板并重启 xray，然后以 E_XRAY_HARDENING_ROLLED_BACK 失败。参数：原因
xh__rollback() {
  local why="$1"
  vp_warn "加固没有生效（${why}），写回本次运行前的 xray 模板并重启"
  if [[ ! -s "$XH_PREV_FILE" ]]; then
    vp_fail E_XRAY_HARDENING_ROLLED_BACK "${why}；找不到回滚用的模板备份 ${XH_PREV_FILE}，无法自动回滚，请在面板「Xray 设置」里手动检查"
  fi
  if ! xh__put "$XH_PREV_FILE"; then
    vp_fail E_XRAY_HARDENING_ROLLED_BACK "${why}；写回原模板失败（${XH_PUT_MSG:-无响应}）。恢复方法见 AGENT.md：用 ${XH_PREV_FILE} 恢复面板里的 xray 模板"
  fi
  if ! xh__restart; then
    vp_fail E_XRAY_HARDENING_ROLLED_BACK "${why}；原模板已写回但重启 xray 失败（${XH_PUT_MSG:-无响应}），查看：journalctl -u x-ui -n 100"
  fi
  if vp_wait_until 60 3 xh__xray_listening; then
    vp_fail E_XRAY_HARDENING_ROLLED_BACK "${why}；已写回本次运行前的 xray 模板并重启，xray 已恢复监听 ${XH_PORT}。备份：${XH_PREV_FILE}"
  fi
  vp_fail E_XRAY_HARDENING_ROLLED_BACK "${why}；已写回原模板，但 xray 仍没有在 ${XH_PORT} 监听，查看：journalctl -u x-ui -n 100；恢复方法见 AGENT.md"
}

step_check() {
  XH_TOKEN="$(xh__token || true)"
  [[ -n "$XH_TOKEN" ]] || return 1
  xh__all_ok
}

step_apply() {
  XH_TOKEN="$(xh__token || true)"
  [[ -n "$XH_TOKEN" ]] || vp_fail E_XUI_API_TOKEN "无法获取面板 API Token"
  local st
  st="$(xh__send_through)"
  if [[ -z "$st" && -z "${FACT_PUBLIC_IPV4:-}" ]]; then
    vp_fail E_NO_LOCAL_IPV4 "没有探测到本机的 IPv4（local_ipv4 和 public_ipv4 都为空）。本工具暂不支持纯 IPv6 出口"
  fi
  if [[ -z "$st" ]]; then
    vp_warn "没有探测到本机默认网卡的 IPv4（local_ipv4），不设置 sendThrough"
  fi
  [[ "$XH_PORT" =~ ^[0-9]+$ ]] || vp_fail E_INBOUND_PORT_MISSING "缺少入站端口（with.inboundPort 或方案输入 inboundPort）"

  local tpl new rc=0
  tpl="$(mktemp)"
  new="$(mktemp)"
  # xray 的 -format auto 按扩展名判断格式，临时文件要带 .json（mktemp --suffix 不是所有系统都有，所以改名）
  mv "$new" "${new}.json"
  new="${new}.json"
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

  # 备份：orig 只在第一次保存（最初状态，已存在不覆盖）；prev 每次覆盖，是本次运行前的模板，回滚写它
  mkdir -p "$VP_STATE_DIR"
  if [[ ! -s "$XH_ORIG_FILE" ]]; then
    (umask 077 && cp "$tpl" "$XH_ORIG_FILE")
    chmod 600 "$XH_ORIG_FILE"
  fi
  (umask 077 && cp "$tpl" "$XH_PREV_FILE")
  chmod 600 "$XH_PREV_FILE"

  # 预检：用 3x-ui 自带的 xray 校验新模板，失败就不写回
  local bin out
  if bin="$(xh__xray_bin)"; then
    if ! out="$(XRAY_LOCATION_ASSET="$XH_BIN_DIR" "$bin" run -test -format json -c "$new" </dev/null 2>&1)"; then
      rm -f "$tpl" "${tpl}.raw" "$new"
      vp_fail E_XRAY_TEMPLATE "xray 预检没有通过，没有写回模板：$(printf '%s' "$out" | tail -n 5)"
    fi
  else
    vp_warn "没有找到 ${XH_BIN_DIR}/xray-linux-* 里匹配当前架构的 xray，跳过预检（写回失败时仍会回滚）"
  fi

  # 保留面板里原有的出站测试地址（update 接口缺省时会重置为默认值）
  XH_TEST_URL="$(jq -r '.obj | (if type == "string" then fromjson else . end) | .outboundTestUrl // empty' "${tpl}.raw" 2>/dev/null || true)"
  if ! xh__put "$new"; then
    rm -f "$tpl" "${tpl}.raw" "$new"
    vp_fail E_XUI_API "写回 xray 模板失败：${XH_PUT_MSG:-无响应}"
  fi
  rm -f "$tpl" "${tpl}.raw" "$new"

  # update 接口是否自动重启 xray 没有证实，显式重启一次（幂等）
  if ! xh__restart; then
    xh__rollback "重启 xray 失败（面板 API 和 systemctl 都失败）"
  fi

  # 等 config.json 重新生成、xray 重新监听；任何一项不满足就回滚到原模板
  if ! vp_wait_until 90 3 xh__live_ok; then
    xh__rollback "实际生效的配置缺少：$(xh__live_missing | tr '\n' ';')"
  fi
  if ! vp_wait_until 60 3 xh__xray_listening; then
    xh__rollback "xray 没有在 ${XH_PORT} 端口监听"
  fi
}

step_verify() {
  XH_TOKEN="${XH_TOKEN:-$(xh__token || true)}"
  [[ -n "$XH_TOKEN" ]] || vp_fail E_XUI_API_TOKEN "无法获取面板 API Token"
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
    vp_fail E_XRAY_NOT_LISTENING "加固后 xray 没有在 ${XH_PORT} 端口监听，查看日志：journalctl -u x-ui -n 100"
  fi
  vp_fact xray_hardened 1
  vp_fact xray_send_through "$(xh__send_through)"
}
