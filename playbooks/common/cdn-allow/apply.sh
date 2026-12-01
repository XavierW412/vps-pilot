# shellcheck shell=bash
# CDN 回源端口（TCP）只接受 Cloudflare 网段，其他来源丢弃。只影响列表里的端口，不影响 SSH，没有失联风险。
#   - /etc/vps-pilot/cdn-allow.nft：独立表 inet vps_pilot_cdn（accept Cloudflare 网段，其余 drop；IPv6 来源也被丢弃）
#   - systemd 服务 vps-pilot-cdn-allow 开机加载
#   - ufw 已开启时：逐段 ufw allow from <网段> to any port <端口> proto tcp（经适配层），
#     先把“端口 网段”记到状态目录 fw-cdn-rules 再放行（reset 据此撤销）
# 输入：WITH_PORTS（端口，逗号分隔）、WITH_CIDRS（IPv4 网段，逗号分隔）

CDN_DIR=/etc/vps-pilot
CDN_NFT="${CDN_DIR}/cdn-allow.nft"
CDN_UNIT_NAME=vps-pilot-cdn-allow
CDN_UNIT="/etc/systemd/system/${CDN_UNIT_NAME}.service"
CDN_FW_FILE="${VP_STATE_DIR}/fw-cdn-rules"

# 逗号分隔列表 → 每行一项（去空白）
cdn__items() {
  local item
  local -a arr
  IFS=',' read -r -a arr <<<"$1"
  for item in ${arr[@]+"${arr[@]}"}; do
    item="${item//[[:space:]]/}"
    if [[ -n "$item" ]]; then
      printf '%s\n' "$item"
    fi
  done
}

# 端口集合 "a, b"；任何一项不是 1-65535 就返回 1
cdn__port_set() {
  local p out=""
  while read -r p; do
    [[ "$p" =~ ^[0-9]+$ ]] && ((p >= 1 && p <= 65535)) || return 1
    out="${out:+${out}, }${p}"
  done < <(cdn__items "${WITH_PORTS:-}")
  [[ -n "$out" ]] || return 1
  printf '%s' "$out"
}

# 网段集合 "a, b"；任何一项不是 IPv4 CIDR 就返回 1
cdn__cidr_set() {
  local c out=""
  while read -r c; do
    [[ "$c" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]+$ ]] || return 1
    out="${out:+${out}, }${c}"
  done < <(cdn__items "${WITH_CIDRS:-}")
  [[ -n "$out" ]] || return 1
  printf '%s' "$out"
}

# cdn__ruleset <网段集合> <端口集合>
cdn__ruleset() {
  cat <<EOT
# 由 vps-pilot 生成（common/cdn-allow）
add table inet vps_pilot_cdn
delete table inet vps_pilot_cdn
table inet vps_pilot_cdn {
  chain input {
    type filter hook input priority filter; policy accept;
    tcp dport { ${2} } ip saddr { ${1} } accept
    tcp dport { ${2} } drop
  }
}
EOT
}

cdn__unit() {
  cat <<EOF
[Unit]
Description=vps-pilot CDN origin allowlist (nftables)
After=network-pre.target
Before=network.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$1 -f ${CDN_NFT}
ExecStop=-$1 delete table inet vps_pilot_cdn

[Install]
WantedBy=multi-user.target
EOF
}

# ufw 开启时每个（端口, 网段）都有放行规则
cdn__ufw_ok() {
  local p c
  fw_is_active || return 0
  while read -r p; do
    while read -r c; do
      fw_allows_from_tcp "$c" "$p" || return 1
    done < <(cdn__items "${WITH_CIDRS:-}")
  done < <(cdn__items "${WITH_PORTS:-}")
}

cdn__ufw_open() {
  local p c
  fw_is_active || return 0
  mkdir -p "$VP_STATE_DIR"
  while read -r p; do
    while read -r c; do
      if ! fw_allows_from_tcp "$c" "$p"; then
        # 先记录再放行：中途中断时 reset 也能撤销（删除不存在的规则无害）
        printf '%s %s\n' "$p" "$c" >>"$CDN_FW_FILE"
        fw_allow_from_tcp "$c" "$p"
      fi
    done < <(cdn__items "${WITH_CIDRS:-}")
  done < <(cdn__items "${WITH_PORTS:-}")
}

# 端口变了：删除状态目录里记录的、端口不在当前列表里的旧 ufw 规则，并把它们从记录里去掉
cdn__ufw_prune() {
  [[ -f "$CDN_FW_FILE" ]] || return 0
  local port cidr keep="${CDN_FW_FILE}.new" cur
  cur=",$(cdn__items "${WITH_PORTS:-}" | tr '\n' ','),"
  : >"$keep"
  while read -r port cidr || [[ -n "${port:-}" ]]; do
    if [[ "$cur" == *",${port},"* ]]; then
      printf '%s %s\n' "$port" "$cidr" >>"$keep"
    elif [[ "$port" =~ ^[0-9]+$ && "${cidr:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]+$ ]]; then
      vp_log "删除旧端口 ${port} 的放行规则（${cidr}）"
      fw_delete_allow_from_tcp "$cidr" "$port"
    fi
  done <"$CDN_FW_FILE"
  mv -f "$keep" "$CDN_FW_FILE"
}

# 记录里有当前端口之外的旧规则
cdn__ufw_stale() {
  local port cidr cur
  [[ -f "$CDN_FW_FILE" ]] || return 1
  cur=",$(cdn__items "${WITH_PORTS:-}" | tr '\n' ','),"
  while read -r port cidr || [[ -n "${port:-}" ]]; do
    if [[ -n "$port" && "$cur" != *",${port},"* ]]; then
      return 0
    fi
  done <"$CDN_FW_FILE"
  return 1
}

step_check() {
  local cidrs ports
  cidrs="$(cdn__cidr_set)" || return 1
  ports="$(cdn__port_set)" || return 1
  [[ -f "$CDN_NFT" && "$(cat "$CDN_NFT")" == "$(cdn__ruleset "$cidrs" "$ports")" ]] &&
    nft list table inet vps_pilot_cdn >/dev/null 2>&1 </dev/null &&
    systemctl is-enabled --quiet "$CDN_UNIT_NAME" &&
    cdn__ufw_ok && ! cdn__ufw_stale
}

step_apply() {
  local cidrs ports nft_bin
  ports="$(cdn__port_set)" || vp_fail E_CDN_PORTS "端口列表不合法：${WITH_PORTS:-（空）}"
  cidrs="$(cdn__cidr_set)" || vp_fail E_CDN_CIDRS "Cloudflare 网段列表不合法：${WITH_CIDRS:-（空）}"
  pkg_install nftables
  nft_bin="$(command -v nft)"
  mkdir -p "$CDN_DIR"
  cdn__ruleset "$cidrs" "$ports" >"$CDN_NFT"
  nft -c -f "$CDN_NFT" </dev/null || vp_fail E_CDN_NFT "nftables 规则校验失败"
  cdn__unit "$nft_bin" >"$CDN_UNIT"
  systemctl daemon-reload
  systemctl enable "$CDN_UNIT_NAME" >/dev/null 2>&1 || vp_fail E_CDN_UNIT "无法启用服务 ${CDN_UNIT_NAME}"
  systemctl restart "$CDN_UNIT_NAME" || vp_fail E_CDN_UNIT "服务 ${CDN_UNIT_NAME} 启动失败，查看：journalctl -u ${CDN_UNIT_NAME} -n 50"
  cdn__ufw_open
  cdn__ufw_prune
}

step_verify() {
  local table
  table="$(nft list table inet vps_pilot_cdn 2>/dev/null </dev/null)" ||
    vp_fail E_CDN_NOT_LOADED "CDN 放行规则（nftables 表 inet vps_pilot_cdn）没有加载"
  if ! grep 'drop' <<<"$table" >/dev/null || ! grep 'saddr' <<<"$table" >/dev/null; then
    vp_fail E_CDN_NOT_LOADED "已加载的规则里没有只放行 Cloudflare 网段并丢弃其余来源的规则"
  fi
  if ! cdn__ufw_ok; then
    vp_fail E_FW_RULE_MISSING "ufw 已开启，但 CDN 回源端口没有放行 Cloudflare 网段"
  fi
  vp_fact cdn_allow_ports "$(cdn__port_set)"
  # 给 common/firewall 用：它之后才开启 ufw 时，会按这两个事实补上逐段放行规则
  vp_fact cdn_allow_cidrs "${WITH_CIDRS//[[:space:]]/}"
}
