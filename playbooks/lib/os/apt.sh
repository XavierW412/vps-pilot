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

# fw_enable：开启防火墙（默认拒绝入站、允许出站）。调用前必须已放行 SSH 端口并安排回滚。
fw_enable() {
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw --force enable >/dev/null
}

fw_disable_cmd() {
  printf '%s\n' "$(command -v ufw) --force disable"
}
