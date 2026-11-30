# shellcheck shell=bash
# 让 apt 可以非交互、稳定地使用：关闭 needrestart 弹窗，刷新软件源索引。

VP_APT_MARK="${VP_STATE_DIR}/apt-updated-at"

step_check() {
  # 30 分钟内刷新过索引就不再刷新（断点续跑时避免重复耗时）
  [[ -f "$VP_APT_MARK" ]] && (($(date +%s) - $(cat "$VP_APT_MARK") < 1800))
}

step_apply() {
  os_quiet_needrestart
  pkg_update
  date +%s >"$VP_APT_MARK"
}

step_verify() {
  [[ -f "$VP_APT_MARK" ]] || vp_fail E_PKG_UPDATE "软件源索引未刷新"
}
