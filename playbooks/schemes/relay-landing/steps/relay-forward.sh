# shellcheck shell=bash
# 中转机：用 nftables 把 WITH_LISTEN_PORT（TCP + UDP）转发到落地机 WITH_LANDING_ADDRESS:WITH_LANDING_PORT。
# 只做四层转发，不解密：Reality 握手在客户端和落地机之间完成，中转机上没有落地机的任何节点密钥。
# UDP 同样转发（Hysteria2 用同一个端口号的 UDP，以后不需要再改转发规则）。
#
# 规则放在独立的表 ip vps_pilot_relay 里，由 systemd 服务 vps-pilot-relay 在开机时加载，
# 不改动系统的 /etc/nftables.conf，也不影响 ufw / 其他防火墙的规则。
# ufw 已开启或 iptables FORWARD 默认 DROP（Docker）时，在对方的防火墙里放行转发（ufw route / iptables 规则）。
# 输入：WITH_LISTEN_PORT、WITH_LANDING_ADDRESS、WITH_LANDING_PORT

RELAY_DIR=/etc/vps-pilot
RELAY_NFT="${RELAY_DIR}/relay.nft"
RELAY_UNIT=/etc/systemd/system/vps-pilot-relay.service
RELAY_SYSCTL=/etc/sysctl.d/90-vps-pilot-forward.conf
# 出口列表：每行 "对外端口 落地机IP 落地机端口"（多个落地机时都在这里，规则按行生成）
# 路径跟着 RELAY_DIR 走（测试里会改 RELAY_DIR），所以用函数算而不是变量
relay__exits_file() { printf '%s/relay-exits' "$RELAY_DIR"; }

relay__landing_ip() {
  local a="$WITH_LANDING_ADDRESS"
  if [[ "$a" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf '%s' "$a"
  else
    getent ahostsv4 "$a" | awk 'NR == 1 {print $1}'
  fi
}

# 解析一个地址（IP 原样返回，域名解析成 IPv4）；解析不出来返回 1
relay__resolve_ip() {
  local a="$1" out
  if [[ "$a" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf '%s' "$a"
    return 0
  fi
  out="$(getent ahostsv4 "$a" | awk 'NR == 1 {print $1}')"
  [[ -n "$out" ]] || return 1
  printf '%s' "$out"
  return 0
}

# FORWARD 放行方式：ufw 已开启（适配层）→ ufw；否则 iptables 的 FORWARD 默认 DROP（例如 Docker）→ iptables；否则 none。
# nftables 里一个 base chain 的 accept 不能阻止其他链（ufw / Docker 的 iptables 规则）的 drop，
# 所以不在本表里放行，而是在对方的防火墙里加规则。
relay__fw_mode() {
  if fw_is_active; then
    printf 'ufw'
  elif iptables -S FORWARD 2>/dev/null </dev/null | grep -Fx -- '-P FORWARD DROP' >/dev/null; then
    printf 'iptables'
  else
    printf 'none'
  fi
}

# 出口列表（"对外端口 落地机IP 落地机端口"，按对外端口排序）
relay__exits_read() {
  [[ -f "$(relay__exits_file)" ]] || return 0
  cat "$(relay__exits_file)"
}

# 记录本出口（同端口的旧记录会被替换；其它出口的记录保留）
# WITH_EXITS 是本次计划的全部出口（"对外端口 落地机IP 落地机端口" 分号分隔）：
# 文件里不在清单中的行会被丢弃，计划里删掉的出口不会留下残留转发规则。
relay__exits_write() {
  local ip="$1" tmp port lip lport resolved
  mkdir -p "$RELAY_DIR"
  # 临时文件放在同一个目录：mv 是原子替换
  tmp="$(mktemp "${RELAY_DIR}/.relay-exits.XXXXXX")"
  if [[ -n "${WITH_EXITS:-}" ]]; then
    # 本次计划的清单是权威：计划里删掉的出口不会留下残留规则
    # 清单里的地址可能是域名：nft 规则只认 IP，这里逐条解析
    while read -r port lip lport; do
      [[ -n "$port" ]] || continue
      if [[ "$port" == "$WITH_LISTEN_PORT" ]]; then
        resolved="$ip"
      else
        resolved="$(relay__resolve_ip "$lip")" || vp_fail E_RELAY_RESOLVE "无法解析落地机地址：${lip}"
      fi
      printf '%s %s %s\n' "$port" "$resolved" "$lport"
    done < <(printf '%s\n' "${WITH_EXITS//;/$'\n'}") | sort -n >"$tmp"
  else
    {
      relay__exits_read | awk -v p="$WITH_LISTEN_PORT" '$1 != p'
      printf '%s %s %s\n' "$WITH_LISTEN_PORT" "$ip" "$WITH_LANDING_PORT"
    } | sort -n >"$tmp"
  fi
  mv "$tmp" "$(relay__exits_file)"
  chmod 600 "$(relay__exits_file)"
  # 计划里删掉的出口：中转机上残留的 ufw 放行规则也清掉（转发规则本身已随清单裁掉）
  relay__ufw_route_prune
}

# 本出口那一行（给了落地机 IP 就用它，否则取状态文件里已记录的）
relay__current_line() {
  local ip="${1:-}"
  if [[ -n "$ip" ]]; then
    printf '%s %s %s\n' "$WITH_LISTEN_PORT" "$ip" "$WITH_LANDING_PORT"
  else
    relay__exits_read | awk -v p="$WITH_LISTEN_PORT" '$1 == p {print; exit}'
  fi
}

# 全部出口的行（其它出口的记录 + 本出口），按对外端口排序
relay__exits_lines() {
  {
    relay__exits_read | awk -v p="$WITH_LISTEN_PORT" '$1 != p'
    relay__current_line "${1:-}"
  } | sed '/^[[:space:]]*$/d' | sort -n
}

# 规则集：按出口列表生成（多个落地机各一条 DNAT / masquerade 规则，共用一张表）
# fib daddr type local：只改写目的地址是本机的包，避免本机上的容器访问外部同端口时被改写
relay__ruleset() {
  cat <<EOT
# 由 vps-pilot 生成（relay-landing/relay-forward）
table ip vps_pilot_relay {
  chain prerouting {
    type nat hook prerouting priority dstnat; policy accept;
EOT
  local port ip lport
  while read -r port ip lport; do
    [[ -n "$port" ]] || continue
    printf '    fib daddr type local meta l4proto { tcp, udp } th dport %s dnat ip to %s:%s\n' "$port" "$ip" "$lport"
  done < <(relay__exits_lines "${1:-}")
  cat <<EOT
  }
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
EOT
  while read -r port ip lport; do
    [[ -n "$port" ]] || continue
    printf '    ip daddr %s meta l4proto { tcp, udp } th dport %s masquerade\n' "$ip" "$lport"
  done < <(relay__exits_lines "${1:-}")
  cat <<EOT
  }
}
EOT
}

# iptables 方式的三条规则参数（带注释标记，便于检查和删除）：落地机 tcp / udp 端口，以及已建立连接
RELAY_IPT_TAG=vps-pilot-relay
relay__ipt_rules() {
  local ip="$1"
  printf '%s\n' \
    "-d ${ip} -p tcp --dport ${WITH_LANDING_PORT} -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT" \
    "-d ${ip} -p udp --dport ${WITH_LANDING_PORT} -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT" \
    "-m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT"
}

# 全部出口的 iptables 放行规则（服务启动时插入）；第一个参数是本出口的落地机 IP
relay__ipt_rules_all() {
  local ip="$1" port lip lport
  while read -r port lip lport; do
    [[ -n "$port" ]] || continue
    printf '%s\n' \
      "-d ${lip} -p tcp --dport ${lport} -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT" \
      "-d ${lip} -p udp --dport ${lport} -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT"
  done < <(relay__exits_lines "$ip")
  printf '%s\n' "-m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT"
}

# relay__unit <fw 方式> <本出口的落地机 IP>
relay__unit() {
  local mode="$1" ip="$2" rule
  cat <<EOT
[Unit]
Description=vps-pilot relay forwarding (nftables)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStartPre=-/usr/sbin/nft delete table ip vps_pilot_relay
ExecStart=/usr/sbin/nft -f ${RELAY_NFT}
EOT
  if [[ "$mode" == "iptables" ]]; then
    # iptables FORWARD 默认 DROP（Docker 等）：开机时插入放行规则，停止时删除
    while IFS= read -r rule; do
      printf "ExecStartPost=/bin/sh -c 'iptables -C FORWARD %s || iptables -I FORWARD 1 %s'\n" "$rule" "$rule"
    done < <(relay__ipt_rules_all "$ip")
  fi
  printf 'ExecStop=-/usr/sbin/nft delete table ip vps_pilot_relay\n'
  if [[ "$mode" == "iptables" ]]; then
    # 按注释标记清理 FORWARD 里所有本工具的规则（不管之前是哪个落地机 / 端口加的）；$$ 是 systemd 对 $ 的转义
    printf '%s\n' "ExecStop=-/bin/sh -c 'iptables -S FORWARD | grep -F -- ${RELAY_IPT_TAG} | sed \"s/^-A /-D /\" | while IFS= read -r r; do iptables \$\$r; done'"
  fi
  cat <<EOT

[Install]
WantedBy=multi-user.target
EOT
}

# 转发放行规则是否真实存在（ufw route 行 / iptables -C）
relay__forward_ok() {
  local ip="$1" mode="$2" rule proto
  case "$mode" in
    ufw)
      for proto in tcp udp; do
        fw_route_allows "$ip" "$WITH_LANDING_PORT" "$proto" || return 1
      done
      ;;
    iptables)
      while IFS= read -r rule; do
        # shellcheck disable=SC2086  # 规则参数需要按空格拆开
        iptables -C FORWARD $rule </dev/null >/dev/null 2>&1 || return 1
      done < <(relay__ipt_rules "$ip")
      ;;
  esac
  return 0
}

# ufw：清掉不在本次清单里的出口的放行规则（计划里删掉出口时不留残留）
relay__ufw_route_prune() {
  local rec="${VP_STATE_DIR}/fw-route-allow" line ip port proto keep
  [[ -f "$rec" ]] || return 0
  # 保留的落地机端口集合（前后加空格便于匹配）
  keep=" $(relay__exits_read | awk '{print $3}' | tr '\n' ' ')"
  : >"$rec.keep"
  while read -r line; do
    [[ -n "$line" ]] || continue
    ip="${line%% *}"; rest="${line#* }"; port="${rest%% *}"; proto="${rest##* }"
    if [[ "$keep" == *" $port "* ]]; then
      printf '%s\n' "$line" >>"$rec.keep"
    else
      fw_delete_route_allow "$ip" "$port" "$proto" || true
    fi
  done <"$rec"
  mv "$rec.keep" "$rec"
}

# ufw：先记录再放行（中途中断时 reset 也能撤销），记录到状态目录
relay__ufw_route_apply() {
  local ip="$1" proto rec="${VP_STATE_DIR}/fw-route-allow" line
  mkdir -p "$VP_STATE_DIR"
  for proto in tcp udp; do
    line="${ip} ${WITH_LANDING_PORT} ${proto}"
    if ! fw_route_allows "$ip" "$WITH_LANDING_PORT" "$proto"; then
      if ! { [[ -f "$rec" ]] && grep -Fx -- "$line" "$rec" >/dev/null; }; then
        printf '%s\n' "$line" >>"$rec"
      fi
      fw_route_allow "$ip" "$WITH_LANDING_PORT" "$proto"
    fi
  done
}

# 中转机访问落地机时使用的本机出口地址（落地机看到的来源；NAT 环境下可能与公网地址不同）
relay__egress_ip() {
  ip -4 route get "$1" </dev/null 2>/dev/null |
    awk '{for (i = 1; i < NF; i++) if ($i == "src" && !f) {print $(i + 1); f = 1}}'
}

relay__landing_reachable() {
  timeout 5 bash -c "exec 3<>/dev/tcp/$1/${WITH_LANDING_PORT}" 2>/dev/null
}

# 规则变化后，已有的 UDP 连接跟踪还指向旧目标：清掉入口端口的 UDP 条目（conntrack 不存在或没有条目都不算失败）
relay__flush_udp_conntrack() {
  if vp_have conntrack; then
    conntrack -D -p udp --orig-port-dst "$WITH_LISTEN_PORT" </dev/null >/dev/null 2>&1 || true
  fi
}

step_check() {
  local ip mode
  ip="$(relay__landing_ip || true)"
  [[ -n "$ip" ]] || return 1
  mode="$(relay__fw_mode)"
  # 期望的规则集 = 已记录的其它出口 + 本出口（多出口时本出口还没记录时也不该判定为“已满足”）
  [[ -f "$RELAY_NFT" && "$(cat "$RELAY_NFT")" == "$(relay__ruleset "$ip")" ]] &&
    [[ -f "$RELAY_UNIT" && "$(cat "$RELAY_UNIT")" == "$(relay__unit "$mode" "$ip")" ]] &&
    nft list table ip vps_pilot_relay >/dev/null 2>&1 &&
    [[ "$(sysctl -n net.ipv4.ip_forward)" == "1" ]] &&
    systemctl is-enabled --quiet vps-pilot-relay &&
    relay__forward_ok "$ip" "$mode"
}

step_apply() {
  local ip mode
  ip="$(relay__landing_ip || true)"
  [[ -n "$ip" ]] || vp_fail E_RELAY_RESOLVE "无法解析落地机地址：${WITH_LANDING_ADDRESS}"
  # 本机程序占用对外端口（TCP 或 UDP）时，转发规则会被它抢走；转发规则本身不占用套接字，不受影响
  if ss -Hltn "sport = :${WITH_LISTEN_PORT}" | grep . >/dev/null ||
    ss -Hlun "sport = :${WITH_LISTEN_PORT}" | grep . >/dev/null; then
    vp_fail E_PORT_IN_USE "中转机的 ${WITH_LISTEN_PORT} 端口（TCP / UDP）已被本机程序占用，转发规则会被它抢走"
  fi
  if ! relay__landing_reachable "$ip"; then
    vp_fail E_RELAY_LANDING_UNREACHABLE "中转机连不上落地机 ${ip}:${WITH_LANDING_PORT}（落地机未部署好，或被落地机防火墙 / 安全组拦截）"
  fi

  pkg_install nftables
  # conntrack 只用于清理旧的 UDP 连接跟踪，装不上不影响转发
  if ! (pkg_install conntrack) >/dev/null 2>&1; then
    vp_warn "conntrack 没有安装成功，修改转发规则后旧的 UDP 连接可能要等超时才会切换"
  fi
  printf '# 由 vps-pilot 生成\nnet.ipv4.ip_forward = 1\n' >"$RELAY_SYSCTL"
  sysctl -q -p "$RELAY_SYSCTL"

  mode="$(relay__fw_mode)"
  if [[ "$mode" == "ufw" ]]; then
    relay__ufw_route_apply "$ip"
  fi
  # 换 unit 之前先停旧服务：停止时执行的是旧 unit 的 ExecStop，能清掉防火墙方式变化前留下的 iptables 规则
  if [[ -f "$RELAY_UNIT" ]]; then
    systemctl stop vps-pilot-relay >/dev/null 2>&1 || true
  fi
  mkdir -p "$RELAY_DIR"
  # 先记录本出口，再按全部出口生成规则（多个落地机共存，互不覆盖）
  relay__exits_write "$ip"
  relay__ruleset "$ip" >"$RELAY_NFT"
  nft -c -f "$RELAY_NFT" || vp_fail E_RELAY_NFT "nftables 规则校验失败"
  relay__unit "$mode" "$ip" >"$RELAY_UNIT"
  systemctl daemon-reload
  systemctl enable vps-pilot-relay >/dev/null 2>&1
  systemctl restart vps-pilot-relay
  relay__flush_udp_conntrack
}

step_verify() {
  local ip mode table egress
  ip="$(relay__landing_ip || true)"
  [[ -n "$ip" ]] || vp_fail E_RELAY_RESOLVE "无法解析落地机地址：${WITH_LANDING_ADDRESS}"
  nft list table ip vps_pilot_relay >/dev/null 2>&1 || vp_fail E_RELAY_NOT_LOADED "转发规则没有加载"
  [[ "$(sysctl -n net.ipv4.ip_forward)" == "1" ]] || vp_fail E_RELAY_FORWARD_OFF "ip_forward 没有开启"
  table="$(nft list table ip vps_pilot_relay 2>/dev/null </dev/null)"
  if ! grep -E 'l4proto \{ ?tcp, udp ?\}' <<<"$table" >/dev/null; then
    vp_fail E_RELAY_NOT_LOADED "已加载的转发规则里没有同时覆盖 TCP 和 UDP 的 DNAT 规则"
  fi
  mode="$(relay__fw_mode)"
  if ! relay__forward_ok "$ip" "$mode"; then
    vp_fail E_RELAY_FORWARD_BLOCKED "防火墙（${mode}）会拦截转发流量，但转发放行规则不存在"
  fi
  relay__landing_reachable "$ip" || vp_fail E_RELAY_LANDING_UNREACHABLE "中转机连不上落地机 ${ip}:${WITH_LANDING_PORT}"
  egress="$(relay__egress_ip "$ip" || true)"
  vp_fact relay_landing_ip "$ip"
  vp_fact relay_listen_port "$WITH_LISTEN_PORT"
  # 落地机看到的来源地址：放行名单要包含它（NAT / 多网卡时与中转机地址可能不同）
  vp_fact relay_egress_ip "$egress"
}
