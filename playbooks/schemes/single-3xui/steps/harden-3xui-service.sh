# shellcheck shell=bash
# 加固 3x-ui 服务（面板与 xray 是同一个服务）：
#   - Restart=always + StartLimitIntervalSec=0：异常退出 / 被 OOM 杀掉后自动拉起，且不会因为反复重启被 systemd 放弃；
#   - OOMScoreAdjust=-500：小内存机器上优先杀别的进程，不杀面板（面板死了 xray 也跟着没了）；
#   - LimitNOFILE=1048576：高并发时文件句柄不够会导致 xray 报 too many open files。
# 不改官方 unit 文件（3x-ui 解压出来的 x-ui.service），只写 drop-in，官方升级 / 重装 unit 时不会被覆盖。
# 输入：无（服务名固定为 x-ui）

XHS_DROPIN_DIR="${XHS_DROPIN_DIR:-/etc/systemd/system/x-ui.service.d}"
XHS_DROPIN="${XHS_DROPIN:-${XHS_DROPIN_DIR}/90-vps-pilot.conf}"
XHS_UNIT=x-ui
# 服务重启后等待多久确认 running（测试可缩短）
XHS_ACTIVE_WAIT="${XHS_ACTIVE_WAIT:-30}"

xhs__want() {
  cat <<'EOF'
# 由 vps-pilot 生成（single-3xui/harden-3xui-service）
# 3x-ui 同时托管面板和 xray：异常退出后自动重启，小内存机器上降低被 OOM 杀掉的概率。
[Unit]
StartLimitIntervalSec=0

[Service]
Restart=always
RestartSec=3s
LimitNOFILE=1048576
OOMScoreAdjust=-500
EOF
}

# 文件句柄上限：systemd 可能按 fs.nr_open / DefaultLimitNOFILE 下调，只要确实提上去了就算满足
xhs__nofile_ok() {
  local v
  v="$(systemctl show -p LimitNOFILE --value "${XHS_UNIT}" 2>/dev/null </dev/null)"
  v="${v##*:}"
  [[ "$v" =~ ^[0-9]+$ ]] && ((v >= 65536))
}

# 服务当前实际生效的参数（drop-in 只有 restart 之后才会生效）
xhs__live() {
  [[ "$(systemctl show -p Restart --value "${XHS_UNIT}" 2>/dev/null </dev/null)" == "always" ]] &&
    [[ "$(systemctl show -p OOMScoreAdjust --value "${XHS_UNIT}" 2>/dev/null </dev/null)" == "-500" ]] &&
    xhs__nofile_ok
}

step_check() {
  [[ -f "$XHS_DROPIN" ]] && [[ "$(cat "$XHS_DROPIN")" == "$(xhs__want)" ]] && xhs__live
}

step_apply() {
  mkdir -p "$XHS_DROPIN_DIR"
  xhs__want >"${XHS_DROPIN}.tmp.$$"
  chmod 644 "${XHS_DROPIN}.tmp.$$"
  chown root:root "${XHS_DROPIN}.tmp.$$" 2>/dev/null || true
  mv -f "${XHS_DROPIN}.tmp.$$" "$XHS_DROPIN"
  systemctl daemon-reload
  # OOMScoreAdjust / LimitNOFILE 只在进程启动时生效，必须重启（xray 由面板拉起，节点会短暂中断几十秒）
  systemctl restart "$XHS_UNIT"
}

step_verify() {
  vp_wait_until "$XHS_ACTIVE_WAIT" 2 systemctl is-active --quiet "$XHS_UNIT" ||
    vp_fail E_XUI_SERVICE_HARDEN "x-ui 重启后没有运行：journalctl -u x-ui -n 100"
  xhs__live ||
    vp_fail E_XUI_SERVICE_HARDEN "x-ui 没有应用加固参数（Restart / OOMScoreAdjust / LimitNOFILE），检查 ${XHS_DROPIN} 与 systemctl daemon-reload"
  vp_fact xui_oom_score_adjust "$(systemctl show -p OOMScoreAdjust --value "$XHS_UNIT" 2>/dev/null </dev/null)"
}
