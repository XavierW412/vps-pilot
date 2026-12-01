# shellcheck shell=bash
# 用官方安装脚本（固定版本 + 校验 sha256）非交互安装 3x-ui。
# 输入：WITH_VERSION、WITH_INSTALL_SCRIPT_URL、WITH_INSTALL_SCRIPT_SHA256、
#       SECRET_PANEL_USERNAME、SECRET_PANEL_PASSWORD、SECRET_PANEL_PORT、SECRET_PANEL_BASE_PATH

XUI_BIN=/usr/local/x-ui/x-ui
XUI_MARK="${VP_STATE_DIR}/xui-installed"

xui__version() {
  "$XUI_BIN" -v 2>/dev/null | tr -d '[:space:]' | sed 's/^v//'
}

step_check() {
  # 必须有本工具的安装标记：外来的同版本 3x-ui 要走到 apply 里的 E_XUI_FOREIGN 检查
  # 标记内容为 pending 表示安装开始过但没有完成，不算已满足
  [[ -f "$XUI_MARK" ]] && [[ "$(cat "$XUI_MARK" 2>/dev/null)" != "pending" ]] && [[ -x "$XUI_BIN" ]] && [[ "$(xui__version)" == "${WITH_VERSION#v}" ]] &&
    systemctl is-active --quiet x-ui
}

step_apply() {
  if [[ -x "$XUI_BIN" && ! -f "$XUI_MARK" ]]; then
    vp_fail E_XUI_FOREIGN "检测到已有的 3x-ui（不是本工具安装的）。本方案要求全新系统，请在厂商后台重装系统后再试"
  fi
  if [[ -n "$(ss -Hltn "sport = :${SECRET_PANEL_PORT}")" ]] && [[ ! -f "$XUI_MARK" ]]; then
    vp_fail E_PORT_IN_USE "面板端口 ${SECRET_PANEL_PORT} 已被占用"
  fi

  # 通过上面的检查后、运行安装脚本前先写 pending 标记：安装被中断后重跑，不会把本工具装了一半的 3x-ui 当成外来的
  mkdir -p "$VP_STATE_DIR"
  printf 'pending\n' >"$XUI_MARK"

  local workdir
  workdir="$(mktemp -d)"
  if ! curl -fsSL --retry 3 --connect-timeout 15 -o "${workdir}/install.sh" "$WITH_INSTALL_SCRIPT_URL"; then
    vp_fail E_DOWNLOAD "下载 3x-ui 安装脚本失败：${WITH_INSTALL_SCRIPT_URL}"
  fi
  if ! printf '%s  %s\n' "$WITH_INSTALL_SCRIPT_SHA256" "${workdir}/install.sh" | sha256sum -c --quiet -; then
    vp_fail E_CHECKSUM "安装脚本 sha256 校验失败，可能被篡改，或 versions.lock.yaml 需要更新"
  fi

  vp_log "开始安装 3x-ui ${WITH_VERSION}（非交互）"
  # 注意 </dev/null：本脚本是通过 stdin 传给 bash 的，子进程不能读 stdin
  if ! XUI_NONINTERACTIVE=1 \
    XUI_USERNAME="$SECRET_PANEL_USERNAME" \
    XUI_PASSWORD="$SECRET_PANEL_PASSWORD" \
    XUI_PANEL_PORT="$SECRET_PANEL_PORT" \
    XUI_WEB_BASE_PATH="$SECRET_PANEL_BASE_PATH" \
    XUI_SSL_MODE=none \
    XUI_DB_TYPE=sqlite \
    bash "${workdir}/install.sh" "$WITH_VERSION" </dev/null; then
    vp_fail E_XUI_INSTALL "3x-ui 安装脚本执行失败"
  fi
  rm -rf "$workdir"
  # 安装结果文件里有面板密码和 API Token，我们自己保存了凭据，不需要它留在磁盘上
  rm -f /etc/x-ui/install-result.env
  date +%s >"$XUI_MARK"
}

step_verify() {
  [[ -x "$XUI_BIN" ]] || vp_fail E_XUI_INSTALL "找不到 ${XUI_BIN}"
  local v
  v="$(xui__version)"
  [[ "$v" == "${WITH_VERSION#v}" ]] || vp_fail E_XUI_VERSION "版本不符：期望 ${WITH_VERSION}，实际 ${v:-unknown}"
  vp_wait_until 30 2 systemctl is-active --quiet x-ui || vp_fail E_XUI_NOT_RUNNING "x-ui 服务没有运行"
  vp_fact xui_version "$v"
}
