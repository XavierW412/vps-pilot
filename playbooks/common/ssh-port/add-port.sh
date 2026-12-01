# shellcheck shell=bash
# 让 sshd 同时监听 22 和新端口（不关 22，已有连接不受影响）。
# 输入：WITH_NEW_PORT。生效方式因 sshd 的监听模式而异，由适配层 os_ssh_* 处理。
#
# 幂等：已经配置了新端口且配置里的端口都在监听 → 跳过。
# （drop-old-port 之后重跑也成立：此时配置里只有新端口。）

NEW_PORT="${WITH_NEW_PORT:-}"
F2B_PORT_JAIL=/etc/fail2ban/jail.d/vps-pilot-sshd-port.local

port__valid() {
  if [[ "$1" =~ ^[0-9]+$ ]] && ((10#$1 >= 1 && 10#$1 <= 65535)); then
    return 0
  fi
  return 1
}

# 新端口是否被 sshd（或 socket 模式下的 systemd）以外的进程占用。
port__taken_by_other() {
  local out other
  out="$(ss -Hltnp "sport = :${NEW_PORT}" 2>/dev/null || true)"
  other="$(grep -Ev '"(sshd|systemd)"' <<<"$out" || true)"
  [[ -n "$other" ]]
}

f2b__installed() {
  pkg_installed fail2ban
}

f2b__jail_ok() {
  if [[ -f "$F2B_PORT_JAIL" ]] && grep -E "^port = (ssh,)?${NEW_PORT}$" "$F2B_PORT_JAIL" >/dev/null; then
    return 0
  fi
  return 1
}

# 本工具配置的端口里是否包含新端口（输出到全局数组 PORTS）。
port__load_configured() {
  local configured
  configured="$(os_ssh_configured_ports)"
  mapfile -t PORTS <<<"$configured"
  if ! grep -Fx -- "$NEW_PORT" <<<"$configured" >/dev/null; then
    return 1
  fi
  return 0
}

step_check() {
  local p
  port__load_configured || return 1
  for p in "${PORTS[@]}"; do
    vp_port_listening "$p" || return 1
  done
  if fw_is_active && ! fw_allows_tcp "$NEW_PORT"; then
    return 1
  fi
  if f2b__installed && ! f2b__jail_ok; then
    return 1
  fi
  return 0
}

step_apply() {
  port__valid "$NEW_PORT" || vp_fail E_SSH_PORT_INVALID "新端口不合法：${NEW_PORT:-（空）}，应为 1-65535"
  if [[ "$((10#$NEW_PORT))" == 22 ]]; then
    vp_fail E_SSH_PORT_INVALID "新端口不能是 22（本模块用于把 SSH 从 22 换到别的端口）"
  fi
  if os_ssh_listen_address_custom; then
    vp_fail E_SSH_LISTEN_ADDRESS "sshd 配置了自定义 ListenAddress，本工具不支持自动改端口，请手动处理"
  fi
  if vp_port_listening "$NEW_PORT" && port__taken_by_other; then
    vp_fail E_PORT_IN_USE "新端口 ${NEW_PORT} 已被其他进程占用"
  fi

  # 先放行防火墙，再让 sshd 监听
  if fw_is_active; then
    fw_allow_tcp "$NEW_PORT"
  fi

  if ! os_ssh_apply_ports 22 "$NEW_PORT"; then
    vp_fail E_SSHD_CONFIG "应用 sshd 端口配置失败，已恢复原配置（详见上方输出）"
  fi
  if ! vp_wait_until 20 1 vp_port_listening "$NEW_PORT"; then
    vp_fail E_SSH_PORT_NOT_LISTENING "sshd 没有在新端口 ${NEW_PORT} 上监听"
  fi

  if f2b__installed; then
    mkdir -p /etc/fail2ban/jail.d
    printf '%s\n' \
      '# 由 vps-pilot 生成（common/ssh-port）：让 fail2ban 同时保护新旧 SSH 端口' \
      '[sshd]' \
      "port = ssh,${NEW_PORT}" >"$F2B_PORT_JAIL"
    chmod 644 "$F2B_PORT_JAIL"
    if systemctl is-active --quiet fail2ban; then
      fail2ban-client reload >/dev/null 2>&1 || vp_warn "fail2ban 重载失败，端口规则可能还没有生效"
    fi
  fi
}

step_verify() {
  local p
  port__load_configured || vp_fail E_SSH_PORT_NOT_LISTENING "sshd 端口配置里没有新端口 ${NEW_PORT}"
  for p in "${PORTS[@]}"; do
    if ! vp_wait_until 20 1 vp_port_listening "$p"; then
      vp_fail E_SSH_PORT_NOT_LISTENING "sshd 没有在端口 ${p} 上监听：$(ss -Hltn | awk '{print $4}' | tr '\n' ' ')"
    fi
  done
  if fw_is_active && ! fw_allows_tcp "$NEW_PORT"; then
    vp_fail E_FW_RULE_MISSING "防火墙没有放行新端口 ${NEW_PORT}/tcp"
  fi
  vp_fact ssh_listen_mode "$(os_ssh_listen_mode)"
  vp_fact ssh_new_port "$NEW_PORT"
}
