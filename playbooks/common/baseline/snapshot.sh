# shellcheck shell=bash
# 记录系统原始状态到 /var/backups/vps-pilot/baseline/（只记录一次，之后不覆盖）。
# 这不是快照：只用于 reset 方案判断“哪些是本工具加的”。真正的回滚请用厂商快照或重装。

BASELINE_DIR=/var/backups/vps-pilot/baseline

# 现状模式（FACT_SYSTEM_STATE=existing）额外备份的路径：存在才备份，保持原有权限
BASELINE_EXTRA_PATHS=(
  /etc/ssh
  /etc/ufw
  /etc/nftables.conf
  /etc/x-ui/x-ui.db
  /etc/fail2ban/jail.local
  /etc/fail2ban/jail.d
)

# 把 inventory 步骤的事实（FACT_INV_*）写成 键=值，供 reset 判断哪些服务原来就有
baseline__write_inventory() {
  local out="$1" name
  : >"$out"
  # 不用 compgen | sort：没有 FACT_INV_* 时 compgen 返回 1，在 set -E 下会触发 ERR trap
  for name in ${!FACT_INV_@}; do
    printf '%s=%s\n' "$name" "${!name}" >>"$out"
  done
}

# 额外备份到 existing/，用 cp -a --parents 保持目录结构和权限
baseline__backup_extra() {
  local dest="$1" p
  mkdir -p "$dest"
  chmod 700 "$dest"
  for p in "${BASELINE_EXTRA_PATHS[@]}"; do
    if [[ -e "$p" ]]; then
      cp -a --parents "$p" "$dest" || vp_warn "备份 ${p} 失败（已忽略）"
    fi
  done
}

step_check() {
  [[ -f "${BASELINE_DIR}/complete" ]]
}

step_apply() {
  local tmp="${BASELINE_DIR}.partial"
  rm -rf "$tmp"
  mkdir -p "$tmp"
  chmod 700 "$tmp"

  dpkg-query -W -f='${Package}\n' >"${tmp}/packages.txt" 2>/dev/null || true
  tar -czf "${tmp}/etc.tar.gz" -C / etc 2>/dev/null || vp_warn "/etc 打包时有文件读取失败（已忽略）"
  systemctl list-unit-files --state=enabled --no-legend --no-pager >"${tmp}/services.txt" 2>/dev/null || true
  sysctl -a >"${tmp}/sysctl.txt" 2>/dev/null || true
  (timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || true) >"${tmp}/timezone.txt"
  swapon --show --noheadings >"${tmp}/swap.txt" 2>/dev/null || true
  if command -v ufw >/dev/null 2>&1; then
    ufw status verbose >"${tmp}/ufw.txt" 2>/dev/null || true
  else
    echo "ufw not installed" >"${tmp}/ufw.txt"
  fi
  crontab -l >"${tmp}/crontab.txt" 2>/dev/null || true
  uname -a >"${tmp}/uname.txt"
  baseline__write_inventory "${tmp}/inventory.env"
  if [[ "${FACT_SYSTEM_STATE:-}" == "existing" ]]; then
    baseline__backup_extra "${tmp}/existing"
  fi
  date -u +%Y-%m-%dT%H:%M:%SZ >"${tmp}/complete"

  rm -rf "$BASELINE_DIR"
  mv "$tmp" "$BASELINE_DIR"
}

step_verify() {
  [[ -f "${BASELINE_DIR}/complete" && -s "${BASELINE_DIR}/packages.txt" ]] ||
    vp_fail E_BASELINE "基线记录不完整：${BASELINE_DIR}"
  vp_fact baseline_at "$(cat "${BASELINE_DIR}/complete")"
  vp_fact baseline_dir "$BASELINE_DIR"
}
