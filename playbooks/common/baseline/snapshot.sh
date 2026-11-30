# shellcheck shell=bash
# 记录系统原始状态到 /var/backups/vps-pilot/baseline/（只记录一次，之后不覆盖）。
# 这不是快照：只用于 reset 方案判断“哪些是本工具加的”。真正的回滚请用厂商快照或重装。

BASELINE_DIR=/var/backups/vps-pilot/baseline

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
