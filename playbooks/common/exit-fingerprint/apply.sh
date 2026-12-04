# shellcheck shell=bash
# 出口机指纹：本机发出的包 TTL / hop limit 设为 128，关闭 TCP 时间戳，并将接收窗口缩放因子调为 8。
#   - /etc/sysctl.d/95-vps-pilot-exit.conf（排序晚于 90-vps-pilot-net.conf，覆盖 BBR 预设）：
#       net.ipv4.tcp_timestamps = 0（同时作用于 IPv6 TCP）
#       net.ipv4.tcp_window_scaling = 1
#       net.core.rmem_max = 16776960
#       net.ipv4.tcp_rmem = 4096 131072 16776960（65535 * 2^8，使 rcv_wscale 稳定为 8）
#   - 清理旧版 /etc/sysctl.d/90-vps-pilot-exit.conf
#   - nftables 独立表 inet vps_pilot_exit（output 链 mangle 优先级），由 systemd 服务开机加载；
#     不改 /etc/nftables.conf，只作用于本机发出的包，转发包不受影响。
#     只改写 TCP / UDP 里 TTL / hop limit 等于系统默认值（64）的包：NDP / MLD 等 ICMPv6 的 hop limit 必须是 255，
#     不能改写，否则 IPv6 邻居发现失败会失联。
# 只用于出口机；中转机不要用（中转机转发的包 TTL 由内核递减，不应改写）。
# 参数：WITH_EXIT_HOST（默认 true）；为 false 时不适用（供中转机传入）。

EFP_SYSCTL_FILE=/etc/sysctl.d/95-vps-pilot-exit.conf
EFP_LEGACY_SYSCTL_FILE=/etc/sysctl.d/90-vps-pilot-exit.conf
EFP_NFT_FILE=/etc/vps-pilot/exit-fingerprint.nft
EFP_UNIT_NAME=vps-pilot-exit-fingerprint
EFP_UNIT_FILE="/etc/systemd/system/${EFP_UNIT_NAME}.service"
EFP_TABLE=vps_pilot_exit
EFP_WSCALE_MAX=16776960
EFP_TCP_RMEM="4096 131072 ${EFP_WSCALE_MAX}"

efp__sysctl_content() {
  printf '%s\n' \
    '# 由 vps-pilot 生成（common/exit-fingerprint）' \
    'net.ipv4.tcp_timestamps = 0' \
    'net.ipv4.tcp_window_scaling = 1' \
    "net.core.rmem_max = ${EFP_WSCALE_MAX}" \
    "net.ipv4.tcp_rmem = ${EFP_TCP_RMEM}"
}

# 先 add 再 delete 再定义：文件可重复加载（原子替换，不会因为表已存在而报错）
efp__nft_content() {
  printf '%s\n' \
    '# 由 vps-pilot 生成（common/exit-fingerprint）' \
    'add table inet vps_pilot_exit' \
    'delete table inet vps_pilot_exit' \
    'table inet vps_pilot_exit {' \
    '  chain output {' \
    '    type filter hook output priority mangle; policy accept;' \
    '    meta l4proto { tcp, udp } ip ttl 64 ip ttl set 128' \
    '    meta l4proto { tcp, udp } ip6 hoplimit 64 ip6 hoplimit set 128' \
    '  }' \
    '}'
}

efp__unit_content() {
  local nft_bin="$1"
  printf '%s\n' \
    '# 由 vps-pilot 生成（common/exit-fingerprint）' \
    '[Unit]' \
    'Description=vps-pilot exit fingerprint (TTL 128)' \
    'After=network-pre.target' \
    'Before=network.target' \
    '' \
    '[Service]' \
    'Type=oneshot' \
    'RemainAfterExit=yes' \
    "ExecStart=${nft_bin} -f ${EFP_NFT_FILE}" \
    "ExecStop=-${nft_bin} delete table inet ${EFP_TABLE}" \
    '' \
    '[Install]' \
    'WantedBy=multi-user.target'
}

efp__file_is() {
  local file="$1" want="$2"
  [[ -f "$file" ]] && [[ "$(cat "$file")" == "$want" ]]
}

efp__table_loaded() {
  local out
  out="$(nft list table inet "$EFP_TABLE" 2>/dev/null </dev/null)" || return 1
  # 只改写默认值 64 的 TCP / UDP 包（无条件改写 hop limit 会破坏 NDP）
  grep 'ip ttl 64' <<<"$out" >/dev/null && grep 'ip ttl set 128' <<<"$out" >/dev/null &&
    grep 'ip6 hoplimit 64' <<<"$out" >/dev/null && grep 'ip6 hoplimit set 128' <<<"$out" >/dev/null
}

# 不是出口机（exitHost=false，例如中转机）时不适用
efp__guard() {
  if [[ "${WITH_EXIT_HOST:-true}" == "false" ]]; then
    vp_not_applicable "这台主机不是出口机（exitHost=false），出口指纹只用于出口机，跳过"
  fi
}

efp__tcp_rmem_live() {
  sysctl -n net.ipv4.tcp_rmem 2>/dev/null </dev/null | awk '{print $1, $2, $3}'
}

efp__sysctl_live() {
  [[ "$(sysctl -n net.ipv4.tcp_timestamps 2>/dev/null </dev/null)" == "0" ]] &&
    [[ "$(sysctl -n net.ipv4.tcp_window_scaling 2>/dev/null </dev/null)" == "1" ]] &&
    [[ "$(sysctl -n net.core.rmem_max 2>/dev/null </dev/null)" == "${EFP_WSCALE_MAX}" ]] &&
    [[ "$(efp__tcp_rmem_live)" == "${EFP_TCP_RMEM}" ]]
}

step_check() {
  efp__guard
  vp_have nft &&
    [[ ! -e "$EFP_LEGACY_SYSCTL_FILE" ]] &&
    efp__file_is "$EFP_SYSCTL_FILE" "$(efp__sysctl_content)" &&
    efp__file_is "$EFP_NFT_FILE" "$(efp__nft_content)" &&
    [[ -f "$EFP_UNIT_FILE" ]] &&
    systemctl is-enabled --quiet "$EFP_UNIT_NAME" &&
    efp__table_loaded && efp__sysctl_live
}

step_apply() {
  efp__guard
  if [[ "${FACT_VIRT_CONTAINER:-0}" == "1" ]]; then
    vp_not_applicable "容器虚拟化（${FACT_VIRT:-unknown}）通常无法修改内核参数和 nftables，跳过出口指纹"
  fi
  pkg_install nftables
  local nft_bin
  nft_bin="$(command -v nft)"
  mkdir -p "$(dirname "$EFP_NFT_FILE")" "$(dirname "$EFP_SYSCTL_FILE")"
  efp__nft_content >"$EFP_NFT_FILE"
  # 先让内核校验规则（-c 只检查不加载）
  nft -c -f "$EFP_NFT_FILE" </dev/null || vp_fail E_EXIT_FP_NFT "nftables 规则校验失败：${EFP_NFT_FILE}"
  efp__unit_content "$nft_bin" >"$EFP_UNIT_FILE"
  efp__sysctl_content >"$EFP_SYSCTL_FILE"
  rm -f "$EFP_LEGACY_SYSCTL_FILE"
  systemctl daemon-reload
  systemctl enable "$EFP_UNIT_NAME" >/dev/null 2>&1 || vp_fail E_EXIT_FP_UNIT "无法启用服务 ${EFP_UNIT_NAME}"
  # restart：服务已存在时重新加载规则
  systemctl restart "$EFP_UNIT_NAME" || vp_fail E_EXIT_FP_UNIT "服务 ${EFP_UNIT_NAME} 启动失败，查看：journalctl -u ${EFP_UNIT_NAME} -n 50"
  sysctl -w net.ipv4.tcp_timestamps=0 >/dev/null || vp_fail E_EXIT_FP_SYSCTL "无法设置 net.ipv4.tcp_timestamps"
  sysctl -w net.ipv4.tcp_window_scaling=1 >/dev/null || vp_fail E_EXIT_FP_SYSCTL "无法设置 net.ipv4.tcp_window_scaling"
  sysctl -w "net.core.rmem_max=${EFP_WSCALE_MAX}" >/dev/null || vp_fail E_EXIT_FP_SYSCTL "无法设置 net.core.rmem_max"
  sysctl -w "net.ipv4.tcp_rmem=${EFP_TCP_RMEM}" >/dev/null || vp_fail E_EXIT_FP_SYSCTL "无法设置 net.ipv4.tcp_rmem"
}

step_verify() {
  efp__guard
  if ! efp__table_loaded; then
    vp_fail E_EXIT_FP_NFT "nftables 表 inet ${EFP_TABLE} 没有加载（或缺少 TTL / hop limit 规则）"
  fi
  if [[ "$(sysctl -n net.ipv4.tcp_timestamps 2>/dev/null </dev/null)" != "0" ]]; then
    vp_fail E_EXIT_FP_SYSCTL "net.ipv4.tcp_timestamps 没有生效：当前 $(sysctl -n net.ipv4.tcp_timestamps 2>/dev/null </dev/null)"
  fi
  if [[ "$(sysctl -n net.ipv4.tcp_window_scaling 2>/dev/null </dev/null)" != "1" ]]; then
    vp_fail E_EXIT_FP_SYSCTL "net.ipv4.tcp_window_scaling 没有生效：当前 $(sysctl -n net.ipv4.tcp_window_scaling 2>/dev/null </dev/null)"
  fi
  if [[ "$(sysctl -n net.core.rmem_max 2>/dev/null </dev/null)" != "${EFP_WSCALE_MAX}" ]]; then
    vp_fail E_EXIT_FP_SYSCTL "net.core.rmem_max 没有生效：当前 $(sysctl -n net.core.rmem_max 2>/dev/null </dev/null)"
  fi
  local rmem_now
  rmem_now="$(efp__tcp_rmem_live)"
  if [[ "$rmem_now" != "${EFP_TCP_RMEM}" ]]; then
    vp_fail E_EXIT_FP_SYSCTL "net.ipv4.tcp_rmem 没有生效：当前 ${rmem_now}"
  fi
  if ! systemctl is-enabled --quiet "$EFP_UNIT_NAME"; then
    vp_fail E_EXIT_FP_UNIT "服务 ${EFP_UNIT_NAME} 没有设为开机启动"
  fi
  vp_fact exit_fingerprint_ttl 128
  vp_fact tcp_timestamps 0
  vp_fact exit_fingerprint_wscale 8
}
