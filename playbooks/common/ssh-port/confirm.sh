# shellcheck shell=bash
# 编排器已用新端口新建连接确认可以登录，取消 SSH 端口的自动回滚。
# 输入：WITH_NEW_PORT

NEW_PORT="${WITH_NEW_PORT:-}"

step_check() {
  ! vp_rollback_pending sshport
}

step_apply() {
  vp_cancel_rollback sshport
}

step_verify() {
  local old p
  if vp_rollback_pending sshport; then
    vp_fail E_ROLLBACK_STILL_PENDING "回滚任务仍在等待执行"
  fi
  if ! vp_port_listening "$NEW_PORT"; then
    vp_fail E_SSH_PORT_ROLLED_BACK "SSH 端口已被自动回滚（确认太晚）或新端口没有监听。请用 --from common/ssh-port/drop-old-port 重新执行（不要用 --resume）"
  fi
  if ! old="$(os_ssh_old_ports_saved "$NEW_PORT")"; then
    vp_fail E_SSH_PORT_NOT_READY "没有找到 add-port 保存的旧端口集合，请先成功执行 add-port"
  fi
  # 新端口本来就在旧端口集合里：add-port / drop-old-port 都没有改动，没有需要确认的
  if grep -Fx -- "$NEW_PORT" <<<"$old" >/dev/null; then
    return 0
  fi
  while read -r p; do
    if [[ -z "$p" ]]; then
      continue
    fi
    # 回滚触发过（确认太晚），旧端口会重新监听
    if vp_port_listening "$p"; then
      vp_fail E_SSH_PORT_ROLLED_BACK "SSH 端口已被自动回滚（确认太晚），旧端口 ${p} 重新在监听。请用 --from common/ssh-port/drop-old-port 重新执行（不要用 --resume）"
    fi
  done <<<"$old"
}
