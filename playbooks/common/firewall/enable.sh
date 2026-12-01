# shellcheck shell=bash
# 开启防火墙并放行 SSH 端口 + WITH_OPEN_TCP_PORTS（TCP）+ WITH_OPEN_UDP_PORTS（UDP，可为空，例如 Hysteria2）。
# 防失联：先安排 WITH_ROLLBACK_SEC 秒后自动关闭防火墙，由 confirm 步骤取消。

fw__ports() {
  local ports=("${FACT_SSH_PORT:-22}") p
  IFS=',' read -ra extra <<<"${WITH_OPEN_TCP_PORTS:-}"
  for p in ${extra[@]+"${extra[@]}"}; do
    p="${p//[[:space:]]/}"
    [[ -n "$p" ]] && ports+=("$p")
  done
  printf '%s\n' ${ports[@]+"${ports[@]}"} | sort -un
}

# UDP 端口列表（逗号分隔，可为空）；每行一个，去重升序
fw__udp_ports() {
  local p udp=()
  IFS=',' read -ra extra <<<"${WITH_OPEN_UDP_PORTS:-}"
  for p in ${extra[@]+"${extra[@]}"}; do
    p="${p//[[:space:]]/}"
    if [[ -n "$p" ]]; then
      udp+=("$p")
    fi
  done
  if ((${#udp[@]} > 0)); then
    printf '%s\n' ${udp[@]+"${udp[@]}"} | sort -un
  fi
}

# CDN 回源端口 × Cloudflare 网段（WITH_CDN_PORTS / WITH_CDN_CIDRS，都可为空），每行“端口 网段”。
# common/cdn-allow 可能在本模块开启 ufw 之前执行（当时 ufw 没开，没加规则），这里补上；记录格式与 cdn-allow 相同，reset 据此撤销。
fw__cdn_rules() {
  local p c
  local -a ports cidrs
  IFS=',' read -ra ports <<<"${WITH_CDN_PORTS:-}"
  IFS=',' read -ra cidrs <<<"${WITH_CDN_CIDRS:-}"
  for p in ${ports[@]+"${ports[@]}"}; do
    p="${p//[[:space:]]/}"
    for c in ${cidrs[@]+"${cidrs[@]}"}; do
      c="${c//[[:space:]]/}"
      if [[ -n "$p" && -n "$c" ]]; then
        printf '%s %s\n' "$p" "$c"
      fi
    done
  done
}

fw__cdn_all_allowed() {
  local p c
  while read -r p c; do
    fw_allows_from_tcp "$c" "$p" || return 1
  done < <(fw__cdn_rules)
}

fw__all_allowed() {
  local p
  while read -r p; do
    fw_allows_tcp_anywhere "$p" || return 1
  done < <(fw__ports)
  while read -r p; do
    fw_allows_udp_anywhere "$p" || return 1
  done < <(fw__udp_ports)
  fw__cdn_all_allowed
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
  while read -r p; do
    if ! [[ "$p" =~ ^[0-9]+$ ]] || ((p < 1 || p > 65535)); then
      vp_fail E_FW_BAD_PORT "非法 UDP 端口：${p}"
    fi
    fw_allow_udp "$p"
  done < <(fw__udp_ports)
  local c
  while read -r p c; do
    if ! fw_allows_from_tcp "$c" "$p"; then
      mkdir -p "$VP_STATE_DIR"
      printf '%s %s\n' "$p" "$c" >>"${VP_STATE_DIR}/fw-cdn-rules"
      fw_allow_from_tcp "$c" "$p"
    fi
  done < <(fw__cdn_rules)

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
  while read -r p; do
    fw_allows_udp_anywhere "$p" || vp_fail E_FW_RULE_MISSING "端口 ${p}/udp 未放行"
  done < <(fw__udp_ports)
  local c
  while read -r p c; do
    fw_allows_from_tcp "$c" "$p" || vp_fail E_FW_RULE_MISSING "端口 ${p}/tcp 没有对 Cloudflare 网段 ${c} 放行"
  done < <(fw__cdn_rules)
  vp_fact firewall ufw
}
