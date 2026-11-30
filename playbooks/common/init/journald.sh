# shellcheck shell=bash
# 限制 journald 日志占用（SystemMaxUse=100M），防止小硬盘被日志写满。

JOURNALD_CONF=/etc/systemd/journald.conf.d/90-vps-pilot.conf
JOURNALD_WANT=$'# 由 vps-pilot 生成（common/init/journald）\n[Journal]\nSystemMaxUse=100M'

step_check() {
  [[ -f "$JOURNALD_CONF" && "$(cat "$JOURNALD_CONF")" == "$JOURNALD_WANT" ]]
}

step_apply() {
  mkdir -p "$(dirname "$JOURNALD_CONF")"
  printf '%s\n' "$JOURNALD_WANT" >"$JOURNALD_CONF"
  systemctl restart systemd-journald
  journalctl --vacuum-size=100M >/dev/null 2>&1 || true
}

step_verify() {
  systemctl is-active --quiet systemd-journald || vp_fail E_JOURNALD "systemd-journald 没有运行"
  vp_fact journald_max_use 100M
}
