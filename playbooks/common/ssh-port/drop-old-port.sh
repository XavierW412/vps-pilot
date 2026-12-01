# shellcheck shell=bash
# 关闭旧端口（add-port 之前 sshd 监听的端口集合 OLD），只保留新端口。
# 输入：WITH_NEW_PORT、WITH_ROLLBACK_SEC。
#
# 防失联：先安排自动回滚（恢复 OLD ∪ {新端口} 同时监听，并恢复 ufw 对 OLD 各端口的放行和 fail2ban 的端口），
# 再改配置；编排器用新连接（新端口）确认后，由 confirm 步骤取消回滚。
# 回滚脚本是一份独立的 sh 文件（systemd-run 里不能调用本文件的函数）。
# OLD 由 add-port 保存在状态目录里（ssh-old-ports）；新端口本来就在 OLD 里时无需关闭任何端口。

NEW_PORT="${WITH_NEW_PORT:-}"
F2B_PORT_JAIL=/etc/fail2ban/jail.d/vps-pilot-sshd-port.local
ROLLBACK_SCRIPT="${VP_STATE_DIR}/ssh-port-rollback.sh"

# 读取 add-port 保存的旧端口集合到全局数组 OLD_PORTS；没有保存则返回 1。
drop__load_old() {
  local old
  if ! old="$(os_ssh_old_ports_saved "$NEW_PORT")"; then
    return 1
  fi
  read -r -d "" -a OLD_PORTS <<<"$old" || true
  return 0
}

# 新端口本来就在旧端口集合里：无需改端口。
drop__noop() {
  local p
  for p in "${OLD_PORTS[@]}"; do
    if [[ "$p" == "$NEW_PORT" ]]; then
      return 0
    fi
  done
  return 1
}

# OLD 里的端口是否都已关闭。
drop__old_closed() {
  local p
  for p in "${OLD_PORTS[@]}"; do
    if vp_port_listening "$p"; then
      return 1
    fi
  done
  return 0
}

# OLD ∪ {新端口} 是否都在监听（回滚后的状态）。
drop__all_listening() {
  local p
  for p in "${OLD_PORTS[@]}" "$NEW_PORT"; do
    if ! vp_port_listening "$p"; then
      return 1
    fi
  done
  return 0
}

drop__old_listening_list() {
  local p out=""
  for p in "${OLD_PORTS[@]}"; do
    if vp_port_listening "$p"; then
      out+="${out:+,}${p}"
    fi
  done
  printf '%s' "$out"
}

# 回滚脚本：先恢复 ufw / fail2ban（失败不影响后面），最后恢复 sshd 的 OLD ∪ {新端口} 监听。
drop__write_rollback_script() {
  local p all
  all="$(os_ssh_ports_union "${OLD_PORTS[@]}" "$NEW_PORT")"
  read -r -d "" -a ALL_PORTS <<<"$all" || true
  {
    printf '#!/bin/sh\n'
    if fw_is_active; then
      for p in "${OLD_PORTS[@]}"; do
        printf '%s || true\n' "$(fw_allow_cmd "$p")"
      done
    fi
    if [[ -f "$F2B_PORT_JAIL" ]]; then
      printf "{ echo '[sshd]'; echo 'port = %s'; } > %s\n" "$(os_ssh_ports_csv "${ALL_PORTS[@]}")" "$F2B_PORT_JAIL"
      printf 'fail2ban-client reload >/dev/null 2>&1 || true\n'
    fi
    os_ssh_ports_script "$(os_ssh_listen_mode)" "${ALL_PORTS[@]}"
  } >"$ROLLBACK_SCRIPT"
  chmod 700 "$ROLLBACK_SCRIPT"
}

step_check() {
  if vp_rollback_pending sshport; then
    return 1
  fi
  drop__load_old || return 1
  if ! vp_port_listening "$NEW_PORT"; then
    return 1
  fi
  if drop__noop || drop__old_closed; then
    return 0
  fi
  return 1
}

step_apply() {
  local p
  drop__load_old || vp_fail E_SSH_PORT_NOT_READY "没有找到 add-port 保存的旧端口集合，请先成功执行 add-port"
  if ! vp_port_listening "$NEW_PORT"; then
    vp_fail E_SSH_PORT_NOT_READY "新端口 ${NEW_PORT} 还没有监听，不能关闭旧端口（请先成功执行 add-port）"
  fi
  if drop__noop; then
    vp_fail E_SSH_PORT_NOT_READY "新端口 ${NEW_PORT} 在旧端口集合里，无需关闭旧端口（请先成功执行 add-port）"
  fi

  drop__write_rollback_script
  vp_schedule_rollback sshport "${WITH_ROLLBACK_SEC:-300}" /bin/sh "$ROLLBACK_SCRIPT"

  if ! os_ssh_apply_ports "$NEW_PORT"; then
    # 配置已恢复；只有确认 OLD ∪ {新端口} 都在监听才取消回滚，否则保留回滚任务
    if vp_wait_until 10 1 drop__all_listening; then
      vp_cancel_rollback sshport
      vp_fail E_SSHD_CONFIG "关闭旧端口时 sshd 配置失败，已恢复原配置（详见上方输出）"
    fi
    vp_fail E_SSHD_CONFIG "关闭旧端口时 sshd 配置失败，恢复后端口没有全部在监听，已保留自动回滚任务（${WITH_ROLLBACK_SEC:-300} 秒后恢复）"
  fi

  if fw_is_active; then
    for p in "${OLD_PORTS[@]}"; do
      fw_delete_allow_tcp "$p"
      if fw_allows_tcp_anywhere "$p"; then
        vp_warn "防火墙里仍有 ${p}/tcp 的放行规则，请手动检查（例如 OpenSSH 应用规则）"
      fi
    done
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
  drop__load_old || vp_fail E_SSH_PORT_NOT_READY "没有找到 add-port 保存的旧端口集合，请先成功执行 add-port"
  if ! vp_wait_until 20 1 vp_port_listening "$NEW_PORT"; then
    vp_fail E_SSH_PORT_NOT_LISTENING "sshd 没有在新端口 ${NEW_PORT} 上监听"
  fi
  if ! drop__noop && ! vp_wait_until 20 1 drop__old_closed; then
    vp_fail E_SSH_PORT_OLD_STILL_OPEN "旧端口仍在监听：$(drop__old_listening_list)"
  fi
  vp_fact ssh_port "$NEW_PORT"
  vp_fact ssh_listen_mode "$(os_ssh_listen_mode)"
}
