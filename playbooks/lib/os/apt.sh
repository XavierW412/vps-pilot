# shellcheck shell=bash
# 系统适配层：apt 系（Ubuntu / Debian）。
#
# 只包装“在不同发行版上确实不一样”的操作：包管理和防火墙。
# systemctl、curl、sysctl 等通用命令在步骤里直接写，不要包装。
# 新增系统族时，新建 lib/os/<family>.sh 并实现同名函数。

export DEBIAN_FRONTEND=noninteractive
# 22.04 起自带 needrestart，装包后会弹交互界面；这两个变量让它自动处理且不阻塞。
export NEEDRESTART_MODE=a
export NEEDRESTART_SUSPEND=1

# 新开机时 unattended-upgrades 常常占着 dpkg 锁，让 apt 自己等锁（apt >= 1.9.11）。
VP_APT_OPTS=(
  -o DPkg::Lock::Timeout=600
  -o Dpkg::Options::=--force-confdef
  -o Dpkg::Options::=--force-confold
  -q
)

pkg__apt_update() {
  apt-get "${VP_APT_OPTS[@]}" update
}

# pkg_update：刷新软件源索引（带重试）。
pkg_update() {
  if ! vp_retry 3 10 pkg__apt_update; then
    vp_fail E_PKG_UPDATE "apt-get update 多次失败，可能是软件源不可用或网络问题"
  fi
}

# pkg_installed <包名>
pkg_installed() {
  dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep 'install ok installed' >/dev/null
}

# pkg_install <包名...>：只安装缺失的包；已安装的跳过。
pkg_install() {
  local missing=() p
  for p in "$@"; do
    pkg_installed "$p" || missing+=("$p")
  done
  if ((${#missing[@]} == 0)); then
    return 0
  fi
  vp_log "安装软件包：${missing[*]}"
  if ! vp_retry 2 5 apt-get "${VP_APT_OPTS[@]}" install -y --no-install-recommends "${missing[@]}"; then
    # 索引过期是最常见的原因，刷新后再试一次
    pkg_update
    apt-get "${VP_APT_OPTS[@]}" install -y --no-install-recommends "${missing[@]}" ||
      vp_fail E_PKG_INSTALL "安装失败：${missing[*]}"
  fi
}

# 防止 needrestart 在后续任何 apt 操作中弹出交互界面（永久生效）。
os_quiet_needrestart() {
  if [[ -d /etc/needrestart ]]; then
    mkdir -p /etc/needrestart/conf.d
    printf '%s\n' "\$nrconf{restart} = 'a';" "\$nrconf{kernelhints} = 0;" \
      >/etc/needrestart/conf.d/90-vps-pilot.conf
  fi
}

# ---------------------------------------------------------------------------
# 防火墙（ufw）
# ---------------------------------------------------------------------------

fw_ensure_installed() {
  pkg_install ufw
}

fw_is_active() {
  ufw status 2>/dev/null | grep '^Status: active' >/dev/null
}

# fw_allow_tcp <port>
fw_allow_tcp() {
  ufw allow "${1}/tcp" >/dev/null
}

# fw_allows_tcp <port>：规则里是否已放行该 TCP 端口。
fw_allows_tcp() {
  ufw status 2>/dev/null | grep -E "^${1}/tcp[[:space:]]+ALLOW" >/dev/null
}

# fw__allows_anywhere <port> <tcp|udp>：该端口是否对任意来源放行（IPv4 行，IPv6 行也接受）。
# 限定来源的规则（例如 443/tcp ALLOW 10.0.0.0/8）不算；该端口在放行规则之前出现过 DENY / REJECT 也不算。
fw__allows_anywhere() {
  ufw status 2>/dev/null | awk -v port="$1" -v proto="$2" '
    BEGIN { pre = "^" port "/" proto "([[:space:]]|$)" }
    $0 ~ pre && $0 ~ /(DENY|REJECT)/ && !allowed { blocked = 1 }
    $0 ~ pre && $0 ~ ("^" port "/" proto "([[:space:]]+\\(v6\\))?[[:space:]]+ALLOW( IN)?[[:space:]]+Anywhere") && !blocked { allowed = 1 }
    END { exit !(allowed && !blocked) }
  '
}

# fw_allows_tcp_anywhere <port>：该 TCP 端口是否对任意来源放行。
fw_allows_tcp_anywhere() {
  fw__allows_anywhere "$1" tcp
}

# fw_allow_udp <port>
fw_allow_udp() {
  ufw allow "${1}/udp" >/dev/null
}

# fw_allows_udp_anywhere <port>：该 UDP 端口是否对任意来源放行（规则同 fw_allows_tcp_anywhere）。
fw_allows_udp_anywhere() {
  fw__allows_anywhere "$1" udp
}

# fw_delete_allow_udp <port>：删除放行该 UDP 端口的规则（规则不存在也算成功）。
fw_delete_allow_udp() {
  ufw --force delete allow "${1}/udp" >/dev/null 2>&1 || true
}

# fw_allow_udp_range <start-end>：放行 UDP 端口段（ufw 语法为 start:end/udp）。
fw_allow_udp_range() {
  ufw allow "${1//-/:}/udp" >/dev/null
}

# fw_allows_udp_range_anywhere <start-end>：该 UDP 端口段是否对任意来源放行。
fw_allows_udp_range_anywhere() {
  local ufw_range="${1//-/:}"
  ufw status 2>/dev/null | awk -v r="$ufw_range" '
    BEGIN { pre = "^" r "/udp([[:space:]]|$)" }
    $0 ~ pre && $0 ~ /(DENY|REJECT)/ && !allowed { blocked = 1 }
    $0 ~ pre && $0 ~ ("^" r "/udp([[:space:]]+\\(v6\\))?[[:space:]]+ALLOW( IN)?[[:space:]]+Anywhere") && !blocked { allowed = 1 }
    END { exit !(allowed && !blocked) }
  '
}

# fw_delete_allow_udp_range <start-end>：删除放行该 UDP 端口段的规则（规则不存在也算成功）。
fw_delete_allow_udp_range() {
  ufw --force delete allow "${1//-/:}/udp" >/dev/null 2>&1 || true
}

# fw_allow_from_tcp <cidr> <port>：只放行来自该网段的 TCP 连接（例如 Cloudflare 的网段）。
fw_allow_from_tcp() {
  ufw allow from "$1" to any port "$2" proto tcp >/dev/null
}

# fw_allows_from_tcp <cidr> <port>：规则里是否已有“该网段 -> 该 TCP 端口”的放行。
fw_allows_from_tcp() {
  local cidr="${1//./\\.}"
  ufw status 2>/dev/null | grep -E "^${2}/tcp[[:space:]]+ALLOW( IN)?[[:space:]]+${cidr}([[:space:]]|\$)" >/dev/null
}

# fw_delete_allow_from_tcp <cidr> <port>：删除该规则（规则不存在也算成功）。
fw_delete_allow_from_tcp() {
  ufw --force delete allow from "$1" to any port "$2" proto tcp >/dev/null 2>&1 || true
}

# fw_enable：开启防火墙（默认拒绝入站、允许出站）。调用前必须已放行 SSH 端口并安排回滚。
fw_enable() {
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw --force enable >/dev/null
}

fw_disable_cmd() {
  printf '%s\n' "$(command -v ufw) --force disable"
}

# fw_allow_cmd <port>：输出“放行该 TCP 端口”的完整命令行（给回滚脚本用）。
fw_allow_cmd() {
  printf '%s\n' "$(command -v ufw) allow ${1}/tcp"
}

# fw_delete_allow_tcp <port>：删除放行该 TCP 端口的规则（规则不存在也算成功）。
fw_delete_allow_tcp() {
  ufw --force delete allow "${1}/tcp" >/dev/null 2>&1 || true
}

# fw_route_allow <目标 IP> <端口> <tcp|udp>：放行转发到该目标的流量（ufw route，给中转机用）。
fw_route_allow() {
  ufw route allow proto "$3" to "$1" port "$2" >/dev/null
}

# fw_route_allows <目标 IP> <端口> <tcp|udp>：ufw 里是否已有这条转发放行规则。
fw_route_allows() {
  local ip="${1//./\\.}"
  ufw status 2>/dev/null | grep -E "^${ip}[[:space:]]+${2}/${3}[[:space:]]+ALLOW FWD" >/dev/null
}

# fw_delete_route_allow <目标 IP> <端口> <tcp|udp>：删除该转发放行规则（不存在也算成功）。
fw_delete_route_allow() {
  ufw --force route delete allow proto "$3" to "$1" port "$2" >/dev/null 2>&1 || true
}

# ---------------------------------------------------------------------------
# sshd 监听端口
#
# 三种模式（os_ssh_listen_mode）：
#   service           ssh.service 自己监听。写 sshd_config.d 的 Port，reload 生效。
#   socket-generator  Ubuntu 22.10+/24.04：ssh.socket 激活，daemon-reload 时由
#                     sshd-socket-generator 读取 sshd_config 的 Port 生成 socket 配置。
#                     写 Port 后 daemon-reload + restart ssh.socket（reload ssh 对监听器无效）。
#   socket-dropin     没有 generator 却手动启用了 ssh.socket（Debian）：
#                     Port 指令不会被 socket 读取，要写 ssh.socket.d 的 ListenStream。
# ---------------------------------------------------------------------------

# 文件名 00- 开头，不和 sshd-harden 的 01-vps-pilot.conf 冲突（多个 Port 会累加）。
OS_SSH_PORT_CONF=/etc/ssh/sshd_config.d/00-vps-pilot-port.conf
OS_SSH_SOCKET_DROPIN_DIR=/etc/systemd/system/ssh.socket.d
OS_SSH_SOCKET_DROPIN="${OS_SSH_SOCKET_DROPIN_DIR}/vps-pilot-port.conf"
OS_SSH_MAIN_CONFIG="${OS_SSH_MAIN_CONFIG:-/etc/ssh/sshd_config}"

# os_ssh_unit：sshd 的 systemd 服务名（Debian 系是 ssh）。
os_ssh_unit() {
  if systemctl list-unit-files ssh.service >/dev/null 2>&1; then
    printf 'ssh'
  else
    printf 'sshd'
  fi
}

# os_ssh_listen_mode：输出 service | socket-generator | socket-dropin。
os_ssh_listen_mode() {
  if systemctl is-active --quiet ssh.socket; then
    if [[ -e /usr/lib/systemd/system-generators/sshd-socket-generator ]]; then
      printf 'socket-generator'
    else
      printf 'socket-dropin'
    fi
  else
    printf 'service'
  fi
}

# os_ssh_reload_config：让正在运行的 sshd 重新读取配置（不改变监听端口；服务没运行就什么都不做）。
os_ssh_reload_config() {
  local unit
  unit="$(os_ssh_unit)"
  if systemctl is-active --quiet "$unit"; then
    systemctl reload "$unit"
  fi
}

# os_ssh_listen_address_custom：sshd 是否配置了自定义 ListenAddress（不是 0.0.0.0 / ::）。
# 自定义时 ListenAddress 会套用到所有 Port，本工具不处理这种情况。
os_ssh_listen_address_custom() {
  local t key addr
  t="$(sshd -T 2>/dev/null || true)"
  while read -r key addr _; do
    if [[ "$key" != listenaddress ]]; then
      continue
    fi
    addr="${addr%:*}"
    case "$addr" in
      0.0.0.0 | '[::]' | '::') ;;
      *) return 0 ;;
    esac
  done <<<"$t"
  return 1
}

# os_ssh_configured_ports：本工具写入的监听端口（每行一个，没有写过则无输出）。
os_ssh_configured_ports() {
  if [[ -f "$OS_SSH_PORT_CONF" ]]; then
    awk '$1 == "Port" {print $2}' "$OS_SSH_PORT_CONF"
  fi
  if [[ -f "$OS_SSH_SOCKET_DROPIN" ]]; then
    awk -F= '$1 == "ListenStream" && $2 != "" {print $2}' "$OS_SSH_SOCKET_DROPIN"
  fi
}

# os_ssh_ports_union <端口...>：去重并按数值排序，每行一个。
os_ssh_ports_union() {
  if (($# > 0)); then
    printf '%s\n' "$@" | sort -un
  fi
}

# os_ssh_ports_csv <端口...>：去重排序后用逗号连接（例如 22,2222）。
os_ssh_ports_csv() {
  local list
  list="$(os_ssh_ports_union "$@")"
  if [[ -z "$list" ]]; then
    return 0
  fi
  list="${list//$'\n'/,}"
  printf '%s' "$list"
}

# os_ssh_actual_ports：sshd 正在用 / 将要用的监听端口（去重排序，每行一个）。
# = 配置值（`sshd -T` 的 port 行，socket-dropin 模式除外：该模式下 Port 指令不影响监听）
#   ∪ socket 模式下 `systemctl show ssh.socket -p Listen` 的端口
#   ∪ service 模式下 `ss -ltnp` 里进程名为 sshd 的监听端口（拿不到进程名时没有）。
# 这样配置改了没 reload、或厂商在 ssh.socket.d 里覆盖了 ListenStream 时，也不会漏掉正在用的端口。
os_ssh_actual_ports() {
  local mode out="" part
  mode="$(os_ssh_listen_mode)"
  if [[ "$mode" != socket-dropin ]]; then
    part="$(sshd -T 2>/dev/null || true)"
    out+="$(awk '$1 == "port" {print $2}' <<<"$part")"$'\n'
  fi
  if [[ "$mode" == service ]]; then
    part="$(ss -Hltnp 2>/dev/null || true)"
    out+="$(awk '/"sshd"/ {a = $4; sub(/.*:/, "", a); print a}' <<<"$part")"$'\n'
  else
    part="$(systemctl show ssh.socket -p Listen 2>/dev/null || true)"
    out+="$(awk '/^Listen=/ {a = $1; sub(/^Listen=/, "", a); sub(/.*:/, "", a); print a}' <<<"$part")"$'\n'
  fi
  out="$(grep -E '^[0-9]+$' <<<"$out" || true)"
  if [[ -n "$out" ]]; then
    sort -un <<<"$out"
  fi
}

# “旧端口集合 OLD”：add-port 之前 sshd 实际监听的端口，保存在状态目录里。
# 文件格式：第一行 new=<新端口>，后面每行一个旧端口。
os_ssh_old_ports_file() {
  printf '%s/ssh-old-ports' "${VP_STATE_DIR}"
}

# os_ssh_old_ports_saved <新端口>：输出已保存的 OLD（保存时的新端口必须一致）；没有则返回 1。
os_ssh_old_ports_saved() {
  local file first saved
  file="$(os_ssh_old_ports_file)"
  if [[ ! -f "$file" ]]; then
    return 1
  fi
  first="$(awk 'NR == 1' "$file")"
  if [[ "$first" != "new=$1" ]]; then
    return 1
  fi
  saved="$(awk 'NR > 1 && $1 != ""' "$file")"
  if [[ -z "$saved" ]]; then
    return 1
  fi
  printf '%s\n' "$saved"
}

# os_ssh_old_ports <新端口>：输出 OLD（每行一个）。
# 已有保存的 OLD 且当前实际端口都在 OLD ∪ {新端口} 里就沿用（重跑、drop 之后都不会把 OLD 变成 {新}）；
# 否则按当前实际端口重新计算并保存。算不出来（空）返回 1。
os_ssh_old_ports() {
  local new="$1" saved actual p known
  actual="$(os_ssh_actual_ports)"
  if saved="$(os_ssh_old_ports_saved "$new")"; then
    known=1
    while read -r p; do
      if [[ -z "$p" ]]; then
        continue
      fi
      if [[ "$p" != "$new" ]] && ! grep -Fx -- "$p" <<<"$saved" >/dev/null; then
        known=0
      fi
    done <<<"$actual"
    if ((known == 1)); then
      printf '%s\n' "$saved"
      return 0
    fi
  fi
  if [[ -z "$actual" ]]; then
    return 1
  fi
  mkdir -p "${VP_STATE_DIR}"
  {
    printf 'new=%s\n' "$new"
    printf '%s\n' "$actual"
  } >"$(os_ssh_old_ports_file)"
  printf '%s\n' "$actual"
}

# os_ssh_other_port_lines：除本工具的配置文件外，sshd_config 和 sshd_config.d/*.conf 里未注释的 Port 行
# （格式 文件:行号:内容；没有则无输出）。socket-dropin 模式下 Port 指令不影响监听，不检查。
os_ssh_other_port_lines() {
  local f out
  if [[ "$(os_ssh_listen_mode)" == socket-dropin ]]; then
    return 0
  fi
  for f in "$OS_SSH_MAIN_CONFIG" /etc/ssh/sshd_config.d/*.conf; do
    if [[ ! -f "$f" || "$f" == "$OS_SSH_PORT_CONF" ]]; then
      continue
    fi
    out="$(grep -nEi '^[[:space:]]*Port[[:space:]]' "$f" </dev/null || true)"
    if [[ -n "$out" ]]; then
      printf '%s\n' "$out" | sed "s|^|${f}:|"
    fi
  done
}

# 主配置文件被注释掉的 Port 行带这个标记（reset 保留，见 common/ssh-port/README）。
OS_SSH_COMMENT_MARK='# vps-pilot: '
# 本次是否改写过主配置（调用方读取）
export OS_SSH_MAIN_CHANGED=0

os_ssh_main_backup() {
  printf '%s/sshd_config.before-port' "${VP_STATE_DIR}"
}

# os_ssh_main_port_fix <OLD 端口...>：厂商镜像常在主配置里留一行未注释的 Port 22。
# 若“其他配置里的 Port 行”只在主配置里、且端口都在 OLD 里，就把它们注释掉
# （加 "# vps-pilot: " 前缀），改动前备份到状态目录（已有备份不覆盖，重跑幂等）。
# 之后监听集合由 00-vps-pilot-port.conf（OLD ∪ {新}）决定。
# 返回：0 没有需要处理的行，或已处理（处理时置 OS_SSH_MAIN_CHANGED=1）；
#       1 不满足条件（Port 行在别的文件，或端口不在 OLD 里），没有改动；
#       2 注释后 sshd -t 失败，已从备份还原。
os_ssh_main_port_fix() {
  local lines line file rest val p found backup tmp
  lines="$(os_ssh_other_port_lines)"
  if [[ -z "$lines" ]]; then
    return 0
  fi
  while IFS= read -r line; do
    if [[ -z "$line" ]]; then
      continue
    fi
    file="${line%%:*}"
    rest="${line#*:}"
    rest="${rest#*:}"
    if [[ "$file" != "$OS_SSH_MAIN_CONFIG" ]]; then
      return 1
    fi
    read -r _ val _ <<<"$rest"
    found=0
    for p in "$@"; do
      if [[ "$p" == "$val" ]]; then
        found=1
      fi
    done
    if ((found == 0)); then
      return 1
    fi
  done <<<"$lines"
  backup="$(os_ssh_main_backup)"
  mkdir -p "${VP_STATE_DIR}"
  if [[ ! -f "$backup" ]]; then
    cp -p "$OS_SSH_MAIN_CONFIG" "$backup"
  fi
  tmp="${VP_STATE_DIR}/sshd_config.new"
  sed -E "s/^[[:space:]]*([Pp][Oo][Rr][Tt][[:space:]].*)$/${OS_SSH_COMMENT_MARK}\\1/" "$OS_SSH_MAIN_CONFIG" >"$tmp"
  cat "$tmp" >"$OS_SSH_MAIN_CONFIG"
  rm -f "$tmp"
  OS_SSH_MAIN_CHANGED=1
  if ! sshd -t </dev/null; then
    os_ssh_restore_main_config
    return 2
  fi
  return 0
}

# os_ssh_restore_main_config：把主配置从备份还原（没有备份就什么都不做）。
os_ssh_restore_main_config() {
  local backup
  backup="$(os_ssh_main_backup)"
  if [[ -f "$backup" ]]; then
    cat "$backup" >"$OS_SSH_MAIN_CONFIG"
  fi
  OS_SSH_MAIN_CHANGED=0
}

# os_ssh_ports_script <模式> <端口...>：输出一段 sh 脚本，把 sshd 监听端口设为给定列表并生效。
# 同一份脚本既用来应用，也用来当作自动回滚任务（systemd-run 里不能调用本文件的函数）。
os_ssh_ports_script() {
  local mode="$1" p
  shift
  printf '%s\n' '#!/bin/sh' 'set -e' 'umask 022' 'mkdir -p /run/sshd'
  case "$mode" in
    service | socket-generator)
      printf 'rm -f %s\n' "$OS_SSH_SOCKET_DROPIN"
      printf 'mkdir -p /etc/ssh/sshd_config.d\n'
      printf '{\n'
      printf "  echo '# 由 vps-pilot 生成（common/ssh-port）'\n"
      for p in "$@"; do
        printf "  echo 'Port %s'\n" "$p"
      done
      printf '} > %s\n' "$OS_SSH_PORT_CONF"
      printf 'sshd -t\n'
      if [[ "$mode" == service ]]; then
        printf 'systemctl reload %s\n' "$(os_ssh_unit)"
      else
        printf 'systemctl daemon-reload\nsystemctl restart ssh.socket\n'
      fi
      ;;
    socket-dropin)
      printf 'rm -f %s\n' "$OS_SSH_PORT_CONF"
      printf 'mkdir -p %s\n' "$OS_SSH_SOCKET_DROPIN_DIR"
      printf '{\n'
      printf "  echo '# 由 vps-pilot 生成（common/ssh-port）'\n"
      printf "  echo '[Socket]'\n"
      printf "  echo 'ListenStream='\n"
      for p in "$@"; do
        printf "  echo 'ListenStream=%s'\n" "$p"
      done
      printf '} > %s\n' "$OS_SSH_SOCKET_DROPIN"
      printf 'sshd -t\n'
      printf 'systemctl daemon-reload\nsystemctl restart ssh.socket\n'
      ;;
    *)
      return 1
      ;;
  esac
}

os__ssh_backup_dir() {
  printf '%s/ssh-port-backup' "${VP_STATE_DIR}"
}

# 应用失败时把配置文件恢复成应用之前的样子（原来没有就删除）。
os__ssh_restore_files() {
  local dir f name
  dir="$(os__ssh_backup_dir)"
  for f in "$OS_SSH_PORT_CONF" "$OS_SSH_SOCKET_DROPIN"; do
    name="$(basename "$f")"
    if [[ -f "${dir}/${name}" ]]; then
      cp -p "${dir}/${name}" "$f"
    else
      rm -f "$f"
    fi
  done
}

# os_ssh_revert_ports：把端口配置文件恢复成上一次 os_ssh_apply_ports 之前的样子并尽力生效。
os_ssh_revert_ports() {
  os__ssh_restore_files
  if [[ "$(os_ssh_listen_mode)" == service ]]; then
    os_ssh_reload_config || true
  else
    systemctl daemon-reload || true
    systemctl restart ssh.socket || true
  fi
}

# os_ssh_apply_ports <端口...>：把 sshd 监听端口设为给定列表并生效。
# 失败时恢复原配置并返回 1（调用方负责 vp_fail，不要在 $(...) 里调用）。
os_ssh_apply_ports() {
  local mode script dir f
  mode="$(os_ssh_listen_mode)"
  dir="$(os__ssh_backup_dir)"
  rm -rf "$dir"
  mkdir -p "$dir"
  for f in "$OS_SSH_PORT_CONF" "$OS_SSH_SOCKET_DROPIN"; do
    if [[ -f "$f" ]]; then
      cp -p "$f" "${dir}/$(basename "$f")"
    fi
  done
  script="${VP_STATE_DIR}/ssh-ports-apply.sh"
  os_ssh_ports_script "$mode" "$@" >"$script"
  chmod 700 "$script"
  if ! /bin/sh "$script" </dev/null; then
    vp_warn "应用 sshd 端口配置失败，正在恢复原配置"
    os_ssh_revert_ports
    return 1
  fi
  return 0
}

# os_f2b_set_sshd_ports <jail 文件> <端口,逗号分隔> <注释行>：修改 fail2ban sshd jail 保护的端口。
# 只 reload 不会重建已有的 iptables 规则（2026-12-01 lisa 实测：配置改成 2222，规则仍是 22）。
# 所以先按旧配置 stop sshd jail（删除旧端口的规则），写入新配置后再 reload（按新端口重建）。
os_f2b_set_sshd_ports() {
  local file="$1" ports="$2" comment="$3" active=0
  if systemctl is-active --quiet fail2ban; then
    active=1
    fail2ban-client stop sshd >/dev/null 2>&1 || true
  fi
  mkdir -p "$(dirname "$file")"
  printf '%s\n' "$comment" '[sshd]' "port = ${ports}" >"$file"
  chmod 644 "$file"
  if ((active == 1)); then
    fail2ban-client reload >/dev/null 2>&1 || vp_warn "fail2ban 重载失败，端口规则可能还没有生效"
  fi
}
