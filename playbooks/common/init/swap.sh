# shellcheck shell=bash
# 按内存和磁盘大小添加 swap，并设置 vm.swappiness=10。规则见 docs/guides/vps-baseline.md。
# 已有 swap 时不再新建（只设置 swappiness）。

VP_SWAPFILE=/swapfile-vps-pilot
VP_SWAP_SYSCTL=/etc/sysctl.d/90-vps-pilot-swap.conf

swap__total_mb() {
  awk '/^SwapTotal:/ {printf "%d", $2/1024}' /proc/meminfo
}

# 计算建议的 swap 大小（MB），0 表示不需要
swap__wanted_mb() {
  local mem disk want
  mem="$(awk '/^MemTotal:/ {printf "%d", $2/1024}' /proc/meminfo)"
  disk="$(df -Pm / | awk 'NR == 2 {print $4}')"
  if ((mem <= 600)); then
    want=1024
  elif ((mem <= 1200)); then
    if ((disk >= 10240)); then want=2048; else want=1024; fi
  elif ((mem <= 4608)); then
    want=2048
  elif ((mem <= 8704)); then
    want=1024
  else
    want=0
  fi
  # 不超过剩余空间的 25%
  if ((want > disk / 4)); then
    want=$((disk / 4 / 256 * 256))
  fi
  printf '%s' "$want"
}

swap__swappiness_ok() {
  [[ "$(sysctl -n vm.swappiness 2>/dev/null)" == "10" && -f "$VP_SWAP_SYSCTL" ]]
}

step_check() {
  local want
  want="$(swap__wanted_mb)"
  swap__swappiness_ok || return 1
  ((want == 0)) || (($(swap__total_mb) > 0))
}

step_apply() {
  local want
  want="$(swap__wanted_mb)"

  if ((want > 0)) && (($(swap__total_mb) == 0)); then
    if [[ "${FACT_VIRT_CONTAINER:-0}" == "1" ]]; then
      vp_not_applicable "容器虚拟化无法创建 swap，跳过"
    fi
    if ((want < 256)); then
      vp_not_applicable "硬盘剩余空间不足，跳过 swap"
    fi
    vp_log "创建 ${want}MB swap"
    rm -f "$VP_SWAPFILE"
    fallocate -l "${want}M" "$VP_SWAPFILE" 2>/dev/null ||
      dd if=/dev/zero of="$VP_SWAPFILE" bs=1M count="$want" status=none
    chmod 600 "$VP_SWAPFILE"
    mkswap "$VP_SWAPFILE" >/dev/null
    if ! swapon "$VP_SWAPFILE" 2>/dev/null; then
      rm -f "$VP_SWAPFILE"
      vp_not_applicable "swapon 失败（虚拟化可能不支持），跳过"
    fi
    if ! grep -q "^${VP_SWAPFILE} " /etc/fstab; then
      printf '%s none swap sw 0 0\n' "$VP_SWAPFILE" >>/etc/fstab
    fi
  fi

  printf '# 由 vps-pilot 生成（common/init/swap）\nvm.swappiness = 10\n' >"$VP_SWAP_SYSCTL"
  sysctl -q -p "$VP_SWAP_SYSCTL" >/dev/null 2>&1 || vp_warn "设置 vm.swappiness 失败（容器虚拟化可能不允许）"
}

step_verify() {
  vp_fact swap_mb "$(swap__total_mb)"
  vp_fact swap_wanted_mb "$(swap__wanted_mb)"
  vp_fact swappiness "$(sysctl -n vm.swappiness 2>/dev/null || echo unknown)"
}
