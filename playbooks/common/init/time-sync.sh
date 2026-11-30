# shellcheck shell=bash
# 开启 NTP 时间同步。Reality 等协议对时钟偏差敏感。
# Debian 12 的精简镜像可能没有 systemd-timesyncd；已装 chrony 时直接使用 chrony。

time__ntp_enabled() {
  [[ "$(timedatectl show -p NTP --value 2>/dev/null)" == "yes" ]]
}

time__service_active() {
  systemctl is-active --quiet systemd-timesyncd || systemctl is-active --quiet chrony ||
    systemctl is-active --quiet chronyd
}

step_check() {
  time__ntp_enabled && time__service_active
}

step_apply() {
  if ! pkg_installed chrony; then
    pkg_install systemd-timesyncd
    systemctl enable --now systemd-timesyncd
  fi
  timedatectl set-ntp true
}

step_verify() {
  if ! vp_wait_until 20 2 time__service_active; then
    vp_fail E_TIME_SYNC "时间同步服务未运行"
  fi
  vp_fact ntp_synchronized "$(timedatectl show -p NTPSynchronized --value 2>/dev/null || echo unknown)"
}
