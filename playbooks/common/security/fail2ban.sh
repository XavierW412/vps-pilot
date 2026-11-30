# shellcheck shell=bash
# 安装 fail2ban，启用 sshd jail。使用 systemd 日志后端（新系统不一定有 /var/log/auth.log）。
# 输入：FACT_SSH_PORT

F2B_JAIL=/etc/fail2ban/jail.d/90-vps-pilot-sshd.local

f2b__want() {
  printf '%s\n' \
    '# 由 vps-pilot 生成（common/security/fail2ban）' \
    '[sshd]' \
    'enabled  = true' \
    "port     = ${FACT_SSH_PORT:-22}" \
    'backend  = systemd' \
    'bantime  = 1h' \
    'findtime = 10m' \
    'maxretry = 5'
}

f2b__jail_running() {
  fail2ban-client status sshd >/dev/null 2>&1
}

step_check() {
  pkg_installed fail2ban && [[ -f "$F2B_JAIL" ]] &&
    [[ "$(cat "$F2B_JAIL")" == "$(f2b__want)" ]] && f2b__jail_running
}

step_apply() {
  # python3-systemd 让 fail2ban 能读 systemd 日志
  pkg_install fail2ban python3-systemd
  mkdir -p /etc/fail2ban/jail.d
  f2b__want >"$F2B_JAIL"
  if ! fail2ban-client -t >/dev/null 2>&1; then
    vp_fail E_F2B_CONFIG "fail2ban 配置校验失败：$(fail2ban-client -t 2>&1 | tail -n 5)"
  fi
  systemctl enable fail2ban >/dev/null 2>&1
  systemctl restart fail2ban
}

step_verify() {
  if ! vp_wait_until 20 2 f2b__jail_running; then
    vp_fail E_F2B_NOT_RUNNING "fail2ban 的 sshd jail 没有运行：$(systemctl is-active fail2ban 2>&1)"
  fi
  vp_fact fail2ban_sshd 1
}
