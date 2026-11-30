# shellcheck shell=bash
# 中转机：用 nftables 把 WITH_LISTEN_PORT/tcp 转发到落地机 WITH_LANDING_ADDRESS:WITH_LANDING_PORT。
# 只做四层转发，不解密：Reality 握手在客户端和落地机之间完成，中转机上没有任何节点密钥。
#
# 规则放在独立的表 ip vps_pilot_relay 里，由 systemd 服务 vps-pilot-relay 在开机时加载，
# 不改动系统的 /etc/nftables.conf，也不影响 ufw / 其他防火墙的规则。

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

relay__ruleset() {
  local ip="$1"
  cat <<EOF
# 由 vps-pilot 生成（relay-landing/relay-forward）
table ip vps_pilot_relay {
  chain prerouting {
    type nat hook prerouting priority dstnat; policy accept;
    tcp dport ${WITH_LISTEN_PORT} dnat to ${ip}:${WITH_LANDING_PORT}
  }
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    ip daddr ${ip} tcp dport ${WITH_LANDING_PORT} masquerade
  }
}
EOF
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

relay__landing_reachable() {
  timeout 5 bash -c "exec 3<>/dev/tcp/$1/${WITH_LANDING_PORT}" 2>/dev/null
}

step_check() {
  local ip
  ip="$(relay__landing_ip)" || return 1
  [[ -n "$ip" && -f "$RELAY_NFT" && "$(cat "$RELAY_NFT")" == "$(relay__ruleset "$ip")" ]] &&
    nft list table ip vps_pilot_relay >/dev/null 2>&1 &&
    [[ "$(sysctl -n net.ipv4.ip_forward)" == "1" ]] &&
    systemctl is-enabled --quiet vps-pilot-relay
}

step_apply() {
  local ip
  ip="$(relay__landing_ip)"
  [[ -n "$ip" ]] || vp_fail E_RELAY_RESOLVE "无法解析落地机地址：${WITH_LANDING_ADDRESS}"
  if ss -Hltn "sport = :${WITH_LISTEN_PORT}" | grep . >/dev/null; then
    vp_fail E_PORT_IN_USE "中转机的 ${WITH_LISTEN_PORT} 端口已被本机程序占用，转发规则会被它抢走"
  fi
  if ! relay__landing_reachable "$ip"; then
    vp_fail E_RELAY_LANDING_UNREACHABLE "中转机连不上落地机 ${ip}:${WITH_LANDING_PORT}（落地机未部署好，或被落地机防火墙 / 安全组拦截）"
  fi

  pkg_install nftables
  printf '# 由 vps-pilot 生成\nnet.ipv4.ip_forward = 1\n' >"$RELAY_SYSCTL"
  sysctl -q -p "$RELAY_SYSCTL"

  mkdir -p "$RELAY_DIR"
  relay__ruleset "$ip" >"$RELAY_NFT"
  nft -c -f "$RELAY_NFT" || vp_fail E_RELAY_NFT "nftables 规则校验失败"
  relay__unit >"$RELAY_UNIT"
  systemctl daemon-reload
  systemctl enable vps-pilot-relay >/dev/null 2>&1
  systemctl restart vps-pilot-relay
}

step_verify() {
  local ip
  ip="$(relay__landing_ip)"
  nft list table ip vps_pilot_relay >/dev/null 2>&1 || vp_fail E_RELAY_NOT_LOADED "转发规则没有加载"
  [[ "$(sysctl -n net.ipv4.ip_forward)" == "1" ]] || vp_fail E_RELAY_FORWARD_OFF "ip_forward 没有开启"
  # FORWARD 链默认拒绝时（例如开启了 ufw）转发会被拦，提前报出来
  if iptables -S FORWARD 2>/dev/null | grep -Fx -- '-P FORWARD DROP' >/dev/null; then
    vp_warn "FORWARD 链默认策略是 DROP（可能开启了 ufw 或 Docker），转发可能被拦截"
  fi
  relay__landing_reachable "$ip" || vp_fail E_RELAY_LANDING_UNREACHABLE "中转机连不上落地机 ${ip}:${WITH_LANDING_PORT}"
  vp_fact relay_landing_ip "$ip"
  vp_fact relay_listen_port "$WITH_LISTEN_PORT"
}
