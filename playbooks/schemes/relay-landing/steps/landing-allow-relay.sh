# shellcheck shell=bash
# 落地机（可选）：节点端口（TCP + UDP）只接受中转机的连接，其他来源直接丢弃。
# 这样落地机 IP 即使被探测，也看不到节点端口在工作；只影响列表里的端口，不影响 SSH，没有失联风险。
# Hysteria2 用同一端口号的 UDP，所以 TCP 和 UDP 一起处理。
# 端口是列表（逗号分隔）：以后 CDN 回源端口会另加一条只放行 Cloudflare 的规则，不放进这个列表。
# 放行的来源是“中转机可能的出口地址”集合：中转机地址的解析结果 ∪ 中转机探测到的公网地址（WITH_RELAY_PUBLIC_IP）
# ∪ 中转机访问落地机时的本机出口地址（WITH_RELAY_EGRESS_IP，多网卡时可为逗号分隔列表）。NAT / 多网卡时这几个地址可能不同，只认其一会把中转机自己拦在外面。
# 出口地址是内网地址（RFC1918 / CGNAT）而本机地址（WITH_LANDING_ADDRESS）不是内网地址时，该出口地址不会出现在落地机看到的来源里，不放行。
# 输入：WITH_RELAY_ADDRESS、WITH_LANDING_ADDRESS、WITH_RELAY_PUBLIC_IP、WITH_RELAY_EGRESS_IP（后两个可为空；后者支持逗号分隔多个地址）、WITH_PORTS（例如 "24680" 或 "24680,24681"）
# WITH_ALLOW_DIRECT=true：允许客户端直连这台落地机（节点端口对所有来源开放），此时不装限制表，只把旧的限制撤掉。

ALLOW_DIR=/etc/vps-pilot
ALLOW_NFT="${ALLOW_DIR}/landing-allow.nft"
ALLOW_UNIT=/etc/systemd/system/vps-pilot-landing-allow.service

allow__relay_ip() {
  local a="$WITH_RELAY_ADDRESS"
  if [[ "$a" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf '%s' "$a"
  else
    getent ahostsv4 "$a" </dev/null | awk 'NR == 1 {print $1}'
  fi
}

# 是否私有 / CGNAT 地址：10/8、172.16/12、192.168/16、100.64/10
allow__is_private() {
  local a b
  IFS=. read -r a b _ _ <<<"$1"
  [[ "$a" =~ ^[0-9]+$ && "${b:-}" =~ ^[0-9]+$ ]] || return 1
  ((a == 10)) && return 0
  ((a == 172 && b >= 16 && b <= 31)) && return 0
  ((a == 192 && b == 168)) && return 0
  ((a == 100 && b >= 64 && b <= 127)) && return 0
  return 1
}

# 来源地址集合 "a, b"（去重，只收 IPv4；解析失败输出空并返回 1）
allow__relay_set() {
  local ip item out=""
  local -a egress_items=()
  ip="$(allow__relay_ip)"
  [[ -n "$ip" ]] || return 1
  for item in "$ip" "${WITH_RELAY_PUBLIC_IP:-}"; do
    [[ "$item" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
    case ", ${out}, " in
      *", ${item}, "*) ;;
      *) out="${out:+${out}, }${item}" ;;
    esac
  done
  if [[ -n "${WITH_RELAY_EGRESS_IP:-}" ]]; then
    IFS=',' read -r -a egress_items <<<"${WITH_RELAY_EGRESS_IP}"
    for item in "${egress_items[@]}"; do
      item="${item//[[:space:]]/}"
      [[ "$item" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
      # 中转机的内网出口地址：落地机在公网时看到的来源不会是它（NAT 之后是公网地址），不放行
      if [[ "$item" != "$ip" ]] &&
        [[ -n "${WITH_LANDING_ADDRESS:-}" ]] &&
        allow__is_private "$item" && ! allow__is_private "${WITH_LANDING_ADDRESS}"; then
        continue
      fi
      case ", ${out}, " in
        *", ${item}, "*) ;;
        *) out="${out:+${out}, }${item}" ;;
      esac
    done
  fi
  printf '%s' "$out"
}

# 地址不一致时提醒（只是警告：集合里全部放行）
allow__warn_mismatch() {
  local ip="$1"
  if [[ -n "${WITH_RELAY_PUBLIC_IP:-}" && "$WITH_RELAY_PUBLIC_IP" != "$ip" ]]; then
    vp_warn "中转机的公网地址（${WITH_RELAY_PUBLIC_IP}）与配置的地址（${ip}）不一致（NAT？），两者都已放行"
  fi
}

# 端口列表 "a,b" → nft 集合内容 "a, b"；任何一项不是数字就输出空并返回 1
allow__port_set() {
  local item out=""
  local -a items
  IFS=',' read -r -a items <<<"${WITH_PORTS:-}"
  for item in "${items[@]}"; do
    item="${item// /}"
    [[ "$item" =~ ^[0-9]+$ ]] || return 1
    out="${out:+${out}, }${item}"
  done
  [[ -n "$out" ]] || return 1
  printf '%s' "$out"
}

# allow__ipv6_port_set：可选的直连 IPv6 放行端口集合（仅放行开启直连的端口，不放行仅中转的端口）
allow__ipv6_port_set() {
  local item out=""
  local -a items
  [[ -n "${WITH_ALLOW_IPV6_PORTS:-}" ]] || return 0
  IFS=',' read -r -a items <<<"${WITH_ALLOW_IPV6_PORTS}"
  for item in "${items[@]}"; do
    item="${item// /}"
    [[ -n "$item" ]] || continue
    [[ "$item" =~ ^[0-9]+$ ]] || return 1
    out="${out:+${out}, }${item}"
  done
  printf '%s' "$out"
}

# allow__ruleset <中转机来源地址集合> <端口集合> [直连 IPv6 放行端口集合]
allow__ruleset() {
  local srcs="$1" ports="$2" v6ports="${3:-}"
  cat <<EOT
# 由 vps-pilot 生成（relay-landing/landing-allow-relay）
table inet vps_pilot_landing {
  chain input {
    type filter hook input priority filter; policy accept;
    meta l4proto { tcp, udp } th dport { ${ports} } ip saddr { ${srcs} } accept
EOT
  if [[ -n "$v6ports" ]]; then
    printf '    meta nfproto ipv6 meta l4proto { tcp, udp } th dport { %s } accept\n' "$v6ports"
  fi
  cat <<EOT
    meta l4proto { tcp, udp } th dport { ${ports} } drop
  }
}
EOT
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

# 允许直连（WITH_ALLOW_DIRECT=true）？
allow__direct_enabled() {
  case "${WITH_ALLOW_DIRECT:-false}" in
    true|1|yes|on) return 0 ;;
    *) return 1 ;;
  esac
}

step_check() {
  local srcs set v6set
  if allow__direct_enabled; then
    # 直连模式：限制表不该加载、服务不该启用、规则文件也该删掉
    # （少了任何一条，重启后限制表可能被重新加载回来，“允许直连”就静默变回“只允许中转”）
    ! nft list table inet vps_pilot_landing >/dev/null 2>&1 &&
      ! systemctl is-enabled --quiet vps-pilot-landing-allow 2>/dev/null &&
      [[ ! -f "$ALLOW_NFT" ]]
    return
  fi
  srcs="$(allow__relay_set)" || return 1
  set="$(allow__port_set)" || return 1
  v6set="$(allow__ipv6_port_set)" || return 1
  [[ -n "$srcs" && -f "$ALLOW_NFT" && "$(cat "$ALLOW_NFT")" == "$(allow__ruleset "$srcs" "$set" "$v6set")" ]] &&
    nft list table inet vps_pilot_landing >/dev/null 2>&1 &&
    systemctl is-enabled --quiet vps-pilot-landing-allow
}

step_apply() {
  local srcs set v6set ip tmp_dir tmp_nft
  if allow__direct_enabled; then
    # 允许直连：撤掉限制（节点端口对所有来源开放，中转机照常能连）
    systemctl stop vps-pilot-landing-allow >/dev/null 2>&1 || true
    systemctl disable vps-pilot-landing-allow >/dev/null 2>&1 || true
    nft delete table inet vps_pilot_landing >/dev/null 2>&1 || true
    rm -f "$ALLOW_NFT"
    # 旧的服务文件会指向已删除的 nft 文件，一起删掉并刷新 systemd
    rm -f "$ALLOW_UNIT"
    systemctl daemon-reload >/dev/null 2>&1 || true
    vp_log "已允许直连：节点端口不再限制来源（中转机仍可连）"
    return
  fi
  ip="$(allow__relay_ip || true)"
  [[ -n "$ip" ]] || vp_fail E_ALLOW_RESOLVE "无法解析中转机地址：${WITH_RELAY_ADDRESS}"
  srcs="$(allow__relay_set)"
  set="$(allow__port_set)" || vp_fail E_ALLOW_PORTS "端口列表不合法：${WITH_PORTS:-（空）}"
  v6set="$(allow__ipv6_port_set)" || vp_fail E_ALLOW_PORTS "IPv6 放行端口列表不合法：${WITH_ALLOW_IPV6_PORTS:-（空）}"
  allow__warn_mismatch "$ip"
  pkg_install nftables
  tmp_dir="$(dirname "$ALLOW_NFT")"
  mkdir -p "$ALLOW_DIR" "$tmp_dir"
  tmp_nft="$(mktemp "${tmp_dir}/.landing-allow.nft.XXXXXX")"
  allow__ruleset "$srcs" "$set" "$v6set" >"$tmp_nft"
  if ! nft -c -f "$tmp_nft"; then
    rm -f "$tmp_nft"
    vp_fail E_ALLOW_NFT "nftables 规则校验失败"
  fi
  chmod 644 "$tmp_nft"
  mv -f "$tmp_nft" "$ALLOW_NFT"
  allow__unit >"$ALLOW_UNIT"
  systemctl daemon-reload
  systemctl enable vps-pilot-landing-allow >/dev/null 2>&1
  systemctl restart vps-pilot-landing-allow
}

step_verify() {
  local table
  if allow__direct_enabled; then
    if nft list table inet vps_pilot_landing >/dev/null 2>&1; then
      vp_fail E_ALLOW_NOT_LOADED "已允许直连，但限制来源的规则还在"
    fi
    if systemctl is-enabled --quiet vps-pilot-landing-allow 2>/dev/null; then
      vp_fail E_ALLOW_NOT_LOADED "已允许直连，但限制服务仍处于启用状态"
    fi
    vp_fact landing_allow_relay "允许直连（未限制来源）"
    return
  fi
  table="$(nft list table inet vps_pilot_landing 2>/dev/null </dev/null)" ||
    vp_fail E_ALLOW_NOT_LOADED "放行规则没有加载"
  if ! grep -E 'l4proto \{ ?tcp, udp ?\}' <<<"$table" >/dev/null; then
    vp_fail E_ALLOW_NOT_LOADED "已加载的规则里没有同时覆盖 TCP 和 UDP 的限制"
  fi
  local v6set
  v6set="$(allow__ipv6_port_set || true)"
  if [[ -n "$v6set" ]] && ! grep -E 'meta nfproto ipv6 .*accept' <<<"$table" >/dev/null; then
    vp_fail E_ALLOW_NOT_LOADED "已开启直连 IPv6 放行，但规则里缺少 IPv6 accept 规则"
  fi
  vp_fact landing_allow_relay "$(allow__relay_set)"
}
