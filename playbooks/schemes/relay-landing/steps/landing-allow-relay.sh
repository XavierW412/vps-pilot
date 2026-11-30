# shellcheck shell=bash
# 落地机（可选）：节点端口只接受中转机的连接，其他来源直接丢弃。
# 这样落地机 IP 即使被探测，也看不到节点端口在工作；只影响节点端口，不影响 SSH，没有失联风险。
# 输入：WITH_RELAY_ADDRESS、WITH_PORT

ALLOW_DIR=/etc/vps-pilot
ALLOW_NFT="${ALLOW_DIR}/landing-allow.nft"
ALLOW_UNIT=/etc/systemd/system/vps-pilot-landing-allow.service

allow__relay_ip() {
  local a="$WITH_RELAY_ADDRESS"
  if [[ "$a" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf '%s' "$a"
  else
    getent ahostsv4 "$a" | awk 'NR == 1 {print $1}'
  fi
}

allow__ruleset() {
  cat <<EOF
# 由 vps-pilot 生成（relay-landing/landing-allow-relay）
table inet vps_pilot_landing {
  chain input {
    type filter hook input priority filter; policy accept;
    tcp dport ${WITH_PORT} ip saddr ${1} accept
    tcp dport ${WITH_PORT} drop
  }
}
EOF
}

allow__unit() {
  cat <<EOF
[Unit]
Description=vps-pilot landing allowlist (nftables)
After=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStartPre=-/usr/sbin/nft delete table inet vps_pilot_landing
ExecStart=/usr/sbin/nft -f ${ALLOW_NFT}
ExecStop=-/usr/sbin/nft delete table inet vps_pilot_landing

[Install]
WantedBy=multi-user.target
EOF
}

step_check() {
  local ip
  ip="$(allow__relay_ip)" || return 1
  [[ -n "$ip" && -f "$ALLOW_NFT" && "$(cat "$ALLOW_NFT")" == "$(allow__ruleset "$ip")" ]] &&
    nft list table inet vps_pilot_landing >/dev/null 2>&1 &&
    systemctl is-enabled --quiet vps-pilot-landing-allow
}

step_apply() {
  local ip
  ip="$(allow__relay_ip)"
  [[ -n "$ip" ]] || vp_fail E_ALLOW_RESOLVE "无法解析中转机地址：${WITH_RELAY_ADDRESS}"
  pkg_install nftables
  mkdir -p "$ALLOW_DIR"
  allow__ruleset "$ip" >"$ALLOW_NFT"
  nft -c -f "$ALLOW_NFT" || vp_fail E_ALLOW_NFT "nftables 规则校验失败"
  allow__unit >"$ALLOW_UNIT"
  systemctl daemon-reload
  systemctl enable vps-pilot-landing-allow >/dev/null 2>&1
  systemctl restart vps-pilot-landing-allow
}

step_verify() {
  nft list table inet vps_pilot_landing >/dev/null 2>&1 || vp_fail E_ALLOW_NOT_LOADED "放行规则没有加载"
  vp_fact landing_allow_relay "$(allow__relay_ip)"
}
