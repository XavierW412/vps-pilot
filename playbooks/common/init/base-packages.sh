# shellcheck shell=bash
# 安装后续步骤依赖的基础工具。

VP_BASE_PACKAGES=(curl ca-certificates openssl tar socat cron tzdata jq iproute2 procps)

step_check() {
  local p
  for p in "${VP_BASE_PACKAGES[@]}"; do
    pkg_installed "$p" || return 1
  done
}

step_apply() {
  pkg_install "${VP_BASE_PACKAGES[@]}"
}

step_verify() {
  local c
  for c in curl openssl jq ss; do
    vp_have "$c" || vp_fail E_PKG_INSTALL "缺少命令：${c}"
  done
}
