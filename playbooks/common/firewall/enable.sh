# shellcheck shell=bash
# 开启防火墙并放行 SSH 端口 + WITH_OPEN_TCP_PORTS（TCP）+ WITH_OPEN_UDP_PORTS（UDP，可为空，例如 Hysteria2）。
# 防失联：先安排 WITH_ROLLBACK_SEC 秒后自动关闭防火墙，由 confirm 步骤取消。

# 收集所有已知的 SSH 端口（全部 sshd -T port 行 ∪ ssh.socket Listen 端口 ∪ FACT_SSH_PORT；
# 仅当实时探测均为空时才回退读取 FACT_SSH_PORTS，避免改端口后误把陈旧的旧端口重新放行）。
# 拿不到任何合法端口时不输出（绝不猜 22）。
fw__ssh_ports() {
  local raw="" live="" cfg listen item
  local -a extra=()
  if vp_have sshd; then
    cfg="$(sshd -T 2>/dev/null </dev/null || true)"
    live+="$(awk '$1 == "port" {print $2}' <<<"$cfg")"$'\n'
  fi
  if vp_have systemctl && systemctl is-active --quiet ssh.socket 2>/dev/null; then
    listen="$(systemctl show ssh.socket -p Listen 2>/dev/null </dev/null || true)"
    live+="$(awk '/^Listen=/ {a = $1; sub(/^Listen=/, "", a); sub(/.*:/, "", a); print a}' <<<"$listen")"$'\n'
  fi
  raw="$live"
  if [[ -n "${FACT_SSH_PORT:-}" ]]; then
    raw+="${FACT_SSH_PORT}"$'\n'
  fi
  # 检查实时探测是否至少有一个合法端口
  local has_live=0 p
  while IFS= read -r p; do
    if [[ "$p" =~ ^[0-9]+$ ]] && ((10#$p >= 1 && 10#$p <= 65535)); then
      has_live=1
      break
    fi
  done <<<"$live"
  if ((has_live == 0)) && [[ -n "${FACT_SSH_PORTS:-}" ]]; then
    IFS=',' read -ra extra <<<"${FACT_SSH_PORTS}"
    for item in ${extra[@]+"${extra[@]}"}; do
      item="${item//[[:space:]]/}"
      if [[ -n "$item" ]]; then
        raw+="${item}"$'\n'
      fi
    done
  fi
  local out=""
  while IFS= read -r p; do
    if [[ "$p" =~ ^[0-9]+$ ]] && ((10#$p >= 1 && 10#$p <= 65535)); then
      out+="$((10#$p))"$'\n'
    fi
  done <<<"$raw"
  if [[ -n "$out" ]]; then
    printf '%s' "$out" | sort -un
  fi
}

fw__ports() {
  local ports=() p
  while IFS= read -r p; do
    [[ -n "$p" ]] && ports+=("$p")
  done < <(fw__ssh_ports)
  IFS=',' read -ra extra <<<"${WITH_OPEN_TCP_PORTS:-}"
  for p in ${extra[@]+"${extra[@]}"}; do
    p="${p//[[:space:]]/}"
    [[ -n "$p" ]] && ports+=("$p")
  done
  if ((${#ports[@]} > 0)); then
    printf '%s\n' "${ports[@]}" | sort -un
  fi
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
  [[ -n "$(fw__ssh_ports)" ]] || return 1
  fw_is_active && fw__all_allowed
}

step_apply() {
  local ssh_ports
  ssh_ports="$(fw__ssh_ports)"
  [[ -n "$ssh_ports" ]] || vp_fail E_FW_NO_SSH_PORT "无法确定 SSH 端口（sshd -T 未返回端口且缺少 FACT_SSH_PORT），拒绝开启防火墙以免失联"
  fw_ensure_installed
  local p
  while read -r p; do
    if ! [[ "$p" =~ ^[0-9]+$ ]] || ((10#$p < 1 || 10#$p > 65535)); then
      vp_fail E_FW_BAD_PORT "非法端口：${p}"
    fi
    fw_allow_tcp "$p"
  done < <(fw__ports)
  while read -r p; do
    if ! [[ "$p" =~ ^[0-9]+$ ]] || ((10#$p < 1 || 10#$p > 65535)); then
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
  local ssh_ports
  ssh_ports="$(fw__ssh_ports)"
  [[ -n "$ssh_ports" ]] || vp_fail E_FW_NO_SSH_PORT "无法确定 SSH 端口（sshd -T 未返回端口且缺少 FACT_SSH_PORT）"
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
