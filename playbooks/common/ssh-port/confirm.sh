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
  if vp_rollback_pending sshport; then
    vp_fail E_ROLLBACK_STILL_PENDING "回滚任务仍在等待执行"
  fi
  # 如果回滚已经触发过（确认太晚），22 会重新监听
  if vp_port_listening 22 || ! vp_port_listening "$NEW_PORT"; then
    vp_fail E_SSH_PORT_ROLLED_BACK "SSH 端口已被自动回滚（确认太晚），需要重新执行 drop-old-port"
  fi
}
