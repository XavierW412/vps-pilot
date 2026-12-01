# shellcheck shell=bash
# 关闭 22 端口，只保留新端口。输入：WITH_NEW_PORT、WITH_ROLLBACK_SEC。
#
# 防失联：先安排自动回滚（恢复 22 + 新端口同时监听，并恢复 ufw 对 22 的放行和 fail2ban 的端口），
# 再改配置；编排器用新连接（新端口）确认后，由 confirm 步骤取消回滚。
# 回滚脚本是一份独立的 sh 文件（systemd-run 里不能调用本文件的函数）。

NEW_PORT="${WITH_NEW_PORT:-}"
F2B_PORT_JAIL=/etc/fail2ban/jail.d/vps-pilot-sshd-port.local
ROLLBACK_SCRIPT="${VP_STATE_DIR}/ssh-port-rollback.sh"

drop__old_closed() {
  ! vp_port_listening 22
}

# 回滚脚本：先恢复 ufw / fail2ban（失败不影响后面），最后恢复 sshd 双端口监听。
drop__write_rollback_script() {
  {
    printf '#!/bin/sh\n'
    if fw_is_active; then
      printf '%s || true\n' "$(fw_allow_cmd 22)"
    fi
    if [[ -f "$F2B_PORT_JAIL" ]]; then
      printf "{ echo '[sshd]'; echo 'port = ssh,%s'; } > %s\n" "$NEW_PORT" "$F2B_PORT_JAIL"
      printf 'fail2ban-client reload >/dev/null 2>&1 || true\n'
    fi
    os_ssh_ports_script "$(os_ssh_listen_mode)" 22 "$NEW_PORT"
  } >"$ROLLBACK_SCRIPT"
  chmod 700 "$ROLLBACK_SCRIPT"
}

step_check() {
  if vp_rollback_pending sshport; then
    return 1
  fi
  if vp_port_listening "$NEW_PORT" && drop__old_closed; then
    return 0
  fi
  return 1
}

step_apply() {
  if ! vp_port_listening "$NEW_PORT"; then
    vp_fail E_SSH_PORT_NOT_READY "新端口 ${NEW_PORT} 还没有监听，不能关闭 22（请先成功执行 add-port）"
  fi

  drop__write_rollback_script
  vp_schedule_rollback sshport "${WITH_ROLLBACK_SEC:-300}" /bin/sh "$ROLLBACK_SCRIPT"

  if ! os_ssh_apply_ports "$NEW_PORT"; then
    vp_cancel_rollback sshport
    vp_fail E_SSHD_CONFIG "关闭 22 端口时 sshd 配置失败，已恢复原配置（详见上方输出）"
  fi

  if fw_is_active; then
    fw_delete_allow_tcp 22
    if fw_allows_tcp 22; then
      vp_warn "防火墙里仍有 22/tcp 的放行规则，请手动检查（例如 OpenSSH 应用规则）"
    fi
  fi

  if [[ -f "$F2B_PORT_JAIL" ]]; then
    printf '%s\n' \
      '# 由 vps-pilot 生成（common/ssh-port）' \
      '[sshd]' \
      "port = ${NEW_PORT}" >"$F2B_PORT_JAIL"
    chmod 644 "$F2B_PORT_JAIL"
    if systemctl is-active --quiet fail2ban; then
      fail2ban-client reload >/dev/null 2>&1 || vp_warn "fail2ban 重载失败，端口规则可能还没有生效"
    fi
  fi
}

step_verify() {
  if ! vp_wait_until 20 1 vp_port_listening "$NEW_PORT"; then
    vp_fail E_SSH_PORT_NOT_LISTENING "sshd 没有在新端口 ${NEW_PORT} 上监听"
  fi
  if ! vp_wait_until 20 1 drop__old_closed; then
    vp_fail E_SSH_PORT_OLD_STILL_OPEN "22 端口仍在监听：$(ss -Hltn 'sport = :22' | awk '{print $4}' | tr '\n' ' ')"
  fi
  vp_fact ssh_port "$NEW_PORT"
  vp_fact ssh_listen_mode "$(os_ssh_listen_mode)"
}
