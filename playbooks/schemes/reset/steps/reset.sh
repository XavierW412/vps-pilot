# shellcheck shell=bash
# 按 /var/backups/vps-pilot/baseline 撤销本工具做过的改动。可以重复执行。
# SSH：只删除 sshd-harden 的加固配置（恢复密码登录）；保留公钥和已修改的端口。
# 防火墙只在基线里是关闭状态时才关闭（现状模式下还要求防火墙是本工具开启的）。
# 基线时 ufw 就是开启的：保留用户的 ufw，只删除 add-inbound 为节点端口加的放行规则（任何情况下都会先删除这些记录的规则）。
# 现状模式：基线的 inventory.env 记录了原来就有的服务（x-ui、web 服务、docker、ufw、fail2ban 等），
# 这些一律不卸载、不停止、不禁用；只撤销本工具写入的东西。

BASELINE_DIR=/var/backups/vps-pilot/baseline
# relay-landing 创建的服务与 sysctl 文件的位置（单独成变量，便于测试时指向临时目录）
RESET_UNIT_DIR=/etc/systemd/system
RESET_FORWARD_SYSCTL=/etc/sysctl.d/90-vps-pilot-forward.conf
# add-hysteria2 的自签证书目录（入站随 3x-ui 卸载消失，证书目录单独删除）
RESET_HY2_DIR=/etc/x-ui/vps-pilot-hy2
# add-cdn-inbound 的 Origin CA 证书目录（同样单独删除，3x-ui 是原来就有时不会被卸载）
RESET_CDN_DIR=/etc/x-ui/cf-origin

OUR_FILES=(
  /etc/sysctl.d/90-vps-pilot-net.conf
  /etc/sysctl.d/90-vps-pilot-swap.conf
  /etc/needrestart/conf.d/90-vps-pilot.conf
  /etc/systemd/journald.conf.d/90-vps-pilot.conf
  /etc/fail2ban/jail.d/90-vps-pilot-sshd.local
  # common/exit-fingerprint：sysctl（含旧版 90- 与新版 95-）、nft 规则文件、systemd 服务
  /etc/sysctl.d/95-vps-pilot-exit.conf
  /etc/sysctl.d/90-vps-pilot-exit.conf
  /etc/vps-pilot/exit-fingerprint.nft
  /etc/systemd/system/vps-pilot-exit-fingerprint.service
  # relay-landing：中转机转发（relay-forward）、落地机放行名单（landing-allow-relay）
  /etc/vps-pilot/relay.nft
  /etc/vps-pilot/relay-exits
  /etc/systemd/system/vps-pilot-relay.service
  /etc/sysctl.d/90-vps-pilot-forward.conf
  /etc/vps-pilot/landing-allow.nft
  /etc/systemd/system/vps-pilot-landing-allow.service
  # common/cdn-allow：CDN 回源端口只放行 Cloudflare 网段
  /etc/vps-pilot/cdn-allow.nft
  /etc/systemd/system/vps-pilot-cdn-allow.service
  # single-3xui/harden-3xui-service：3x-ui 服务的 systemd drop-in（自动重启 / OOM 保护 / 句柄上限）
  /etc/systemd/system/x-ui.service.d/90-vps-pilot.conf
  # single-3xui/hy2-port-hopping：Hysteria2 UDP 端口跳跃
  /etc/vps-pilot/hy2-hop.nft
  /etc/systemd/system/vps-pilot-hy2-hop.service
  # sshd-harden 的加固配置：删除后恢复密码登录。
  # 注意：不删公钥（authorized_keys）和 ssh-port 改过的端口（00-vps-pilot-port.conf、
  # ssh.socket drop-in），否则 reset 后可能失联。
  /etc/ssh/sshd_config.d/01-vps-pilot.conf
  # ssh-port：fail2ban 的 sshd 端口 jail（只影响 fail2ban 监控哪个端口，不影响 SSH 连通性；
  # 启用 sshd jail 的 90-vps-pilot-sshd.local 也在上面一行，一起删掉）
  /etc/fail2ban/jail.d/vps-pilot-sshd-port.local
)

# ssh-key 写的 drop-in（厂商镜像关闭了公钥登录时本工具写的）。
# 不放在 OUR_FILES 里：只有在确认还有密码登录（删掉不会失联）时才删，否则保留并提示。
RESET_PUBKEY_CONF=/etc/ssh/sshd_config.d/00-vps-pilot-pubkey.conf

# 读基线 inventory.env 里的 FACT_INV_<键>（不 source，只按行解析）；没有记录时输出空
reset__inv() {
  local key="FACT_INV_$1" line
  [[ -f "${BASELINE_DIR}/inventory.env" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "${key}="* ]]; then
      printf '%s' "${line#*=}"
      return 0
    fi
  done <"${BASELINE_DIR}/inventory.env"
}

reset__xui_present() {
  [[ -e /usr/local/x-ui || -e /etc/x-ui || -f /etc/systemd/system/x-ui.service ]]
}

# 需要由本工具卸载的 3x-ui：存在，并且（有本工具的安装标记，或基线盘点时不是原来就有）。
# 标记在 /var/lib/vps-pilot 里，要在 apply 最后删除该目录之前判断。
reset__xui_ours() {
  reset__xui_present || return 1
  [[ -f ${VP_STATE_DIR}/xui-installed || "$(reset__inv 3XUI)" != "1" ]]
}

# 3x-ui 是原来就有的（保留）：证书目录里的证书可能还被它的入站引用，面板不可用时保留证书目录（RESET_KEEP_CERTS=1）
RESET_KEEP_CERTS=0
RESET_XUI_BIN=/usr/local/x-ui/x-ui

reset__our_files_present() {
  local f
  for f in ${OUR_FILES[@]+"${OUR_FILES[@]}"} /swapfile-vps-pilot /var/lib/vps-pilot; do
    [[ -e "$f" ]] && return 0
  done
  if [[ "$RESET_KEEP_CERTS" != "1" ]]; then
    for f in "$RESET_HY2_DIR" "$RESET_CDN_DIR"; do
      [[ -e "$f" ]] && return 0
    done
  fi
  for f in "${RESET_UNIT_DIR}"/vps-pilot-rollback-*.timer "${RESET_UNIT_DIR}"/vps-pilot-rollback-*.service; do
    [[ -e "$f" ]] && return 0
  done
  return 1
}

# CDN 证书目录里的主机名（<主机名>.crt），每行一个；要在删除目录之前取，用于提示 DNS 记录
reset__cdn_hosts() {
  local f
  for f in "$RESET_CDN_DIR"/*.crt; do
    if [[ -e "$f" ]]; then
      f="${f##*/}"
      printf '%s\n' "${f%.crt}"
    fi
  done
}

# 面板 API（reset 没有方案密钥，端口和路径从 x-ui setting -show 读，Token 用专用名称现取；Token 走 0600 头文件，不进命令行）
RESET_PANEL_BASE=""
RESET_PANEL_TOKEN=""

reset__panel_init() {
  local show port base
  show="$("$RESET_XUI_BIN" setting -show true </dev/null 2>/dev/null)" || return 1
  port="$(awk '$1 == "port:" && !f {print $2; f = 1}' <<<"$show")"
  base="$(awk '$1 == "webBasePath:" && !f {print $2; f = 1}' <<<"$show")"
  base="${base#/}"
  base="${base%/}"
  [[ "$port" =~ ^[0-9]+$ ]] || return 1
  RESET_PANEL_TOKEN="$("$RESET_XUI_BIN" setting -getApiToken -tokenName vps-pilot </dev/null 2>/dev/null |
    awk '/^apiToken:/ && !f {print $2; f = 1}')"
  [[ -n "$RESET_PANEL_TOKEN" ]] || return 1
  RESET_PANEL_BASE="http://127.0.0.1:${port}/${base}/panel/api"
}

# reset__panel_api <METHOD> <path>
reset__panel_api() {
  local hdr rc=0
  hdr="$(mktemp)"
  chmod 600 "$hdr"
  printf 'Authorization: Bearer %s\n' "$RESET_PANEL_TOKEN" >"$hdr"
  curl -fsS --max-time 20 -X "$1" -H "@${hdr}" "${RESET_PANEL_BASE}${2}" </dev/null || rc=$?
  rm -f "$hdr"
  return "$rc"
}

# 删除面板里本工具创建的入站（tag 以 vps-pilot- 开头：Reality、hy2、cdn）。成功返回 0，面板不可用 / 删除失败返回 1。
reset__delete_our_inbounds() {
  local list ids id
  reset__panel_init || return 1
  list="$(reset__panel_api GET /inbounds/list)" || return 1
  ids="$(jq -r '.obj[]? | select((.tag // "") | startswith("vps-pilot-")) | .id' <<<"$list")" || return 1
  while IFS= read -r id; do
    if [[ -n "$id" ]]; then
      vp_log "删除面板里本工具创建的入站 #${id}"
      reset__panel_api POST "/inbounds/del/${id}" >/dev/null || return 1
    fi
  done <<<"$ids"
}

# 证书目录（Hysteria2 自签、CDN Origin CA）：3x-ui 由本工具卸载时随之消失，直接删；
# 3x-ui 是原来就有的则先通过面板 API 删除本工具的入站（否则 xray 会引用已删除的证书文件），面板不可用时保留目录并警告。
reset__cert_dirs() {
  [[ -e "$RESET_HY2_DIR" || -e "$RESET_CDN_DIR" ]] || return 0
  if reset__xui_present && [[ -x "$RESET_XUI_BIN" ]]; then
    if ! reset__delete_our_inbounds; then
      RESET_KEEP_CERTS=1
      vp_warn "3x-ui 面板不可用或删除入站失败：保留证书目录 ${RESET_HY2_DIR}、${RESET_CDN_DIR}（入站可能还在使用）。面板恢复后重新执行 reset，或到面板里手动删除 vps-pilot-* 入站再删除这两个目录"
      return 0
    fi
  fi
  rm -rf "$RESET_HY2_DIR" "$RESET_CDN_DIR"
}

reset__uninstall_xui() {
  vp_log "卸载 3x-ui"
  systemctl disable --now x-ui >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/x-ui.service /usr/bin/x-ui
  rm -rf /usr/local/x-ui /etc/x-ui /var/log/x-ui
  # 3x-ui 自带的 fail2ban jail 和过滤器
  rm -f /etc/fail2ban/jail.d/3x-ipl.conf /etc/fail2ban/filter.d/3x-ipl.conf /etc/fail2ban/action.d/3x-ipl.conf
  systemctl daemon-reload
}

# 读基线 sysctl.txt（sysctl -a 的输出）里某个键的归一化值（多空白/制表符压缩成单空格）；没有记录时输出空
reset__baseline_sysctl_norm() {
  local key="$1" line raw=""
  [[ -f "${BASELINE_DIR}/sysctl.txt" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "${key} ="* || "$line" == "${key}="* ]]; then
      raw="${line#*=}"
      awk '{$1=$1; print}' <<<"$raw"
      return 0
    fi
  done <"${BASELINE_DIR}/sysctl.txt"
}

# 撤销 common/exit-fingerprint：停止并禁用服务、删除表，4 个 sysctl 键恢复为基线原值（缺失时用合理默认值）。文件由 OUR_FILES 统一删除。
reset__exit_fingerprint() {
  local unit=vps-pilot-exit-fingerprint
  if [[ -e "${RESET_UNIT_DIR}/${unit}.service" ]]; then
    vp_log "撤销出口指纹：停止服务、删除 nftables 表、恢复 TCP 指纹相关 sysctl"
  fi
  # 无论 unit 文件在不在都停：文件可能已被删，但服务还在跑（表还在，开机还会加载）
  systemctl disable --now "$unit" >/dev/null 2>&1 || true
  reset__nft_delete inet vps_pilot_exit || vp_fail E_RESET_NFT "$RESET_NFT_ERR"
  if [[ -f "${BASELINE_DIR}/sysctl.txt" ]]; then
    local key def val
    local -a keys=(
      "net.ipv4.tcp_timestamps|1"
      "net.ipv4.tcp_window_scaling|1"
      "net.core.rmem_max|212992"
      "net.ipv4.tcp_rmem|4096 131072 6291456"
    )
    local item
    for item in "${keys[@]}"; do
      key="${item%%|*}"
      def="${item#*|}"
      val="$(reset__baseline_sysctl_norm "$key")"
      val="${val:-$def}"
      sysctl -w "${key}=${val}" >/dev/null 2>&1 ||
        vp_warn "${key} 恢复为基线值（${val}）失败，请手动检查"
    done
  fi
}

# 读基线 sysctl.txt（sysctl -a 的输出，形如 "net.ipv4.ip_forward = 0"）里某个键的值；没有记录时输出空
reset__baseline_sysctl() {
  local key="$1" line
  [[ -f "${BASELINE_DIR}/sysctl.txt" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "${key} = "* ]]; then
      printf '%s' "${line#"${key} = "}"
      return 0
    fi
  done <"${BASELINE_DIR}/sysctl.txt"
}

# 删除 relay-forward 为转发加的 ufw route 规则（记录在 fw-route-allow：每行 "IP 端口 协议"）。
# iptables（Docker）方式的规则由 vps-pilot-relay 服务的 ExecStop 删除。必须在删除 /var/lib/vps-pilot 之前完成。
# 删掉的条目记在 RESET_FW_RULES 里，verify 时确认真的没了。
RESET_FW_RULES=""

# 记一条“本次删掉的 ufw 规则”：
#   route <ip> <port> <proto>   转发放行规则
#   allow <port> <proto>        对任意来源的端口放行
#   from  <cidr> <port>         只放行某个网段的端口
reset__fw_rule_record() {
  RESET_FW_RULES+="$*"$'\n'
}

reset__fw_route() {
  local f="${VP_STATE_DIR}/fw-route-allow" ip port proto
  [[ -f "$f" ]] || return 0
  vp_have ufw || return 0
  while read -r ip port proto || [[ -n "${ip:-}" ]]; do
    if [[ "$ip" =~ ^[0-9.]+$ && "$port" =~ ^[0-9]+$ && "$proto" =~ ^(tcp|udp)$ ]]; then
      fw_delete_route_allow "$ip" "$port" "$proto"
      reset__fw_rule_record "route ${ip} ${port} ${proto}"
    fi
  done <"$f"
}

# 把删过的条目记到基线目录旁边（/var/lib/vps-pilot 会被删掉，verify 要靠它确认规则真的没了）。
# 路径可覆盖（测试用），默认在基线目录的上一级。
RESET_FW_RULES_KEEP=""
reset__fw_rules_keep() {
  local dir f
  if [[ -z "$RESET_FW_RULES_KEEP" ]]; then
    dir="$(dirname "${BASELINE_DIR}")"
    f="${dir}/fw-rules.txt"
  else
    f="$RESET_FW_RULES_KEEP"
  fi
  # 从来没有过条目时不建文件（不往机器上乱写东西）
  if [[ -n "$RESET_FW_RULES" || -f "$f" ]]; then
    if ! mkdir -p "$(dirname "$f")" 2>/dev/null; then
      vp_warn "无法创建记录目录（$(dirname "$f")），本次删掉的 ufw 规则无法在 verify 里复查"
      return 0
    fi
    # 追加而不是覆盖：上一轮没确认完的条目要留着继续查
    if ! { [[ -f "$f" ]] && cat "$f"; printf '%s' "$RESET_FW_RULES"; } 2>/dev/null |
      sort -u >"${f}.tmp" 2>/dev/null; then
      rm -f "${f}.tmp" 2>/dev/null
      vp_warn "无法写入记录文件 ${f}（本次删掉的 ufw 规则无法在 verify 里复查）"
      return 0
    fi
    if ! mv -f "${f}.tmp" "$f" 2>/dev/null; then
      rm -f "${f}.tmp" 2>/dev/null
      vp_warn "无法写入记录文件 ${f}（本次删掉的 ufw 规则无法在 verify 里复查）"
    fi
  fi
  return 0
}

# 记录用完了就删掉：否则下次 reset 会按上一轮的旧条目检查
# （用户后来自己加了同样的规则时会被误报成“还有残留”）
reset__fw_rules_forget() {
  local dir f
  if [[ -z "$RESET_FW_RULES_KEEP" ]]; then
    dir="$(dirname "${BASELINE_DIR}")"
    f="${dir}/fw-rules.txt"
  else
    f="$RESET_FW_RULES_KEEP"
  fi
  rm -f "$f"
  RESET_FW_RULES=""
  return 0
}

# 读回删过的条目（文件优先，其次进程内的变量；单独跑 verify 时也能查）
reset__fw_rules_entries() {
  local dir f
  if [[ -z "$RESET_FW_RULES_KEEP" ]]; then
    dir="$(dirname "${BASELINE_DIR}")"
    f="${dir}/fw-rules.txt"
  else
    f="$RESET_FW_RULES_KEEP"
  fi
  if [[ -f "$f" ]]; then
    cat "$f"
    return 0
  fi
  printf '%s' "$RESET_FW_RULES"
}

# 删除 nftables 表：表本来就不存在不算失败；删不掉（表还在）返回 1，原因写进 RESET_NFT_ERR
RESET_NFT_ERR=""
reset__nft_delete() {
  local family="$1" table="$2" out=""
  vp_have nft || return 0
  if ! out="$(nft delete table "$family" "$table" 2>&1 </dev/null)"; then
    # 删除报错时再看一次：表还在就是没删掉（不能当成成功）
    if nft list table "$family" "$table" >/dev/null 2>&1 </dev/null; then
      RESET_NFT_ERR="nftables 表 ${family} ${table} 删除失败：${out}"
      return 1
    fi
  fi
  return 0
}

# iptables FORWARD 链里本工具的放行规则带这个注释标记
RESET_IPT_TAG=vps-pilot-relay

# 清掉 FORWARD 链里带本工具标记的放行规则：服务正常停掉时由 unit 的 ExecStop 删除，
# 服务文件已经不在时残留的规则要在这里清掉
reset__ipt_forward_clean() {
  local rules rule failed=0
  command -v iptables >/dev/null 2>&1 || return 0
  rules="$(iptables -S FORWARD 2>/dev/null </dev/null | grep -F -- "${RESET_IPT_TAG}" || true)"
  [[ -n "$rules" ]] || return 0
  while IFS= read -r rule; do
    [[ -n "$rule" ]] || continue
    rule="${rule//\"/}" # 老版本 iptables -S 的注释带引号
    rule="${rule/-A /-D }"
    # shellcheck disable=SC2086  # 规则参数需要按空格拆开
    if ! iptables $rule </dev/null >/dev/null 2>&1; then
      failed=$((failed + 1))
    fi
  done <<<"$rules"
  if ((failed > 0)); then
    vp_warn "有 ${failed} 条带 ${RESET_IPT_TAG} 标记的 FORWARD 规则删除失败，请手动检查 iptables -S FORWARD"
  fi
  return 0
}

# FORWARD 链里是否还有带本工具标记的放行规则（verify 用）
reset__ipt_forward_left() {
  command -v iptables >/dev/null 2>&1 || return 0
  iptables -S FORWARD 2>/dev/null </dev/null | grep -F -- "${RESET_IPT_TAG}" >/dev/null
}

# 残留的 nftables 表（表还在 = 还没还原干净）
reset__nft_tables_present() {
  local family table
  vp_have nft || return 1
  for table in "ip vps_pilot_relay" "inet vps_pilot_landing" "inet vps_pilot_cdn" "inet vps_pilot_exit" "inet vps_pilot_hy2_hop"; do
    family="${table%% *}"
    if nft list table "$family" "${table#* }" >/dev/null 2>&1 </dev/null; then
      return 0
    fi
  done
  return 1
}

# 残留的服务（还在运行或还开机自启 = 还没还原干净）
reset__units_active() {
  local unit
  for unit in vps-pilot-relay vps-pilot-landing-allow vps-pilot-cdn-allow vps-pilot-exit-fingerprint vps-pilot-hy2-hop; do
    if systemctl is-active --quiet "$unit" >/dev/null 2>&1; then
      return 0
    fi
    if systemctl is-enabled --quiet "$unit" >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

# 删掉 ssh-key 写的 drop-in（厂商镜像关闭了公钥登录时本工具写的）。
# 只在它本来就是多余的时候才删：把文件移开后 sshd 的生效配置里公钥登录仍然成立 → 删掉不影响任何登录途径。
# 否则（这个 drop-in 是公钥登录的唯一保障）保留并提示：删掉可能让人和工具都再也进不去。
RESET_PUBKEY_REMOVED=0
reset__pubkey_dropin() {
  local eff bak
  [[ -e "$RESET_PUBKEY_CONF" ]] || return 0
  bak="${RESET_PUBKEY_CONF}.vps-pilot-reset"
  # 改名而不是删除：判断期间文件始终在盘上（中途断线也不会留下“文件没了”的状态）
  if ! mv "$RESET_PUBKEY_CONF" "$bak" 2>/dev/null; then
    vp_warn "无法临时移走 ${RESET_PUBKEY_CONF}，保持原样（不影响登录）"
    return 0
  fi
  eff="$(sshd -T 2>/dev/null </dev/null || true)"
  if grep -Fx 'pubkeyauthentication yes' <<<"$eff" >/dev/null; then
    rm -f "$bak"
    RESET_PUBKEY_REMOVED=1
    vp_log "已删除打开公钥登录的 sshd 配置（公钥登录本来就允许，删掉不影响登录方式）"
    return 0
  fi
  # 删掉就不成立了：改回去并提示
  mv "$bak" "$RESET_PUBKEY_CONF" 2>/dev/null || true
  vp_warn "删掉 ${RESET_PUBKEY_CONF} 后公钥登录就不成立了，已保留该文件；确认能用密码登录后可以手动删除"
  return 0
}

# 撤销 relay-landing 的转发 / 放行：停止并禁用三个服务、删除三张 nft 表，ip_forward 恢复为基线值。
# 文件由 OUR_FILES 统一删除；只处理本工具创建的服务、表和 sysctl 文件。
reset__relay_landing() {
  local unit
  reset__fw_route
  for unit in vps-pilot-relay vps-pilot-landing-allow vps-pilot-cdn-allow vps-pilot-hy2-hop; do
    if [[ -e "${RESET_UNIT_DIR}/${unit}.service" ]]; then
      vp_log "撤销 ${unit}：停止并禁用服务"
    fi
    # 无论 unit 文件在不在都要停：文件可能已被删，但服务还在跑（表还在，开机还会加载）
    systemctl disable --now "$unit" >/dev/null 2>&1 || true
  done
  # 停服务后清掉可能残留的 iptables FORWARD 放行规则（服务文件不在时 ExecStop 不会执行）
  reset__ipt_forward_clean
  if vp_have nft; then
    reset__nft_delete ip vps_pilot_relay || vp_fail E_RESET_NFT "$RESET_NFT_ERR"
    reset__nft_delete inet vps_pilot_landing || vp_fail E_RESET_NFT "$RESET_NFT_ERR"
    reset__nft_delete inet vps_pilot_cdn || vp_fail E_RESET_NFT "$RESET_NFT_ERR"
    reset__nft_delete inet vps_pilot_hy2_hop || vp_fail E_RESET_NFT "$RESET_NFT_ERR"
  fi
  # 内核参数：只要基线里有记录就恢复（不依赖本工具的 sysctl 文件还在不在）
  local base
  base="$(reset__baseline_sysctl net.ipv4.ip_forward)"
  if [[ "$base" =~ ^[01]$ ]]; then
    vp_log "ip_forward 恢复为基线值 ${base}"
    sysctl -w "net.ipv4.ip_forward=${base}" >/dev/null 2>&1 ||
      vp_warn "ip_forward 恢复为基线值失败，请手动检查：sysctl -w net.ipv4.ip_forward=${base}"
  elif [[ -e "$RESET_FORWARD_SYSCTL" ]]; then
    vp_warn "基线里没有 ip_forward 的记录，保持当前值（如不需要转发可手动关闭：sysctl -w net.ipv4.ip_forward=0）"
  fi
}

reset__swap() {
  if [[ -f /swapfile-vps-pilot ]]; then
    vp_log "关闭并删除 swap"
    swapoff /swapfile-vps-pilot 2>/dev/null || true
    rm -f /swapfile-vps-pilot
  fi
  sed -i '\|^/swapfile-vps-pilot |d' /etc/fstab
}

reset__auto_upgrades() {
  # 基线里没有这个文件，说明是本工具写的
  if [[ -f "${BASELINE_DIR}/etc.tar.gz" ]] &&
    ! tar -tzf "${BASELINE_DIR}/etc.tar.gz" etc/apt/apt.conf.d/20auto-upgrades >/dev/null 2>&1; then
    rm -f /etc/apt/apt.conf.d/20auto-upgrades
  fi
}

reset__timezone() {
  local tz
  tz="$(cat "${BASELINE_DIR}/timezone.txt" 2>/dev/null || true)"
  if [[ -n "$tz" && -f "/usr/share/zoneinfo/${tz}" ]]; then
    timedatectl set-timezone "$tz" 2>/dev/null || ln -sf "/usr/share/zoneinfo/${tz}" /etc/localtime
  fi
}

# 删除 add-inbound 记录的节点端口放行规则（ufw delete 只删完全相同的规则；不论 ufw 是否开启、走哪个分支都要处理）。
# 必须在删除 /var/lib/vps-pilot 之前完成。
reset__fw_inbound() {
  local f="${VP_STATE_DIR}/fw-inbound-port" port
  [[ -f "$f" ]] || return 0
  while IFS= read -r port || [[ -n "$port" ]]; do
    if [[ "$port" =~ ^[0-9]+$ ]]; then
      fw_delete_allow_tcp "$port"
      reset__fw_rule_record "allow ${port} tcp"
    fi
  done <"$f"
}

# 删除 add-hysteria2 记录的 UDP 端口放行规则（规则同 reset__fw_inbound）。
reset__fw_inbound_udp() {
  local f="${VP_STATE_DIR}/fw-inbound-udp-port" port
  [[ -f "$f" ]] || return 0
  while IFS= read -r port || [[ -n "$port" ]]; do
    if [[ "$port" =~ ^[0-9]+$ ]]; then
      fw_delete_allow_udp "$port"
      reset__fw_rule_record "allow ${port} udp"
    fi
  done <"$f"
}

# 删除 hy2-port-hopping / relay-forward 记录的 UDP 端口跳跃段放行规则。
reset__fw_inbound_udp_range() {
  local f="${VP_STATE_DIR}/fw-inbound-udp-range" range
  [[ -f "$f" ]] || return 0
  while IFS= read -r range || [[ -n "$range" ]]; do
    if [[ "$range" =~ ^[0-9]+-[0-9]+$ ]]; then
      fw_delete_allow_udp_range "$range"
      reset__fw_rule_record "range ${range}"
    fi
  done <"$f"
}

# 删除 common/cdn-allow 记录的“来自 Cloudflare 网段”的放行规则（每行：端口 网段）。
reset__fw_cdn() {
  local f="${VP_STATE_DIR}/fw-cdn-rules" port cidr
  [[ -f "$f" ]] || return 0
  while read -r port cidr || [[ -n "${port:-}" ]]; do
    if [[ "$port" =~ ^[0-9]+$ && "${cidr:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]+$ ]]; then
      fw_delete_allow_from_tcp "$cidr" "$port"
      reset__fw_rule_record "from ${cidr} ${port}"
    fi
  done <"$f"
}

reset__firewall() {
  command -v ufw >/dev/null 2>&1 || return 0
  reset__fw_inbound
  reset__fw_inbound_udp
  reset__fw_inbound_udp_range
  reset__fw_cdn
  if [[ "$(reset__inv UFW)" == "active" ]]; then
    vp_log "防火墙原本就是开启的，保留；本工具为节点端口加的放行规则已删除"
  elif grep -E 'inactive|not installed' "${BASELINE_DIR}/ufw.txt" >/dev/null 2>&1; then
    # 现状模式（有 inventory.env）：只有本工具开启过防火墙才清空规则，否则保留用户原有的 ufw 规则
    if [[ -f "${BASELINE_DIR}/inventory.env" && ! -f "${VP_STATE_DIR}/firewall-enabled-by-us" ]]; then
      vp_log "防火墙不是本工具开启的，保留原有规则"
    else
      vp_log "关闭防火墙并清空规则（基线中防火墙是关闭的）"
      ufw --force reset >/dev/null 2>&1 || true
      ufw --force disable >/dev/null 2>&1 || true
    fi
  fi
  systemctl stop 'vps-pilot-rollback-*.timer' >/dev/null 2>&1 || true
}

reset__rollback_units() {
  local f base
  systemctl stop 'vps-pilot-rollback-*.timer' >/dev/null 2>&1 || true
  for f in "${RESET_UNIT_DIR}"/vps-pilot-rollback-*.timer; do
    if [[ -e "$f" ]]; then
      base="${f##*/}"
      systemctl disable --now "$base" >/dev/null 2>&1 || true
      systemctl clean --what=state "$base" >/dev/null 2>&1 || true
      rm -f "$f"
    fi
  done
  rm -f "${RESET_UNIT_DIR}"/timers.target.wants/vps-pilot-rollback-*.timer
  for f in "${RESET_UNIT_DIR}"/vps-pilot-rollback-*.service; do
    if [[ -e "$f" ]]; then
      base="${f##*/}"
      systemctl stop "$base" >/dev/null 2>&1 || true
      systemctl reset-failed "$base" >/dev/null 2>&1 || true
      rm -f "$f"
    fi
  done
  rm -rf "${VP_STATE_DIR}/rollback"
}

# 本工具可能安装的软件包。只卸载其中“基线里没有”的，避免误删系统升级带进来的依赖。
OUR_PACKAGES=(curl ca-certificates openssl tar socat cron tzdata jq iproute2 procps
  systemd-timesyncd unattended-upgrades fail2ban python3-systemd ufw nftables conntrack)

reset__purge_new_packages() {
  [[ "${IN_PURGE_PACKAGES:-true}" == "true" && -s "${BASELINE_DIR}/packages.txt" ]] || return 0
  local p purge=()
  for p in ${OUR_PACKAGES[@]+"${OUR_PACKAGES[@]}"}; do
    if pkg_installed "$p" && ! grep -Fx "$p" "${BASELINE_DIR}/packages.txt" >/dev/null; then
      purge+=("$p")
    fi
  done
  if ((${#purge[@]} > 0)); then
    vp_log "卸载基线之后由本工具安装的软件包：${purge[*]}"
    apt-get "${VP_APT_OPTS[@]}" -y purge ${purge[@]+"${purge[@]}"} || vp_warn "部分软件包卸载失败"
  fi
}

step_check() {
  # 残留的表 / 服务 / FORWARD 规则也算“没还原”：必须走 apply 去清理。
  # 否则“已满足”短路会只跑 verify —— 旧版 reset 留下的残留（表还在、服务还在跑）永远清不掉。
  ! reset__xui_ours && ! reset__our_files_present &&
    ! reset__nft_tables_present && ! reset__units_active && ! reset__ipt_forward_left
}

step_apply() {
  [[ -f "${BASELINE_DIR}/complete" ]] || vp_warn "没有找到基线记录，只做基本清理"
  local had_harden=0 had_f2b=0 cdn_hosts host
  # 先取 CDN 域名（卸载 3x-ui 会连证书目录一起删掉）
  cdn_hosts="$(reset__cdn_hosts)"
  if reset__xui_ours; then
    reset__uninstall_xui
    had_f2b=1 # 删除了 3x-ui 的 fail2ban jail，需要重启 fail2ban
  elif reset__xui_present; then
    vp_log "3x-ui 在基线时就已存在，保留不卸载"
  fi
  local web docker
  web="$(reset__inv WEB)"
  docker="$(reset__inv DOCKER)"
  if [[ -n "$web" || "$docker" == "1" ]]; then
    vp_log "保留原有服务：web=${web:-无} docker=${docker:-0}（本工具不会停止或卸载它们）"
  fi
  reset__firewall
  reset__rollback_units
  reset__cert_dirs
  reset__swap
  reset__exit_fingerprint
  reset__relay_landing
  if [[ -e /etc/fail2ban/jail.d/90-vps-pilot-sshd.local || -e /etc/fail2ban/jail.d/vps-pilot-sshd-port.local ]]; then
    had_f2b=1
  fi
  if [[ -e /etc/ssh/sshd_config.d/01-vps-pilot.conf ]]; then
    had_harden=1
  fi
  rm -f ${OUR_FILES[@]+"${OUR_FILES[@]}"}
  # 厂商镜像关了公钥登录时本工具写的 drop-in：只有它多余的时候才删（删了会失联）
  reset__pubkey_dropin
  # 记录本次删过的 ufw 规则（verify 靠它确认真的没了）
  reset__fw_rules_keep
  # 老版本 reset 删过 unit 文件时可能留下悬空的 .wants 软链（开机时报 Unit not found）
  for unit in vps-pilot-relay vps-pilot-landing-allow vps-pilot-cdn-allow vps-pilot-exit-fingerprint vps-pilot-hy2-hop; do
    rm -f "/etc/systemd/system/multi-user.target.wants/${unit}.service" 2>/dev/null || true
  done
  rmdir /etc/vps-pilot 2>/dev/null || true
  systemctl daemon-reload >/dev/null 2>&1 || true
  if ((had_harden == 1 || RESET_PUBKEY_REMOVED == 1)); then
    if ((had_harden == 1)); then
      vp_log "已删除 SSH 加固配置，重载 sshd 以恢复密码登录"
    else
      vp_log "已删除打开公钥登录的 sshd 配置，重载 sshd"
    fi
    os_ssh_reload_config || vp_warn "sshd 重载失败，密码登录可能还没有恢复"
  fi
  reset__auto_upgrades
  sysctl --system >/dev/null 2>&1 || true
  systemctl restart systemd-journald >/dev/null 2>&1 || true
  # 只有删除了本工具的 jail 配置才重启；原有 fail2ban 不动
  if ((had_f2b == 1)) && systemctl is-active --quiet fail2ban; then
    systemctl restart fail2ban >/dev/null 2>&1 || true
  fi
  reset__timezone
  reset__purge_new_packages
  rm -rf /var/lib/vps-pilot
  # Cloudflare 上的 DNS 记录是本地动作创建的，reset 在 VPS 上删不了
  while IFS= read -r host; do
    if [[ -n "$host" ]]; then
      vp_warn "Cloudflare 上 ${host} 的 DNS 记录不会自动删除：请到 Cloudflare 控制台（该域名 → DNS）手动删除这条 A 记录；Origin CA 证书也可在 SSL/TLS → Origin Server 里吊销"
    fi
  done <<<"$cdn_hosts"
}

step_verify() {
  local family table unit
  if reset__xui_ours; then
    vp_fail E_RESET_XUI "3x-ui 没有卸载干净"
  fi
  if reset__our_files_present; then
    vp_fail E_RESET_FILES "仍有本工具写入的文件残留"
  fi
  # nftables 表：中转转发、落地放行、CDN 放行、出口指纹，四张都要真的删掉
  for table in "ip vps_pilot_relay" "inet vps_pilot_landing" "inet vps_pilot_cdn" "inet vps_pilot_exit" "inet vps_pilot_hy2_hop"; do
    family="${table%% *}"
    if vp_have nft && nft list table "$family" "${table#* }" >/dev/null 2>&1 </dev/null; then
      vp_fail E_RESET_NFT "nftables 表 ${table} 仍然存在（删除失败，或服务还在重新加载）"
    fi
  done
  # 服务：不能还在跑，也不能还开机自启（否则重启机器表又回来了）
  for unit in vps-pilot-relay vps-pilot-landing-allow vps-pilot-cdn-allow vps-pilot-exit-fingerprint vps-pilot-hy2-hop; do
    if systemctl is-active --quiet "$unit" >/dev/null 2>&1; then
      vp_fail E_RESET_UNIT "服务 ${unit} 还在运行"
    fi
    if systemctl is-enabled --quiet "$unit" >/dev/null 2>&1; then
      vp_fail E_RESET_UNIT "服务 ${unit} 还处于开机自启状态"
    fi
  done
  # FORWARD 链里带本工具标记的放行规则必须清掉
  if reset__ipt_forward_left; then
    vp_fail E_RESET_FWD "iptables FORWARD 链里还有带 ${RESET_IPT_TAG} 标记的放行规则"
  fi
  # 本次删掉的 ufw 规则必须真的没了（转发放行、节点端口放行、CDN 网段放行）
  local kind a b c
  while read -r kind a b c || [[ -n "${kind:-}" ]]; do
    case "$kind" in
      route)
        if fw_route_allows "$a" "$b" "$c"; then
          vp_fail E_RESET_FWD "ufw 里还有到 ${a}:${b}/${c} 的转发放行规则"
        fi
        ;;
      allow)
        if [[ "$b" == "udp" ]]; then
          if fw_allows_udp_anywhere "$a"; then
            vp_fail E_RESET_FWD "ufw 里还有 ${a}/${b} 的端口放行规则"
          fi
        else
          if fw_allows_tcp_anywhere "$a"; then
            vp_fail E_RESET_FWD "ufw 里还有 ${a}/${b} 的端口放行规则"
          fi
        fi
        ;;
      from)
        if fw_allows_from_tcp "$a" "$b"; then
          vp_fail E_RESET_FWD "ufw 里还有从 ${a} 到 ${b}/tcp 的放行规则"
        fi
        ;;
      range)
        if fw_allows_udp_range_anywhere "$a"; then
          vp_fail E_RESET_FWD "ufw 里还有 ${a}/udp 的端口跳跃放行规则"
        fi
        ;;
    esac
  done <<<"$(reset__fw_rules_entries)"
  # 内核参数：恢复成基线值（基线里确实记了该键才校验，避免缺失行误报）
  local fw_now fw_base efp_key efp_want efp_now
  fw_now="$(sysctl -n net.ipv4.ip_forward 2>/dev/null </dev/null || true)"
  fw_base="$(reset__baseline_sysctl net.ipv4.ip_forward)"
  if [[ "$fw_now" == "1" && "$fw_base" == "0" ]]; then
    vp_fail E_RESET_FILES "net.ipv4.ip_forward 没有恢复：当前 1，基线 0"
  fi
  for efp_key in net.ipv4.tcp_timestamps net.ipv4.tcp_window_scaling net.core.rmem_max net.ipv4.tcp_rmem; do
    efp_want="$(reset__baseline_sysctl_norm "$efp_key")"
    if [[ -n "$efp_want" ]]; then
      efp_now="$(sysctl -n "$efp_key" 2>/dev/null </dev/null | awk '{$1=$1; print}' || true)"
      if [[ "$efp_now" != "$efp_want" ]]; then
        vp_fail E_RESET_FILES "${efp_key} 没有恢复：当前 ${efp_now}，基线 ${efp_want}"
      fi
    fi
  done
  # 记录用完了：删掉记录文件（否则下次会按旧条目误报残留）
  reset__fw_rules_forget
  vp_fact reset_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
