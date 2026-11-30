# shellcheck shell=bash
# 升级已安装的软件包（保留本地配置，不弹交互）。
# 用 --with-new-pkgs：等同于 `apt upgrade`，允许安装新依赖（例如新内核），但不删除包。需要重启时输出事实 reboot_required=1，
# 由下一步（本地动作 reboot-if-required）负责重启并重连。

upg__pending() {
  # 模拟升级，统计将要安装的包数量
  apt-get -s "${VP_APT_OPTS[@]}" --with-new-pkgs upgrade 2>/dev/null | grep -c '^Inst' || true
}

upg__reboot_flag() {
  if [[ -f /var/run/reboot-required ]]; then
    vp_fact reboot_required 1
  else
    vp_fact reboot_required 0
  fi
}

step_check() {
  [[ "$(upg__pending)" == "0" ]]
}

step_apply() {
  vp_log "升级 $(upg__pending) 个软件包"
  if ! vp_retry 2 10 apt-get "${VP_APT_OPTS[@]}" -y --with-new-pkgs upgrade; then
    vp_fail E_PKG_UPGRADE "apt-get upgrade 失败"
  fi
}

step_verify() {
  local left
  left="$(upg__pending)"
  if [[ "$left" != "0" ]]; then
    # 被保留（kept back）的包不算失败，只提示
    vp_warn "仍有 ${left} 个包可升级（可能是被保留的包）"
  fi
  upg__reboot_flag
  vp_fact kernel "$(uname -r)"
}
