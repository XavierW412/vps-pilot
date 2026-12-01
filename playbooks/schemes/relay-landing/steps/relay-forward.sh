# shellcheck shell=bash
# 中转机：用 nftables 把 WITH_LISTEN_PORT（TCP + UDP）转发到落地机 WITH_LANDING_ADDRESS:WITH_LANDING_PORT。
# 只做四层转发，不解密：Reality 握手在客户端和落地机之间完成，中转机上没有落地机的任何节点密钥。
# UDP 同样转发（Hysteria2 用同一个端口号的 UDP，以后不需要再改转发规则）。
#
# 规则放在独立的表 ip vps_pilot_relay 里，由 systemd 服务 vps-pilot-relay 在开机时加载，
# 不改动系统的 /etc/nftables.conf，也不影响 ufw / 其他防火墙的规则。
# ufw 已开启或 iptables FORWARD 默认 DROP 时，表里再加一条 forward 链放行经过 DNAT 的转发流量。
# 输入：WITH_LISTEN_PORT、WITH_LANDING_ADDRESS、WITH_LANDING_PORT

RELAY_DIR=/etc/vps-pilot
RELAY_NFT="${RELAY_DIR}/relay.nft"
RELAY_UNIT=/etc/systemd/system/vps-pilot-relay.service
RELAY_SYSCTL=/etc/sysctl.d/90-vps-pilot-forward.conf

relay__landing_ip() {
  local a="$WITH_LANDING_ADDRESS"
  if [[ "$a" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf '%s' "$a"
  else
    getent ahostsv4 "$a" | awk 'NR == 1 {print $1}'
  fi
}

# FORWARD 链是否会拦截转发流量：ufw 已开启（适配层）或 iptables 的 FORWARD 默认策略是 DROP（例如 Docker）
relay__forward_blocked() {
  if fw_is_active; then
    return 0
  fi
  iptables -S FORWARD 2>/dev/null </dev/null | grep -Fx -- '-P FORWARD DROP' >/dev/null
}

# relay__ruleset <落地机 IP> <是否需要 forward 链：1 / 0>
relay__ruleset() {
  local ip="$1" fwd="$2"
  cat <<EOT
# 由 vps-pilot 生成（relay-landing/relay-forward）
table ip vps_pilot_relay {
  chain prerouting {
    type nat hook prerouting priority dstnat; policy accept;
    meta l4proto { tcp, udp } th dport ${WITH_LISTEN_PORT} dnat ip to ${ip}:${WITH_LANDING_PORT}
  }
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    ip daddr ${ip} meta l4proto { tcp, udp } th dport ${WITH_LANDING_PORT} masquerade
  }
EOT
  if [[ "$fwd" == "1" ]]; then
    cat <<EOT
  chain forward {
    type filter hook forward priority filter - 1; policy accept;
    ct status dnat accept
    ct state established,related accept
  }
EOT
  fi
  printf '}\n'
}

relay__unit() {
  cat <<EOF
[Unit]
Description=vps-pilot relay forwarding (nftables)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStartPre=-/usr/sbin/nft delete table ip vps_pilot_relay
ExecStart=/usr/sbin/nft -f ${RELAY_NFT}
ExecStop=-/usr/sbin/nft delete table ip vps_pilot_relay

[Install]
WantedBy=multi-user.target
EOF
}

# 当前环境应有的规则文本（需不需要 forward 链取决于 ufw / iptables 状态）
relay__wanted() {
  local fwd=0
  if relay__forward_blocked; then
    fwd=1
  fi
  relay__ruleset "$1" "$fwd"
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
  local ip
  ip="$(relay__landing_ip)" || return 1
  [[ -n "$ip" && -f "$RELAY_NFT" && "$(cat "$RELAY_NFT")" == "$(relay__wanted "$ip")" ]] &&
    nft list table ip vps_pilot_relay >/dev/null 2>&1 &&
    [[ "$(sysctl -n net.ipv4.ip_forward)" == "1" ]] &&
    systemctl is-enabled --quiet vps-pilot-relay
}

step_apply() {
  local ip
  ip="$(relay__landing_ip)"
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

  mkdir -p "$RELAY_DIR"
  relay__wanted "$ip" >"$RELAY_NFT"
  nft -c -f "$RELAY_NFT" || vp_fail E_RELAY_NFT "nftables 规则校验失败"
  relay__unit >"$RELAY_UNIT"
  systemctl daemon-reload
  systemctl enable vps-pilot-relay >/dev/null 2>&1
  systemctl restart vps-pilot-relay
  relay__flush_udp_conntrack
}

step_verify() {
  local ip table
  ip="$(relay__landing_ip)"
  nft list table ip vps_pilot_relay >/dev/null 2>&1 || vp_fail E_RELAY_NOT_LOADED "转发规则没有加载"
  [[ "$(sysctl -n net.ipv4.ip_forward)" == "1" ]] || vp_fail E_RELAY_FORWARD_OFF "ip_forward 没有开启"
  table="$(nft list table ip vps_pilot_relay 2>/dev/null </dev/null)"
  if ! grep -E 'l4proto \{ ?tcp, udp ?\}' <<<"$table" >/dev/null; then
    vp_fail E_RELAY_NOT_LOADED "已加载的转发规则里没有同时覆盖 TCP 和 UDP 的 DNAT 规则"
  fi
  if relay__forward_blocked && ! grep 'ct status dnat accept' <<<"$table" >/dev/null; then
    vp_fail E_RELAY_NOT_LOADED "FORWARD 链会拦截转发流量，但转发表里没有放行规则"
  fi
  relay__landing_reachable "$ip" || vp_fail E_RELAY_LANDING_UNREACHABLE "中转机连不上落地机 ${ip}:${WITH_LANDING_PORT}"
  vp_fact relay_landing_ip "$ip"
  vp_fact relay_listen_port "$WITH_LISTEN_PORT"
}
