# shellcheck shell=bash
# 让 sshd 同时监听“当前端口集合 OLD”和新端口（不关旧端口，已有连接不受影响）。
# 输入：WITH_NEW_PORT、WITH_CURRENT_PORT（可选：当前连接用的 SSH 端口，必须在 OLD 里）。生效方式因 sshd 的监听模式而异，由适配层 os_ssh_* 处理。
#
# OLD 是 add-port 之前 sshd 实际监听的端口（不一定是 22：机器可能已经改过端口），
# 写配置前算出并保存到状态目录，重跑时沿用；输出事实 ssh_old_ports。
# 新端口已经在 OLD 里 → 无需改端口，本步骤视为已满足。
#
# 主配置（/etc/ssh/sshd_config）里未注释的 Port 行：只要都在 OLD 里就自动注释（"# vps-pilot: " 前缀，原文件备份为
# 状态目录的 sshd_config.before-port，已有则不覆盖）；Port 行在别的文件或不在 OLD 里仍报 E_SSH_PORT_OTHER_CONFIG。
#
# 幂等：已经配置了新端口且配置里的端口都在监听 → 跳过。
# （drop-old-port 之后重跑也成立：此时配置里只有新端口。）

NEW_PORT="${WITH_NEW_PORT:-}"
CURRENT_PORT="${WITH_CURRENT_PORT:-}"
F2B_PORT_JAIL=/etc/fail2ban/jail.d/vps-pilot-sshd-port.local

port__valid() {
  if [[ "$1" =~ ^[0-9]+$ ]] && ((10#$1 >= 1 && 10#$1 <= 65535)); then
    return 0
  fi
  return 1
}

# 新端口是否被 sshd（或 socket 模式下的 systemd）以外的进程占用。
port__taken_by_other() {
  local out other
  out="$(ss -Hltnp "sport = :${NEW_PORT}" 2>/dev/null || true)"
  other="$(grep -Ev '"(sshd|systemd)"' <<<"$out" || true)"
  [[ -n "$other" ]]
}

f2b__installed() {
  pkg_installed fail2ban
}

f2b__jail_ok() {
  local all
  all="$(os_ssh_ports_csv "${OLD_PORTS[@]}" "$NEW_PORT")"
  # 关闭旧端口之后 jail 里只有新端口，同样视为正确
  if [[ -f "$F2B_PORT_JAIL" ]] && grep -E "^port = (${all}|${NEW_PORT})$" "$F2B_PORT_JAIL" >/dev/null; then
    return 0
  fi
  return 1
}

# 读取（或首次计算并保存）旧端口集合，输出到全局数组 OLD_PORTS。
port__load_old() {
  local old
  if ! old="$(os_ssh_old_ports "$NEW_PORT")"; then
    return 1
  fi
  read -r -d "" -a OLD_PORTS <<<"$old" || true
  return 0
}

port__in_old() {
  local p
  for p in "${OLD_PORTS[@]}"; do
    if [[ "$p" == "$NEW_PORT" ]]; then
      return 0
    fi
  done
  return 1
}

# 生效后检查有没有“我们没写的端口”：实际监听端口里多出来的，以及其他配置文件里仍有的 Port 行
# （这些会让旧端口在 drop-old-port 之后继续开着）。有问题时输出说明并返回 1。
port__other_config_report() {
  local actual p extra="" lines="" line content val
  actual="$(os_ssh_actual_ports)"
  while read -r p; do
    if [[ -z "$p" ]]; then
      continue
    fi
    if [[ "$p" != "$NEW_PORT" ]] && ! printf '%s\n' "${OLD_PORTS[@]}" | grep -Fx -- "$p" >/dev/null; then
      extra+="${extra:+,}${p}"
    fi
  done <<<"$actual"
  while IFS= read -r line; do
    if [[ -z "$line" ]]; then
      continue
    fi
    content="${line#*:}"
    content="${content#*:}"
    read -r _ val _ <<<"$content"
    if [[ "$val" != "$NEW_PORT" ]]; then
      lines+="${lines:+ ; }${line}"
    fi
  done <<<"$(os_ssh_other_port_lines)"
  if [[ -z "$extra" && -z "$lines" ]]; then
    return 0
  fi
  printf '多出的监听端口：%s；其他配置里的 Port 行：%s' "${extra:-无}" "${lines:-无}"
  return 1
}

# 本工具配置的端口里是否包含新端口（输出到全局数组 PORTS）。
port__load_configured() {
  local configured
  configured="$(os_ssh_configured_ports)"
  read -r -d "" -a PORTS <<<"$configured" || true
  if ! grep -Fx -- "$NEW_PORT" <<<"$configured" >/dev/null; then
    return 1
  fi
  return 0
}

step_check() {
  local p
  port__valid "$NEW_PORT" || return 1
  port__load_old || return 1
  if port__in_old; then
    if vp_port_listening "$NEW_PORT"; then
      return 0
    fi
    return 1
  fi
  port__load_configured || return 1
  for p in "${PORTS[@]}"; do
    vp_port_listening "$p" || return 1
  done
  if fw_is_active && ! fw_allows_tcp_anywhere "$NEW_PORT"; then
    return 1
  fi
  if f2b__installed && ! f2b__jail_ok; then
    return 1
  fi
  return 0
}

step_apply() {
  local all_ports report rc
  port__valid "$NEW_PORT" || vp_fail E_SSH_PORT_INVALID "新端口不合法：${NEW_PORT:-（空）}，应为 1-65535"
  if [[ "$((10#$NEW_PORT))" == 22 ]]; then
    vp_fail E_SSH_PORT_INVALID "新端口不能是 22（本模块用于把 SSH 换到别的端口）"
  fi
  if os_ssh_listen_address_custom; then
    vp_fail E_SSH_LISTEN_ADDRESS "sshd 配置了自定义 ListenAddress，本工具不支持自动改端口，请手动处理"
  fi
  port__load_old || vp_fail E_SSH_PORT_OLD_UNKNOWN "无法确定 sshd 当前监听的端口（sshd -T 没有输出 port）"
  # 当前连接用的端口必须在 OLD 里（本机记录已改成新端口的重跑场景除外），否则说明 sshd 的配置 / 监听与实际连接不一致（例如配置改了没 reload、
  # 厂商的 ssh.socket.d 覆盖了端口），此时关闭旧端口可能把当前连接关掉，必须先人工确认
  if [[ -n "$CURRENT_PORT" && "$CURRENT_PORT" != "$NEW_PORT" ]] && ! printf '%s\n' "${OLD_PORTS[@]}" | grep -Fx -- "$CURRENT_PORT" >/dev/null; then
    vp_fail E_SSH_PORT_OLD_UNKNOWN "当前连接使用的端口 ${CURRENT_PORT} 不在 sshd 的当前端口集合（$(os_ssh_ports_csv "${OLD_PORTS[@]}")）里：sshd 配置与实际监听不一致（配置改了没生效，或被其他配置覆盖），请先人工确认后再改端口"
  fi
  if port__in_old; then
    vp_fail E_SSH_PORT_NOT_LISTENING "sshd 的当前端口里已有 ${NEW_PORT}，但它没有在监听，请先检查 sshd 状态"
  fi
  if vp_port_listening "$NEW_PORT" && port__taken_by_other; then
    vp_fail E_PORT_IN_USE "新端口 ${NEW_PORT} 已被其他进程占用"
  fi
  vp_log "当前 SSH 端口：$(os_ssh_ports_csv "${OLD_PORTS[@]}")；新端口：${NEW_PORT}"

  # 先放行防火墙，再让 sshd 监听（旧端口本来就已放行）
  if fw_is_active; then
    fw_allow_tcp "$NEW_PORT"
  fi

  # 厂商镜像常在主配置里留一行 Port 22：只在主配置里、端口都在 OLD 里时注释掉（备份在状态目录），监听由我们的配置决定
  OS_SSH_MAIN_CHANGED=0
  rc=0
  os_ssh_main_port_fix "${OLD_PORTS[@]}" || rc=$?
  if ((rc == 2)); then
    vp_fail E_SSHD_CONFIG "注释 ${OS_SSH_MAIN_CONFIG} 里的 Port 行后 sshd -t 校验失败，已从备份还原"
  fi
  if ((OS_SSH_MAIN_CHANGED == 1)); then
    vp_log "已注释 ${OS_SSH_MAIN_CONFIG} 里的 Port 行（带 '# vps-pilot:' 标记，备份：$(os_ssh_main_backup)）"
  fi

  all_ports="$(os_ssh_ports_union "${OLD_PORTS[@]}" "$NEW_PORT")"
  read -r -d "" -a ALL_PORTS <<<"$all_ports" || true
  if ! os_ssh_apply_ports "${ALL_PORTS[@]}"; then
    if ((OS_SSH_MAIN_CHANGED == 1)); then
      os_ssh_restore_main_config
      os_ssh_revert_ports
    fi
    vp_fail E_SSHD_CONFIG "应用 sshd 端口配置失败，已恢复原配置（详见上方输出）"
  fi
  if ! vp_wait_until 20 1 vp_port_listening "$NEW_PORT"; then
    vp_fail E_SSH_PORT_NOT_LISTENING "sshd 没有在新端口 ${NEW_PORT} 上监听"
  fi

  # 其他配置里的 Port 会让旧端口在 drop-old-port 之后仍然开着：现在（还没有任何危险动作）就发现并回退
  if ! report="$(port__other_config_report)"; then
    vp_warn "正在恢复 add-port 之前的 sshd 端口配置"
    if ((OS_SSH_MAIN_CHANGED == 1)); then
      os_ssh_restore_main_config
    fi
    os_ssh_revert_ports
    vp_fail E_SSH_PORT_OTHER_CONFIG "sshd 的其他配置里还有 Port 设置，之后关不掉旧端口：${report}。请检查并注释或删除 /etc/ssh/sshd_config 与 /etc/ssh/sshd_config.d/*.conf（socket 模式还有 /etc/systemd/system/ssh.socket.d/）里的 Port / ListenStream 后重试；已恢复 add-port 之前的配置"
  fi

  if f2b__installed; then
    os_f2b_set_sshd_ports "$F2B_PORT_JAIL" "$(os_ssh_ports_csv "${ALL_PORTS[@]}")" \
      '# 由 vps-pilot 生成（common/ssh-port）：让 fail2ban 同时保护新旧 SSH 端口'
  fi
}

step_verify() {
  local p
  port__load_old || vp_fail E_SSH_PORT_OLD_UNKNOWN "无法确定 sshd 当前监听的端口（sshd -T 没有输出 port）"
  if port__in_old; then
    # 新端口本来就是当前端口，无需改动
    if ! vp_wait_until 20 1 vp_port_listening "$NEW_PORT"; then
      vp_fail E_SSH_PORT_NOT_LISTENING "sshd 没有在端口 ${NEW_PORT} 上监听"
    fi
  else
    port__load_configured || vp_fail E_SSH_PORT_NOT_LISTENING "sshd 端口配置里没有新端口 ${NEW_PORT}"
    for p in "${PORTS[@]}"; do
      if ! vp_wait_until 20 1 vp_port_listening "$p"; then
        vp_fail E_SSH_PORT_NOT_LISTENING "sshd 没有在端口 ${p} 上监听：$(ss -Hltn | awk '{print $4}' | tr '\n' ' ')"
      fi
    done
    if fw_is_active && ! fw_allows_tcp_anywhere "$NEW_PORT"; then
      vp_fail E_FW_RULE_MISSING "防火墙没有放行新端口 ${NEW_PORT}/tcp"
    fi
  fi
  vp_fact ssh_listen_mode "$(os_ssh_listen_mode)"
  vp_fact ssh_new_port "$NEW_PORT"
  vp_fact ssh_old_ports "$(os_ssh_ports_csv "${OLD_PORTS[@]}")"
}
