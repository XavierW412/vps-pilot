# shellcheck shell=bash
# 编排器已用新的 SSH 连接确认可以登录，取消防火墙的自动回滚。

step_check() {
  ! vp_rollback_pending firewall
}

step_apply() {
  vp_cancel_rollback firewall
}

step_verify() {
  if vp_rollback_pending firewall; then
    vp_fail E_ROLLBACK_STILL_PENDING "回滚任务仍在等待执行"
  fi
  # 如果回滚已经触发过（例如确认太晚），防火墙会是关闭状态
  fw_is_active || vp_fail E_FW_ROLLED_BACK "防火墙已被自动回滚关闭（确认太晚）。请用 --from common/firewall/enable 重新执行（不要用 --resume）"
}
