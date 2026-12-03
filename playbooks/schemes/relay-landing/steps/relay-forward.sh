# shellcheck shell=bash
# 中转机：用 nftables 把 WITH_LISTEN_PORT（TCP + UDP）转发到落地机 WITH_LANDING_ADDRESS:WITH_LANDING_PORT。
# 只做四层转发，不解密：Reality 握手在客户端和落地机之间完成，中转机上没有落地机的任何节点密钥。
# UDP 同样转发（Hysteria2 用同一个端口号的 UDP，以后不需要再改转发规则）。
#
# 规则放在独立的表 ip vps_pilot_relay 里，由 systemd 服务 vps-pilot-relay 在开机时加载，
# 不改动系统的 /etc/nftables.conf，也不影响 ufw / 其他防火墙的规则。
#
# apply 的顺序是“先算后换”：解析出口清单 → 生成规则 → nft -c 校验 → 才停旧服务 / 换文件 / 重启。
# 校验失败时旧的转发表、旧出口清单、旧服务都原封不动（新增落地机失败不会弄断已在用的出口）；
# 新规则加载失败时自动恢复旧规则并重新拉起旧服务。
# ufw 已开启或 iptables FORWARD 默认 DROP（Docker）时，在对方的防火墙里放行转发（ufw route / iptables 规则）。
# 输入：WITH_LISTEN_PORT、WITH_LANDING_ADDRESS、WITH_LANDING_PORT

RELAY_DIR=/etc/vps-pilot
RELAY_NFT="${RELAY_DIR}/relay.nft"
RELAY_UNIT=/etc/systemd/system/vps-pilot-relay.service
RELAY_SYSCTL=/etc/sysctl.d/90-vps-pilot-forward.conf
# 出口列表：每行 "对外端口 落地机IP 落地机端口"（多个落地机时都在这里，规则按行生成）
# 路径跟着 RELAY_DIR 走（测试里会改 RELAY_DIR），所以用函数算而不是变量
relay__exits_file() { printf '%s/relay-exits' "$RELAY_DIR"; }

relay__valid_port() {
  [[ "$1" =~ ^[0-9]+$ ]] && ((10#$1 >= 1 && 10#$1 <= 65535))
}

# 解析一个地址（IP 原样返回，域名解析成 IPv4）；解析不出来返回 1
relay__resolve_ip() {
  local a="$1" out=""
  if [[ "$a" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf '%s' "$a"
    return 0
  fi
  out="$(getent ahostsv4 "$a" </dev/null 2>/dev/null | awk 'NR == 1 {print $1}')" || true
  [[ -n "$out" ]] || return 1
  printf '%s' "$out"
  return 0
}

relay__landing_ip() {
  relay__resolve_ip "$WITH_LANDING_ADDRESS"
}

# 解析并校验单条出口配置（"对外端口 落地机地址 落地机端口"）。
# 成功时写入 RELAY_PARSED_ENTRY 并返回 0；空行返回 2；格式非法返回 3；域名解析失败返回 4（原因写入 RELAY_PARSE_ERR）。
relay__parse_exit_entry() {
  local entry="$1" cur_ip="${2:-}" port="" lip="" lport="" extra="" resolved=""
  RELAY_PARSED_ENTRY=""
  RELAY_PARSE_ERR=""
  read -r port lip lport extra <<<"$entry" || true
  if [[ -z "$port" && -z "$lip" && -z "$lport" && -z "$extra" ]]; then
    return 2
  fi
  if [[ -n "$extra" ]] || ! relay__valid_port "$port" || [[ -z "$lip" ]] || ! relay__valid_port "$lport"; then
    RELAY_PARSE_ERR="出口清单项格式非法：${entry}"
    return 3
  fi
  if [[ -n "$cur_ip" && "$port" == "${WITH_LISTEN_PORT:-}" && "$lip" == "${WITH_LANDING_ADDRESS:-}" ]]; then
    resolved="$cur_ip"
  else
    if ! resolved="$(relay__resolve_ip "$lip")"; then
      RELAY_PARSE_ERR="无法解析落地机地址：${lip}"
      return 4
    fi
  fi
  RELAY_PARSED_ENTRY="${port} ${resolved} ${lport}"
  return 0
}

# FORWARD 放行方式：ufw 已开启（适配层）→ ufw；否则 iptables 的 FORWARD 默认 DROP（例如 Docker）→ iptables；否则 none。
# nftables 里一个 base chain 的 accept 不能阻止其他链（ufw / Docker 的 iptables 规则）的 drop，
# 所以不在本表里放行，而是在对方的防火墙里加规则。
relay__fw_mode() {
  if fw_is_active; then
    printf 'ufw'
  elif iptables -S FORWARD 2>/dev/null </dev/null | grep -Fx -- '-P FORWARD DROP' >/dev/null; then
    printf 'iptables'
  else
    printf 'none'
  fi
}

# 出口列表（"对外端口 落地机IP 落地机端口"，按对外端口排序）
relay__exits_read() {
  [[ -f "$(relay__exits_file)" ]] || return 0
  cat "$(relay__exits_file)"
}

# 出口清单（权威内容）计算：成功时 RELAY_EXITS_CONTENT 是排序去重后的清单；
# 失败时返回非 0，RELAY_EXITS_ERR_CODE / RELAY_EXITS_ERR_MSG 说明原因（由调用方决定怎么报错）。
# WITH_EXITS 非空时以本次计划的清单为准（计划里删掉的出口不会留下残留规则）；
# 为空时合并磁盘旧清单与本出口。
relay__exits_compute() {
  local ip="${1:-}" entry rc buf="" count=0
  RELAY_EXITS_CONTENT=""
  RELAY_EXITS_ERR_CODE=""
  RELAY_EXITS_ERR_MSG=""
  if [[ -n "${WITH_EXITS:-}" ]]; then
    # 本次计划的清单是权威：在当前 shell 循环校验每项（不在管道子 shell 内调用 vp_fail）
    while IFS= read -r entry; do
      rc=0
      relay__parse_exit_entry "$entry" "$ip" || rc=$?
      if ((rc == 2)); then
        continue
      fi
      if ((rc == 3)); then
        RELAY_EXITS_ERR_CODE=E_RELAY_EXITS
        RELAY_EXITS_ERR_MSG="$RELAY_PARSE_ERR"
        return 1
      fi
      if ((rc == 4)); then
        RELAY_EXITS_ERR_CODE=E_RELAY_RESOLVE
        RELAY_EXITS_ERR_MSG="$RELAY_PARSE_ERR"
        return 1
      fi
      buf+="${RELAY_PARSED_ENTRY}"$'\n'
      count=$((count + 1))
    done <<<"${WITH_EXITS//;/$'\n'}"
    if ((count == 0)); then
      RELAY_EXITS_ERR_CODE=E_RELAY_EXITS
      RELAY_EXITS_ERR_MSG="出口清单为空或不包含有效出口"
      return 1
    fi
    if ! RELAY_EXITS_CONTENT="$(printf '%s' "$buf" | sort -k1,1n -k2,2 -k3,3n -u)"; then
      RELAY_EXITS_ERR_CODE=E_RELAY_EXITS
      RELAY_EXITS_ERR_MSG="出口清单排序失败"
      return 1
    fi
    return 0
  fi
  if ! RELAY_EXITS_CONTENT="$(
    {
      relay__exits_read | awk -v p="$WITH_LISTEN_PORT" '$1 != p'
      relay__current_line "$ip"
    } | sed '/^[[:space:]]*$/d' | sort -k1,1n -k2,2 -k3,3n -u
  )"; then
    RELAY_EXITS_ERR_CODE=E_RELAY_EXITS
    RELAY_EXITS_ERR_MSG="出口清单排序失败"
    return 1
  fi
  return 0
}

# 把出口清单写入磁盘（原子替换；调用方已经算好并校验过内容）
relay__exits_install() {
  local content="$1" tmp
  mkdir -p "$RELAY_DIR"
  # 临时文件放在同一个目录：mv 是原子替换
  tmp="$(mktemp "${RELAY_DIR}/.relay-exits.XXXXXX")"
  printf '%s\n' "$content" >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$(relay__exits_file)"
}

# 本出口那一行（给了落地机 IP 就用它，否则取状态文件里已记录的）
relay__current_line() {
  local ip="${1:-}"
  if [[ -n "$ip" ]]; then
    printf '%s %s %s\n' "$WITH_LISTEN_PORT" "$ip" "$WITH_LANDING_PORT"
  else
    relay__exits_read | awk -v p="$WITH_LISTEN_PORT" '$1 == p && !f {print; f = 1}'
  fi
}

# 全部出口的期望清单（"对外端口 落地机IP 落地机端口"，排序去重，供 step_check / step_apply / step_verify 共用）。
# 失败时返回非 0（不调用 vp_fail，可安全用于 $(...)）。
relay__exits_lines() {
  relay__exits_compute "${1:-}" || return 1
  printf '%s\n' "$RELAY_EXITS_CONTENT"
}

# 规则集：按出口列表生成（多个落地机各一条 DNAT / masquerade 规则，共用一张表）
# 第二个参数是已经算好的出口清单（省略时按第一个参数重新计算）：
# apply 时用算好的清单，保证规则文件和出口清单里的落地机地址完全一致（不二次解析域名）。
# fib daddr type local：只改写目的地址是本机的包，避免本机上的容器访问外部同端口时被改写
relay__ruleset() {
  local ip="${1:-}" content="${2:-}" lines port lip lport
  if [[ -z "$content" ]]; then
    content="$(relay__exits_lines "$ip")" || return 1
  fi
  lines="$content"
  cat <<EOT
# 由 vps-pilot 生成（relay-landing/relay-forward）
table ip vps_pilot_relay {
  chain prerouting {
    type nat hook prerouting priority dstnat; policy accept;
EOT
  while read -r port lip lport; do
    [[ -n "$port" ]] || continue
    printf '    fib daddr type local meta l4proto { tcp, udp } th dport %s dnat ip to %s:%s\n' "$port" "$lip" "$lport"
  done <<<"$lines"
  cat <<EOT
  }
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
EOT
  while read -r port lip lport; do
    [[ -n "$port" ]] || continue
    printf '    ip daddr %s meta l4proto { tcp, udp } th dport %s masquerade\n' "$lip" "$lport"
  done <<<"$lines"
  cat <<EOT
  }
}
EOT
}

# iptables 方式的三条规则参数（带注释标记，便于检查和删除）：落地机 tcp / udp 端口，以及已建立连接
RELAY_IPT_TAG=vps-pilot-relay
relay__ipt_rules() {
  local ip="$1"
  printf '%s\n' \
    "-d ${ip} -p tcp --dport ${WITH_LANDING_PORT} -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT" \
    "-d ${ip} -p udp --dport ${WITH_LANDING_PORT} -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT" \
    "-m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT"
}

# 全部出口的 iptables 放行规则（服务启动时插入）；第一个参数是本出口的落地机 IP，
# 第二个参数是已经算好的出口清单（省略时重新计算）
relay__ipt_rules_all() {
  local ip="$1" content="${2:-}" lines port lip lport
  if [[ -z "$content" ]]; then
    content="$(relay__exits_lines "$ip")" || return 1
  fi
  lines="$content"
  while read -r port lip lport; do
    [[ -n "$port" ]] || continue
    printf '%s\n' \
      "-d ${lip} -p tcp --dport ${lport} -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT" \
      "-d ${lip} -p udp --dport ${lport} -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT"
  done <<<"$lines"
  printf '%s\n' "-m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment ${RELAY_IPT_TAG} -j ACCEPT"
}

# relay__unit <fw 方式> <本出口的落地机 IP> [已算好的出口清单]
relay__unit() {
  local mode="$1" ip="$2" content="${3:-}" rules="" rule
  if [[ "$mode" == "iptables" ]]; then
    rules="$(relay__ipt_rules_all "$ip" "$content")" || return 1
  fi
  cat <<EOT
[Unit]
Description=vps-pilot relay forwarding (nftables)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStartPre=-/usr/sbin/nft delete table ip vps_pilot_relay
ExecStart=/usr/sbin/nft -f ${RELAY_NFT}
EOT
  if [[ "$mode" == "iptables" ]]; then
    # iptables FORWARD 默认 DROP（Docker 等）：开机时插入放行规则，停止时删除
    while IFS= read -r rule; do
      [[ -n "$rule" ]] || continue
      printf "ExecStartPost=/bin/sh -c 'iptables -C FORWARD %s || iptables -I FORWARD 1 %s'\n" "$rule" "$rule"
    done <<<"$rules"
  fi
  printf 'ExecStop=-/usr/sbin/nft delete table ip vps_pilot_relay\n'
  if [[ "$mode" == "iptables" ]]; then
    # 按注释标记清理 FORWARD 里所有本工具的规则（不管之前是哪个落地机 / 端口加的）；$$ 是 systemd 对 $ 的转义
    printf '%s\n' "ExecStop=-/bin/sh -c 'iptables -S FORWARD | grep -F -- ${RELAY_IPT_TAG} | sed \"s/^-A /-D /\" | while IFS= read -r r; do iptables \$\$r; done'"
  fi
  cat <<EOT

[Install]
WantedBy=multi-user.target
EOT
}

# 转发放行规则是否真实存在（ufw route 行 / iptables -C）
relay__forward_ok() {
  local ip="$1" mode="$2" rule proto
  case "$mode" in
    ufw)
      for proto in tcp udp; do
        fw_route_allows "$ip" "$WITH_LANDING_PORT" "$proto" || return 1
      done
      ;;
    iptables)
      while IFS= read -r rule; do
        # shellcheck disable=SC2086  # 规则参数需要按空格拆开
        iptables -C FORWARD $rule </dev/null >/dev/null 2>&1 || return 1
      done < <(relay__ipt_rules "$ip")
      ;;
  esac
  return 0
}

# ufw：清掉不在本次清单里的出口的放行规则（计划里删掉出口时不留残留）
relay__ufw_route_prune() {
  local rec="${VP_STATE_DIR}/fw-route-allow" line ip rest port proto keep
  [[ -f "$rec" ]] || return 0
  # 保留的 "落地机IP:端口" 集合（前后加空格便于精确匹配，避免多出口共用同一 landingPort 时误保留）
  keep=" $(relay__exits_read | awk '{print $2 ":" $3}' | tr '\n' ' ') "
  : >"$rec.keep"
  while read -r line; do
    [[ -n "$line" ]] || continue
    ip="${line%% *}"
    rest="${line#* }"
    port="${rest%% *}"
    proto="${rest##* }"
    if [[ "$keep" == *" ${ip}:${port} "* ]]; then
      printf '%s\n' "$line" >>"$rec.keep"
    else
      fw_delete_route_allow "$ip" "$port" "$proto" </dev/null || true
    fi
  done <"$rec"
  mv "$rec.keep" "$rec"
}

# ufw：先记录再放行（中途中断时 reset 也能撤销），记录到状态目录
relay__ufw_route_apply() {
  local ip="$1" proto rec="${VP_STATE_DIR}/fw-route-allow" line
  mkdir -p "$VP_STATE_DIR"
  for proto in tcp udp; do
    line="${ip} ${WITH_LANDING_PORT} ${proto}"
    if ! fw_route_allows "$ip" "$WITH_LANDING_PORT" "$proto"; then
      if ! { [[ -f "$rec" ]] && grep -Fx -- "$line" "$rec" >/dev/null; }; then
        printf '%s\n' "$line" >>"$rec"
      fi
      fw_route_allow "$ip" "$WITH_LANDING_PORT" "$proto"
    fi
  done
}

# 中转机访问落地机时使用的本机出口地址（落地机看到的来源；NAT 环境下可能与公网地址不同）
relay__egress_ip() {
  ip -4 route get "$1" </dev/null 2>/dev/null |
    awk '{for (i = 1; i < NF; i++) if ($i == "src" && !f) {print $(i + 1); f = 1}}'
}

relay__landing_reachable() {
  timeout 5 bash -c "exec 3<>/dev/tcp/$1/${WITH_LANDING_PORT}" 2>/dev/null
}

# 规则变化后，已有的 UDP 连接跟踪还指向旧目标：清掉入口端口的 UDP 条目（conntrack 不存在或没有条目都不算失败）
relay__flush_udp_conntrack() {
  if vp_have conntrack; then
    conntrack -D -p udp --orig-port-dst "$WITH_LISTEN_PORT" </dev/null >/dev/null 2>&1 || true
  fi
}

step_check() {
  local ip mode expected_exits expected_nft expected_unit
  ip="$(relay__landing_ip || true)"
  [[ -n "$ip" ]] || return 1
  mode="$(relay__fw_mode)"
  expected_exits="$(relay__exits_lines "$ip")" || return 1
  expected_nft="$(relay__ruleset "$ip")" || return 1
  expected_unit="$(relay__unit "$mode" "$ip")" || return 1
  # 期望的规则集：WITH_EXITS 非空时以计划清单为准（删除出口后会触发 apply 裁剪）；否则合并磁盘与本出口
  [[ -f "$(relay__exits_file)" && "$(relay__exits_read)" == "$expected_exits" ]] &&
    [[ -f "$RELAY_NFT" && "$(cat "$RELAY_NFT")" == "$expected_nft" ]] &&
    [[ -f "$RELAY_UNIT" && "$(cat "$RELAY_UNIT")" == "$expected_unit" ]] &&
    nft list table ip vps_pilot_relay </dev/null >/dev/null 2>&1 &&
    [[ "$(sysctl -n net.ipv4.ip_forward </dev/null)" == "1" ]] &&
    systemctl is-enabled --quiet vps-pilot-relay </dev/null &&
    relay__forward_ok "$ip" "$mode"
}

# 替换前把旧文件备份下来（放在 RELAY_DIR 里，apply 失败时用来恢复）
RELAY_OLD_NFT=""
RELAY_OLD_EXITS=""
RELAY_OLD_UNIT=""

relay__backup_old() {
  local tmp
  RELAY_OLD_NFT=""
  RELAY_OLD_EXITS=""
  RELAY_OLD_UNIT=""
  mkdir -p "$RELAY_DIR"
  if [[ -f "$RELAY_NFT" ]]; then
    tmp="$(mktemp "${RELAY_DIR}/.relay-nft.bak.XXXXXX")"
    cp -f "$RELAY_NFT" "$tmp"
    RELAY_OLD_NFT="$tmp"
  fi
  if [[ -f "$(relay__exits_file)" ]]; then
    tmp="$(mktemp "${RELAY_DIR}/.relay-exits.bak.XXXXXX")"
    cp -f "$(relay__exits_file)" "$tmp"
    RELAY_OLD_EXITS="$tmp"
  fi
  if [[ -f "$RELAY_UNIT" ]]; then
    tmp="$(mktemp "${RELAY_DIR}/.relay-unit.bak.XXXXXX")"
    cp -f "$RELAY_UNIT" "$tmp"
    RELAY_OLD_UNIT="$tmp"
  fi
}

relay__cleanup_backups() {
  local f
  for f in "$RELAY_OLD_NFT" "$RELAY_OLD_EXITS" "$RELAY_OLD_UNIT"; do
    if [[ -n "$f" ]]; then
      rm -f "$f"
    fi
  done
  RELAY_OLD_NFT=""
  RELAY_OLD_EXITS=""
  RELAY_OLD_UNIT=""
}

# 新规则加载失败时恢复旧文件并重新拉起旧服务（已有出口继续可用）
relay__restore_old() {
  local had_old=0
  if [[ -n "$RELAY_OLD_NFT" || -n "$RELAY_OLD_UNIT" ]]; then
    had_old=1
  fi
  if [[ -n "$RELAY_OLD_NFT" && -f "$RELAY_OLD_NFT" ]]; then
    cp -f "$RELAY_OLD_NFT" "$RELAY_NFT"
  else
    rm -f "$RELAY_NFT"
  fi
  if [[ -n "$RELAY_OLD_EXITS" && -f "$RELAY_OLD_EXITS" ]]; then
    cp -f "$RELAY_OLD_EXITS" "$(relay__exits_file)"
  else
    rm -f "$(relay__exits_file)"
  fi
  if [[ -n "$RELAY_OLD_UNIT" && -f "$RELAY_OLD_UNIT" ]]; then
    cp -f "$RELAY_OLD_UNIT" "$RELAY_UNIT"
  else
    rm -f "$RELAY_UNIT"
  fi
  systemctl daemon-reload >/dev/null 2>&1 || true
  if ((had_old)); then
    systemctl enable vps-pilot-relay >/dev/null 2>&1 || true
    systemctl restart vps-pilot-relay >/dev/null 2>&1 || true
  else
    systemctl disable --now vps-pilot-relay >/dev/null 2>&1 || true
  fi
  relay__cleanup_backups
}

step_apply() {
  local ip mode content tmp_nft nft_err=""
  ip="$(relay__landing_ip || true)"
  [[ -n "$ip" ]] || vp_fail E_RELAY_RESOLVE "无法解析落地机地址：${WITH_LANDING_ADDRESS}"
  # 本机程序占用对外端口（TCP 或 UDP）时，转发规则会被它抢走；转发规则本身不占用套接字，不受影响
  if ss -Hltn "sport = :${WITH_LISTEN_PORT}" | grep . >/dev/null ||
    ss -Hlun "sport = :${WITH_LISTEN_PORT}" | grep . >/dev/null; then
    vp_fail E_PORT_IN_USE "中转机的 ${WITH_LISTEN_PORT} 端口（TCP / UDP）已被本机程序占用，转发规则会被它抢走"
  fi
  if ! relay__landing_reachable "$ip"; then
    vp_fail E_RELAY_LANDING_UNREACHABLE "中转机连不上落地机 ${ip}:${WITH_LANDING_PORT}（落地机未部署好，或被落地机防火墙 / 安全组拦截）"
  fi

  pkg_install nftables
  # conntrack 只用于清理旧的 UDP 连接跟踪，装不上不影响转发
  if ! (pkg_install conntrack) >/dev/null 2>&1; then
    vp_warn "conntrack 没有安装成功，修改转发规则后旧的 UDP 连接可能要等超时才会切换"
  fi
  printf '# 由 vps-pilot 生成\nnet.ipv4.ip_forward = 1\n' >"$RELAY_SYSCTL"
  sysctl -q -p "$RELAY_SYSCTL"

  mode="$(relay__fw_mode)"
  mkdir -p "$RELAY_DIR"

  # === 第一步：先算（不动线上的转发）===
  # 解析出口清单 → 生成规则 → nft -c 校验。三步里有任何一步失败都直接退出：
  # 旧的转发表、旧出口清单、旧服务都原封不动（新增落地机失败不会弄断已在用的出口）。
  relay__exits_compute "$ip" || vp_fail "$RELAY_EXITS_ERR_CODE" "$RELAY_EXITS_ERR_MSG"
  content="$RELAY_EXITS_CONTENT"
  tmp_nft="$(mktemp "${RELAY_DIR}/.relay-nft.XXXXXX")"
  relay__ruleset "$ip" "$content" >"$tmp_nft"
  if ! nft_err="$(nft -c -f "$tmp_nft" 2>&1)"; then
    rm -f "$tmp_nft"
    vp_fail E_RELAY_NFT "nftables 规则校验失败（现有转发规则未改动）：${nft_err//$'\n'/ }"
  fi

  # FORWARD 放行规则只是新增（不影响已有转发），放在替换之前：失败时旧服务还在跑
  if [[ "$mode" == "ufw" ]]; then
    relay__ufw_route_apply "$ip"
  fi

  # === 第二步：再换（校验通过之后才动线上的转发）===
  relay__backup_old
  # 换 unit 之前先停旧服务：停止时执行的是旧 unit 的 ExecStop，能清掉防火墙方式变化前留下的 iptables 规则
  if [[ -f "$RELAY_UNIT" ]]; then
    systemctl stop vps-pilot-relay >/dev/null 2>&1 || true
  fi
  # 先记录本出口，再按全部出口生成规则（多个落地机共存，互不覆盖）
  relay__exits_install "$content"
  chmod 644 "$tmp_nft"
  mv -f "$tmp_nft" "$RELAY_NFT"
  relay__unit "$mode" "$ip" "$content" >"$RELAY_UNIT"
  systemctl daemon-reload
  systemctl enable vps-pilot-relay >/dev/null 2>&1
  if ! systemctl restart vps-pilot-relay; then
    # 新规则起不来：恢复旧规则和旧清单，重新拉起旧服务（已有出口继续可用）
    relay__restore_old
    vp_fail E_RELAY_NFT "新的转发规则加载失败，已恢复旧规则（旧出口不受影响）"
  fi
  relay__cleanup_backups
  # 计划里删掉的出口：中转机上残留的 ufw 放行规则也清掉（转发规则本身已随清单裁掉）
  relay__ufw_route_prune
  relay__flush_udp_conntrack
}

step_verify() {
  local ip mode table ip_re exits_lines egress_list="" lip seen_lips="" e
  ip="$(relay__landing_ip || true)"
  [[ -n "$ip" ]] || vp_fail E_RELAY_RESOLVE "无法解析落地机地址：${WITH_LANDING_ADDRESS}"
  nft list table ip vps_pilot_relay </dev/null >/dev/null 2>&1 || vp_fail E_RELAY_NOT_LOADED "转发规则没有加载"
  [[ "$(sysctl -n net.ipv4.ip_forward </dev/null)" == "1" ]] || vp_fail E_RELAY_FORWARD_OFF "ip_forward 没有开启"
  table="$(nft list table ip vps_pilot_relay 2>/dev/null </dev/null)"
  if ! grep -E 'l4proto \{ ?"?tcp"?, ?"?udp"? ?\}' <<<"$table" >/dev/null; then
    vp_fail E_RELAY_NOT_LOADED "已加载的转发规则里没有同时覆盖 TCP 和 UDP 的 DNAT 规则"
  fi
  ip_re="${ip//./\\.}"
  if ! grep -E "dport[[:space:]]+(\{[[:space:]]*)?\"?${WITH_LISTEN_PORT}\"?([[:space:]]*\})?[[:space:]].*dnat([[:space:]]+ip)?[[:space:]]+to[[:space:]]+\"?${ip_re}\"?[[:space:]]*:[[:space:]]*\"?${WITH_LANDING_PORT}\"?([^0-9]|\$)" <<<"$table" >/dev/null; then
    vp_fail E_RELAY_NOT_LOADED "已加载的转发规则里缺少当前出口（${WITH_LISTEN_PORT} -> ${ip}:${WITH_LANDING_PORT}）的 DNAT 规则"
  fi
  mode="$(relay__fw_mode)"
  if ! relay__forward_ok "$ip" "$mode"; then
    vp_fail E_RELAY_FORWARD_BLOCKED "防火墙（${mode}）会拦截转发流量，但转发放行规则不存在"
  fi
  relay__landing_reachable "$ip" || vp_fail E_RELAY_LANDING_UNREACHABLE "中转机连不上落地机 ${ip}:${WITH_LANDING_PORT}"
  exits_lines="$(relay__exits_lines "$ip" || true)"
  if [[ -z "$exits_lines" ]]; then
    exits_lines="${WITH_LISTEN_PORT} ${ip} ${WITH_LANDING_PORT}"
  fi
  while read -r _ lip _; do
    [[ -n "$lip" ]] || continue
    case " ${seen_lips} " in
      *" ${lip} "*) continue ;;
    esac
    seen_lips="${seen_lips:+${seen_lips} }${lip}"
    e="$(relay__egress_ip "$lip" || true)"
    [[ -n "$e" ]] || continue
    case ",${egress_list}," in
      *",${e},"*) ;;
      *) egress_list="${egress_list:+${egress_list},}${e}" ;;
    esac
  done <<<"$exits_lines"
  vp_fact relay_landing_ip "$ip"
  vp_fact relay_listen_port "$WITH_LISTEN_PORT"
  # 落地机看到的来源地址（多出口多网卡时逗号分隔去重）：放行名单要包含它
  vp_fact relay_egress_ip "$egress_list"
}
