# shellcheck shell=bash
# 现状盘点（只读）：监听端口、已有的代理软件、Web 服务、Docker、防火墙。
# 不写文件、不启动或停止服务；命令不存在时降级为空值 / 0。

INV_TCP_PORTS=""
INV_TCP_OWNERS=""
INV_3XUI=0
INV_3XUI_OURS=0
INV_XRAY=0
INV_SINGBOX=0
INV_WEB=""
INV_DOCKER=0
INV_UFW=absent
INV_NFTABLES=0
INV_COLLECTED=0

inventory__unit_exists() {
  local unit="$1" out
  vp_have systemctl || return 1
  out="$(systemctl list-unit-files "${unit}.service" --no-legend --no-pager </dev/null 2>/dev/null || true)"
  [[ -n "$out" ]]
}

inventory__unit_active() {
  vp_have systemctl || return 1
  systemctl is-active --quiet "$1" </dev/null 2>/dev/null
}

# 每行输出“端口 进程名”（进程名可含空格）（非回环地址上的 TCP 监听；拿不到进程名写 ?）
inventory__listeners() {
  vp_have ss || return 0
  local out
  out="$(ss -ltnpH </dev/null 2>/dev/null || true)"
  if [[ -z "$out" ]]; then
    return 0
  fi
  printf '%s\n' "$out" | awk '
    {
      addr = $4
      port = addr
      sub(/^.*:/, "", port)
      host = addr
      sub(/:[^:]*$/, "", host)
      if (host ~ /^127\./ || host == "[::1]" || host == "::1" || host ~ /^\[?::ffff:127\./) next
      if (port !~ /^[0-9]+$/) next
      name = "?"
      if (match($0, /users:\(\("[^"]*"/)) {
        name = substr($0, RSTART + 9, RLENGTH - 10)
      }
      print port, name
    }'
}

# nft 规则集里是否有真正的 rule（chain 内、缩进两层以上，且不是 type/policy/set 元数据行）
inventory__nft_has_rules() {
  vp_have nft || return 1
  local rs n
  rs="$(nft list ruleset </dev/null 2>/dev/null || true)"
  if [[ -z "$rs" ]]; then
    return 1
  fi
  n="$(printf '%s\n' "$rs" | awk '
    /^[ \t]*(type|policy|hook|priority|elements|flags|size|comment|auto-merge|timeout|gc-interval) / {next}
    /^(\t\t|[ ]{8})[^ \t}]/ {c++}
    END {print c + 0}')"
  ((n > 0))
}

inventory__collect() {
  local lines
  lines="$(inventory__listeners || true)"
  if [[ -n "$lines" ]]; then
    INV_TCP_PORTS="$(printf '%s\n' "$lines" | awk '{print $1}' | sort -nu | paste -sd, -)"
    INV_TCP_OWNERS="$(printf '%s\n' "$lines" | sort -n -u -k1,1 | awk '{p = $1; $1 = ""; sub(/^ +/, ""); gsub(/,/, " "); print p ":" $0}' | paste -sd, -)"
  fi

  if inventory__unit_exists x-ui || [[ -e /usr/local/x-ui ]]; then
    INV_3XUI=1
  fi
  # 本工具的安装标记（含 pending）：说明 3x-ui 是本工具装的，续跑时不当作外来
  if [[ -f "${VP_STATE_DIR:-/var/lib/vps-pilot}/xui-installed" ]]; then
    INV_3XUI_OURS=1
  fi
  if inventory__unit_exists xray || vp_have xray; then
    INV_XRAY=1
  fi
  if inventory__unit_exists sing-box || vp_have sing-box; then
    INV_SINGBOX=1
  fi

  local w web=""
  for w in nginx caddy apache2 httpd; do
    if inventory__unit_active "$w"; then
      web="${web:+${web},}${w}"
    fi
  done
  INV_WEB="$web"

  if inventory__unit_active docker; then
    INV_DOCKER=1
  fi

  if vp_have ufw; then
    local st
    st="$(ufw status </dev/null 2>/dev/null || true)"
    if [[ "$st" == *"Status: active"* ]]; then
      INV_UFW=active
    else
      INV_UFW=inactive
    fi
  fi

  if inventory__nft_has_rules; then
    INV_NFTABLES=1
  fi
  INV_COLLECTED=1
}

step_apply() {
  inventory__collect
  vp_fact inv_tcp_ports "$INV_TCP_PORTS"
  vp_fact inv_tcp_owners "$INV_TCP_OWNERS"
  vp_fact inv_3xui "$INV_3XUI"
  vp_fact inv_3xui_ours "$INV_3XUI_OURS"
  vp_fact inv_xray "$INV_XRAY"
  vp_fact inv_singbox "$INV_SINGBOX"
  vp_fact inv_web "$INV_WEB"
  vp_fact inv_docker "$INV_DOCKER"
  vp_fact inv_ufw "$INV_UFW"
  vp_fact inv_nftables "$INV_NFTABLES"
}

step_verify() {
  if ((INV_COLLECTED == 0)); then
    inventory__collect
  fi
  case "$INV_UFW" in
    active | inactive | absent) ;;
    *) vp_fail E_INVENTORY "inv_ufw 取值异常：${INV_UFW}" ;;
  esac
  case "${INV_3XUI}${INV_3XUI_OURS}${INV_XRAY}${INV_SINGBOX}${INV_DOCKER}${INV_NFTABLES}" in
    *[!01]*) vp_fail E_INVENTORY "盘点结果取值异常" ;;
    *) ;;
  esac
}
