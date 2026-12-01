# shellcheck shell=bash
# 开启防火墙并放行 SSH 端口 + WITH_OPEN_TCP_PORTS。
# 防失联：先安排 WITH_ROLLBACK_SEC 秒后自动关闭防火墙，由 confirm 步骤取消。

fw__ports() {
  local ports=("${FACT_SSH_PORT:-22}") p
  IFS=',' read -ra extra <<<"${WITH_OPEN_TCP_PORTS:-}"
  for p in "${extra[@]}"; do
    p="${p//[[:space:]]/}"
    [[ -n "$p" ]] && ports+=("$p")
  done
  printf '%s\n' "${ports[@]}" | sort -un
}

fw__all_allowed() {
  local p
  while read -r p; do
    fw_allows_tcp_anywhere "$p" || return 1
  done < <(fw__ports)
}

step_check() {
  fw_is_active && fw__all_allowed
}

step_apply() {
  fw_ensure_installed
  local p
  while read -r p; do
    if ! [[ "$p" =~ ^[0-9]+$ ]] || ((p < 1 || p > 65535)); then
      vp_fail E_FW_BAD_PORT "非法端口：${p}"
    fi
    fw_allow_tcp "$p"
  done < <(fw__ports)

  if ! fw_is_active; then
    # shellcheck disable=SC2046
    vp_schedule_rollback firewall "${WITH_ROLLBACK_SEC:-300}" $(fw_disable_cmd)
    fw_enable
    # 标记：防火墙是本工具开启的（reset 据此决定是否清空 ufw 规则）
    mkdir -p "$VP_STATE_DIR"
    : >"${VP_STATE_DIR}/firewall-enabled-by-us"
  fi
}

step_verify() {
  fw_is_active || vp_fail E_FW_NOT_ACTIVE "防火墙未开启"
  local p
  while read -r p; do
    fw_allows_tcp_anywhere "$p" || vp_fail E_FW_RULE_MISSING "端口 ${p}/tcp 未放行"
  done < <(fw__ports)
  vp_fact firewall ufw
}
