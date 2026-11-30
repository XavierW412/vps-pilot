# shellcheck shell=bash
# 开启 BBR + fq，并设置较保守的 TCP 缓冲区参数（只调大上限，不改默认值）。
# 不套用网上的“一键优化”大参数集：参数应根据带宽和延迟计算，以后由专门的步骤做。

VP_SYSCTL_FILE=/etc/sysctl.d/90-vps-pilot-net.conf

bbr__active() {
  [[ "$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null)" == "bbr" ]] &&
    [[ "$(sysctl -n net.core.default_qdisc 2>/dev/null)" == "fq" ]]
}

step_check() {
  bbr__active && [[ -f "$VP_SYSCTL_FILE" ]]
}

step_apply() {
  if [[ "${FACT_VIRT_CONTAINER:-0}" == "1" ]]; then
    vp_not_applicable "容器虚拟化（${FACT_VIRT:-unknown}）无法修改内核参数，跳过 BBR"
  fi
  modprobe tcp_bbr 2>/dev/null || true
  if ! grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null; then
    vp_not_applicable "内核不支持 BBR（$(uname -r)），跳过"
  fi
  cat >"$VP_SYSCTL_FILE" <<'EOF'
# 由 vps-pilot 生成（common/optimize/bbr）
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.ipv4.tcp_rmem = 4096 131072 16777216
net.ipv4.tcp_wmem = 4096 65536 16777216
net.ipv4.tcp_mtu_probing = 1
net.ipv4.tcp_fastopen = 3
EOF
  sysctl --system >/dev/null
}

step_verify() {
  bbr__active || vp_fail E_BBR_NOT_ACTIVE "BBR 未生效：当前 $(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null)"
  vp_fact tcp_congestion_control bbr
}
