# shellcheck shell=bash
# 编排器已用新的密钥连接确认可以登录，取消 sshd 的自动回滚。

step_check() {
  ! vp_rollback_pending sshd
}

step_apply() {
  vp_cancel_rollback sshd
}

step_verify() {
  if vp_rollback_pending sshd; then
    vp_fail E_ROLLBACK_STILL_PENDING "回滚任务仍在等待执行"
  fi
  [[ -f /etc/ssh/sshd_config.d/01-vps-pilot.conf ]] ||
    vp_fail E_SSHD_ROLLED_BACK "加固配置已被自动回滚（确认太晚）。请用 --from common/sshd-harden/disable-password 重新执行（不要用 --resume）"
}
