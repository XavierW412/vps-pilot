# shellcheck shell=bash
# 开启安全自动更新（unattended-upgrades）。不用 dpkg-reconfigure 交互界面，直接写配置。
# 只更新安全补丁（发行版默认策略），不自动重启。

AUTO_CONF=/etc/apt/apt.conf.d/20auto-upgrades

auto__enabled() {
  apt-config dump 2>/dev/null | grep -F 'APT::Periodic::Unattended-Upgrade "1";' >/dev/null &&
    apt-config dump 2>/dev/null | grep -F 'APT::Periodic::Update-Package-Lists "1";' >/dev/null
}

step_check() {
  pkg_installed unattended-upgrades && auto__enabled
}

step_apply() {
  pkg_install unattended-upgrades
  printf '%s\n' 'APT::Periodic::Update-Package-Lists "1";' 'APT::Periodic::Unattended-Upgrade "1";' >"$AUTO_CONF"
}

step_verify() {
  pkg_installed unattended-upgrades || vp_fail E_PKG_INSTALL "unattended-upgrades 没有安装"
  auto__enabled || vp_fail E_AUTO_UPGRADES "自动安全更新没有启用"
  vp_fact auto_upgrades 1
}
