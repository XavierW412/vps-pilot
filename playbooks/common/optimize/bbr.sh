# shellcheck shell=bash
# 开启 BBR + fq，并设置一组按物理内存分档的缓冲区 / 队列参数（只调大上限与并发能力，不改变默认值语义）。
# 不套用网上的“一键优化”大参数集：这里的数字是按内存档位给的保守值，按带宽 × RTT 计算的版本以后再做。
# 与出口指纹的配合：common/exit-fingerprint 的 95-vps-pilot-exit.conf 排在 90- 之后，
# 出口机的 rmem_max / tcp_rmem 会被它覆盖（保证 rcv_wscale=8）；tcp_timestamps=0 时 tcp_tw_reuse 不生效，属已知取舍。

VP_SYSCTL_FILE="${VP_SYSCTL_FILE:-/etc/sysctl.d/90-vps-pilot-net.conf}"
# 内存信息（测试时可指向临时文件）
BBR_MEMINFO="${BBR_MEMINFO:-/proc/meminfo}"
# 探测内核有没有对应的键（测试时可指向临时文件）
BBR_CONNTRACK_KEY="${BBR_CONNTRACK_KEY:-/proc/sys/net/netfilter/nf_conntrack_max}"
BBR_MPTCP_KEY="${BBR_MPTCP_KEY:-/proc/sys/net/mptcp/enabled}"

bbr__active() {
  [[ "$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null)" == "bbr" ]] &&
    [[ "$(sysctl -n net.core.default_qdisc 2>/dev/null)" == "fq" ]]
}

# 按物理内存分档：<=700MB 防 OOM、1GB 档均衡、2GB+ 高吞吐（字节）
bbr__tier() {
  local mem
  mem="$(awk '/^MemTotal:/ {printf "%d", $2/1024}' "$BBR_MEMINFO" 2>/dev/null || echo 1000)"
  if ((mem <= 700)); then
    echo "16777216 8388608 262144 65536"
  elif ((mem < 1500)); then
    echo "33554432 16777216 524288 65536"
  else
    echo "67108864 33554432 1048576 131072"
  fi
}

# 生成的 sysctl 配置（同样的机器上必须稳定，step_check 要靠它判断幂等）
bbr__content() {
  local rmem_max tcp_max def_buf conn_max
  read -r rmem_max tcp_max def_buf conn_max <<<"$1"
  cat <<EOF
# 由 vps-pilot 生成（common/optimize/bbr）
# 拥塞控制与队列
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.core.somaxconn = 32768
net.core.netdev_max_backlog = 16384
net.ipv4.tcp_max_syn_backlog = 16384
# 出站端口与连接回收（出口机 tcp_timestamps=0 时 tcp_tw_reuse 不生效，见 95-vps-pilot-exit.conf）
net.ipv4.ip_local_port_range = 10000 65535
net.ipv4.tcp_fin_timeout = 15
net.ipv4.tcp_max_tw_buckets = 262144
net.ipv4.tcp_keepalive_time = 300
net.ipv4.tcp_keepalive_intvl = 30
net.ipv4.tcp_keepalive_probes = 3
# 跨洋链路：关闭空闲慢启动、开启 MTU 探测、不缓存劣化后的拥塞指标
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_mtu_probing = 1
net.ipv4.tcp_no_metrics_save = 1
net.ipv4.tcp_fastopen = 3
# 缓冲区（按物理内存分档；出口机由 95-vps-pilot-exit.conf 覆盖为固定值）
net.core.rmem_max = $rmem_max
net.core.wmem_max = $rmem_max
net.core.rmem_default = $def_buf
net.core.wmem_default = $def_buf
net.ipv4.tcp_rmem = 4096 131072 $tcp_max
net.ipv4.tcp_wmem = 4096 65536 $tcp_max
net.ipv4.udp_rmem_min = 16384
net.ipv4.udp_wmem_min = 16384
EOF
  # 连接跟踪：有的内核 / 容器没有这两个键，探测到才写（避免 sysctl --system 报错）
  if [[ -e "$BBR_CONNTRACK_KEY" ]]; then
    cat <<EOF
net.netfilter.nf_conntrack_max = $conn_max
net.netfilter.nf_conntrack_udp_timeout = 30
net.netfilter.nf_conntrack_udp_timeout_stream = 60
EOF
  fi
  # 安全：关闭 Linux MPTCP（Xray 26.x 相关的攻击面；老内核没有这个键时跳过）
  if [[ -e "$BBR_MPTCP_KEY" ]]; then
    echo 'net.mptcp.enabled = 0'
  fi
}

step_check() {
  bbr__active || return 1
  [[ -f "$VP_SYSCTL_FILE" ]] || return 1
  [[ "$(cat "$VP_SYSCTL_FILE")" == "$(bbr__content "$(bbr__tier)")" ]]
}

step_apply() {
  if [[ "${FACT_VIRT_CONTAINER:-0}" == "1" ]]; then
    vp_not_applicable "容器虚拟化（${FACT_VIRT:-unknown}）无法修改内核参数，跳过 BBR"
  fi
  modprobe tcp_bbr 2>/dev/null || true
  if ! grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null; then
    vp_not_applicable "内核不支持 BBR（$(uname -r)），跳过"
  fi
  bbr__content "$(bbr__tier)" >"${VP_SYSCTL_FILE}.tmp.$$"
  chmod 644 "${VP_SYSCTL_FILE}.tmp.$$"
  mv -f "${VP_SYSCTL_FILE}.tmp.$$" "$VP_SYSCTL_FILE"
  sysctl --system >/dev/null
}

step_verify() {
  bbr__active || vp_fail E_BBR_NOT_ACTIVE "BBR 未生效：当前 $(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null)"
  # 抽查几项；有的内核没有这些键就只告警，不当成失败
  local pair key want
  for pair in "net.core.somaxconn=32768" "net.ipv4.tcp_slow_start_after_idle=0" \
    "net.ipv4.tcp_mtu_probing=1" "net.ipv4.tcp_no_metrics_save=1"; do
    key="${pair%%=*}"
    want="${pair#*=}"
    [[ "$(sysctl -n "$key" 2>/dev/null)" == "$want" ]] ||
      vp_warn "$key 没有生效（当前 $(sysctl -n "$key" 2>/dev/null || echo 缺失)，期望 $want）"
  done
  vp_fact tcp_congestion_control bbr
  vp_fact tcp_rmem_max "$(sysctl -n net.core.rmem_max 2>/dev/null)"
}
