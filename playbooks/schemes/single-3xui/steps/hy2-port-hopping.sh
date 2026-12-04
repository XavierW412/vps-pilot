# shellcheck shell=bash
# Hysteria2 端口跳跃（本机直连）：将 UDP 端口段 redirect 到 Hysteria2 实际监听的单个 UDP 端口。
# 规则放在独立表 inet vps_pilot_hy2_hop（prerouting 链 dstnat），由 systemd 服务开机加载；
# 规则文件采用“同目录 mktemp → nft -c 校验 → mv 原子替换 → systemctl restart”模式。
# ufw 已开启时通过适配层放行 UDP 端口段，并记录到 ${VP_STATE_DIR}/fw-inbound-udp-range 供 reset 撤销。
# 输入：WITH_INBOUND_PORT（或 IN_INBOUND_PORT）、WITH_HOP_RANGE（例如 "30000-30999"）、
#       WITH_ENABLED（默认 true）、WITH_ALLOW_DIRECT（默认 true）、WITH_IPV6（默认 false）。

HY2_HOP_DIR=/etc/vps-pilot
HY2_HOP_NFT="${HY2_HOP_DIR}/hy2-hop.nft"
HY2_HOP_UNIT_NAME=vps-pilot-hy2-hop
HY2_HOP_UNIT="/etc/systemd/system/${HY2_HOP_UNIT_NAME}.service"
HY2_HOP_TABLE=vps_pilot_hy2_hop
HY2_HOP_FW_FILE="${VP_STATE_DIR}/fw-inbound-udp-range"
HY2_HOP_PORT="${WITH_INBOUND_PORT:-${IN_INBOUND_PORT:-}}"

hy2_hop__is_true() {
  case "${1:-}" in
    true|1|yes|on) return 0 ;;
    *) return 1 ;;
  esac
}

hy2_hop__active_wanted() {
  hy2_hop__is_true "${WITH_ENABLED:-true}" &&
    hy2_hop__is_true "${WITH_ALLOW_DIRECT:-true}" &&
    [[ -n "${WITH_HOP_RANGE:-}" && "${WITH_HOP_RANGE}" != "-" ]]
}

hy2_hop__valid_range() {
  local r="${1:-}" start end
  [[ "$r" =~ ^([0-9]+)-([0-9]+)$ ]] || return 1
  start="${BASH_REMATCH[1]}"
  end="${BASH_REMATCH[2]}"
  ((10#$start >= 1 && 10#$start < 10#$end && 10#$end <= 65535))
}

hy2_hop__nft_content() {
  local port="$1" range="$2"
  printf '%s\n' \
    '# 由 vps-pilot 生成（single-3xui/hy2-port-hopping）' \
    "add table inet ${HY2_HOP_TABLE}" \
    "delete table inet ${HY2_HOP_TABLE}" \
    "table inet ${HY2_HOP_TABLE} {" \
    '  chain prerouting {' \
    '    type nat hook prerouting priority dstnat; policy accept;' \
    "    meta nfproto ipv4 udp dport ${range} redirect to :${port}"
  if hy2_hop__is_true "${WITH_IPV6:-false}"; then
    printf '%s\n' "    meta nfproto ipv6 udp dport ${range} redirect to :${port}"
  fi
  printf '%s\n' '  }' '}'
}

hy2_hop__unit_content() {
  local nft_bin="$1"
  printf '%s\n' \
    '# 由 vps-pilot 生成（single-3xui/hy2-port-hopping）' \
    '[Unit]' \
    'Description=vps-pilot Hysteria2 port hopping (nftables)' \
    'After=network-online.target' \
    'Wants=network-online.target' \
    '' \
    '[Service]' \
    'Type=oneshot' \
    'RemainAfterExit=yes' \
    "ExecStartPre=-${nft_bin} delete table inet ${HY2_HOP_TABLE}" \
    "ExecStart=${nft_bin} -f ${HY2_HOP_NFT}" \
    "ExecStop=-${nft_bin} delete table inet ${HY2_HOP_TABLE}" \
    '' \
    '[Install]' \
    'WantedBy=multi-user.target'
}

hy2_hop__table_loaded() {
  local out
  out="$(nft list table inet "$HY2_HOP_TABLE" 2>/dev/null </dev/null)" || return 1
  grep -E "udp dport ${WITH_HOP_RANGE}.*redirect to :${HY2_HOP_PORT}" <<<"$out" >/dev/null
}

hy2_hop__cleanup() {
  systemctl disable --now "$HY2_HOP_UNIT_NAME" >/dev/null 2>&1 || true
  if vp_have nft; then
    nft delete table inet "$HY2_HOP_TABLE" >/dev/null 2>&1 || true
  fi
  rm -f "$HY2_HOP_NFT" "$HY2_HOP_UNIT"
  systemctl daemon-reload >/dev/null 2>&1 || true
  if fw_is_active && [[ -f "$HY2_HOP_FW_FILE" ]]; then
    local r
    while IFS= read -r r || [[ -n "$r" ]]; do
      [[ -n "$r" ]] || continue
      fw_delete_allow_udp_range "$r"
    done <"$HY2_HOP_FW_FILE"
    rm -f "$HY2_HOP_FW_FILE"
  fi
}

hy2_hop__fw_open() {
  local range="$1"
  if fw_is_active; then
    if ! fw_allows_udp_range_anywhere "$range"; then
      mkdir -p "$VP_STATE_DIR"
      if ! { [[ -f "$HY2_HOP_FW_FILE" ]] && grep -Fx -- "$range" "$HY2_HOP_FW_FILE" >/dev/null; }; then
        printf '%s\n' "$range" >>"$HY2_HOP_FW_FILE"
      fi
      fw_allow_udp_range "$range"
    fi
  fi
}

step_check() {
  if ! hy2_hop__active_wanted; then
    ! nft list table inet "$HY2_HOP_TABLE" >/dev/null 2>&1 &&
      ! systemctl is-enabled --quiet "$HY2_HOP_UNIT_NAME" 2>/dev/null &&
      [[ ! -f "$HY2_HOP_NFT" ]]
    return
  fi
  [[ "$HY2_HOP_PORT" =~ ^[0-9]+$ ]] &&
    hy2_hop__valid_range "$WITH_HOP_RANGE" &&
    vp_have nft &&
    [[ -f "$HY2_HOP_NFT" && "$(cat "$HY2_HOP_NFT")" == "$(hy2_hop__nft_content "$HY2_HOP_PORT" "$WITH_HOP_RANGE")" ]] &&
    [[ -f "$HY2_HOP_UNIT" ]] &&
    systemctl is-enabled --quiet "$HY2_HOP_UNIT_NAME" &&
    hy2_hop__table_loaded &&
    { ! fw_is_active || fw_allows_udp_range_anywhere "$WITH_HOP_RANGE"; }
}

step_apply() {
  if ! hy2_hop__active_wanted; then
    hy2_hop__cleanup
    vp_not_applicable "未启用本机 Hysteria2 端口跳跃，跳过"
  fi
  [[ "$HY2_HOP_PORT" =~ ^[0-9]+$ ]] || vp_fail E_HY2_HOP_PORT "缺少 Hysteria2 端口（with.inboundPort）"
  hy2_hop__valid_range "$WITH_HOP_RANGE" || vp_fail E_HY2_HOP_RANGE "端口跳跃区间不合法：${WITH_HOP_RANGE:-（空）}"

  pkg_install nftables
  local nft_bin tmp_nft nft_err=""
  nft_bin="$(command -v nft)"
  mkdir -p "$HY2_HOP_DIR" "$(dirname "$HY2_HOP_UNIT")"
  tmp_nft="$(mktemp "${HY2_HOP_DIR}/.hy2-hop.nft.XXXXXX")"
  hy2_hop__nft_content "$HY2_HOP_PORT" "$WITH_HOP_RANGE" >"$tmp_nft"
  if ! nft_err="$(nft -c -f "$tmp_nft" 2>&1 </dev/null)"; then
    rm -f "$tmp_nft"
    vp_fail E_HY2_HOP_NFT "nftables 端口跳跃规则校验失败（旧规则未改动）：${nft_err//$'\n'/ }"
  fi
  chmod 644 "$tmp_nft"
  mv -f "$tmp_nft" "$HY2_HOP_NFT"
  hy2_hop__unit_content "$nft_bin" >"$HY2_HOP_UNIT"
  systemctl daemon-reload
  systemctl enable "$HY2_HOP_UNIT_NAME" >/dev/null 2>&1 || vp_fail E_HY2_HOP_UNIT "无法启用服务 ${HY2_HOP_UNIT_NAME}"
  systemctl restart "$HY2_HOP_UNIT_NAME" || vp_fail E_HY2_HOP_UNIT "服务 ${HY2_HOP_UNIT_NAME} 启动失败"
  hy2_hop__fw_open "$WITH_HOP_RANGE"
}

step_verify() {
  if ! hy2_hop__active_wanted; then
    vp_not_applicable "未启用本机 Hysteria2 端口跳跃，跳过"
  fi
  if ! hy2_hop__table_loaded; then
    vp_fail E_HY2_HOP_NFT "nftables 表 inet ${HY2_HOP_TABLE} 没有加载或缺少端口跳跃规则"
  fi
  if ! systemctl is-enabled --quiet "$HY2_HOP_UNIT_NAME"; then
    vp_fail E_HY2_HOP_UNIT "服务 ${HY2_HOP_UNIT_NAME} 没有设为开机启动"
  fi
  if fw_is_active && ! fw_allows_udp_range_anywhere "$WITH_HOP_RANGE"; then
    vp_fail E_FW_RULE_MISSING "ufw 已开启，但 UDP 端口跳跃段 ${WITH_HOP_RANGE} 没有放行"
  fi
  vp_fact hy2_hop_range "$WITH_HOP_RANGE"
}
