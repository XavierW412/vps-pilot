# shellcheck shell=bash
# 面板加固：
#   1. 面板凭据、端口、路径与本地密钥库一致；
#   2. 面板只监听 127.0.0.1（只能通过 SSH 隧道访问）；
#   3. 订阅服务（默认 *:2096 对公网开放）也只监听 127.0.0.1；
#   4. 轮换安装脚本生成的 "install" API Token（安装输出里打印过明文）。

XUI_BIN=/usr/local/x-ui/x-ui
XUI_DB=/etc/x-ui/x-ui.db
TOKEN_ROTATED_MARK="${VP_STATE_DIR}/install-token-rotated"

lock__listen() {
  "$XUI_BIN" setting -getListen true 2>/dev/null | awk '/^listenIP:/ {print $2}'
}

# 强制重置凭据（凭据轮换时用）：为真时忽略“设置已经一致”的判断，直接重写用户名与密码。
lock__force_reset() {
  case "${WITH_FORCE_CREDENTIAL_RESET:-false}" in
    true|1|yes|on) return 0 ;;
    *) return 1 ;;
  esac
}

lock__show() {
  "$XUI_BIN" setting -show true 2>/dev/null
}

lock__settings_match() {
  local show
  show="$(lock__show)"
  # webBasePath 会被规范化成 /xxx/，这里两种写法都接受
  grep -Fxq "port: ${SECRET_PANEL_PORT}" <<<"$show" &&
    grep -Eq "^webBasePath: /?${SECRET_PANEL_BASE_PATH}/?$" <<<"$show" &&
    grep -Fxq "hasDefaultCredential: false" <<<"$show"
}

# 订阅服务的设置（3x-ui 的 settings 表，键值对）
lock__sub_setting() {
  sqlite3 "$XUI_DB" "SELECT value FROM settings WHERE key = '$1' LIMIT 1;" 2>/dev/null
}

lock__set_sub_setting() {
  sqlite3 "$XUI_DB" "UPDATE settings SET value = '$2' WHERE key = '$1';
INSERT INTO settings (key, value) SELECT '$1', '$2' WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = '$1');"
}

# 订阅端口：设置里没有就是默认的 2096
lock__sub_port() {
  local p
  p="$(lock__sub_setting subPort)"
  printf '%s' "${p:-2096}"
}

# 订阅服务没有监听在任何非本地地址上（关闭订阅也算通过）
lock__sub_private() {
  ! ss -Hltn "sport = :$(lock__sub_port)" | awk '{print $4}' | grep -Ev '^127\.0\.0\.1:' >/dev/null
}

step_check() {
  # 强制重置时不认为“已经设置好”，让 step_apply 重写凭据
  ! lock__force_reset &&
    [[ "$(lock__listen)" == "127.0.0.1" ]] && lock__settings_match &&
    vp_port_listening "$SECRET_PANEL_PORT" 127.0.0.1 &&
    [[ "$(lock__sub_setting subListen)" == "127.0.0.1" ]] && lock__sub_private &&
    [[ -f "$TOKEN_ROTATED_MARK" ]]
}

step_apply() {
  pkg_install sqlite3
  [[ -f "$XUI_DB" ]] || vp_fail E_PANEL_DB "找不到面板数据库 ${XUI_DB}"

  if lock__force_reset; then
    # 只重写凭据，不动端口与路径（面板的访问方式不变）。
    # 3x-ui v3.12.0 的 setting 子命令只认命令行参数（没有从 stdin 读密码的入口），
    # 所以密码会短暂出现在进程参数里；输出只用来判断成败，不进日志。
    # 注意：x-ui setting 更新用户失败时仍然退出 0（只打印一行 Failed to update…），
    # 所以不能只看退出码，必须看输出里有没有成功的那一行。
    vp_log "强制重置面板凭据"
    local out
    out="$("$XUI_BIN" setting -username "$SECRET_PANEL_USERNAME" -password "$SECRET_PANEL_PASSWORD" \
      </dev/null 2>&1 || true)"
    grep -q 'Username and password updated successfully' <<<"$out" ||
      vp_fail E_PANEL_CREDENTIALS "重置面板凭据失败：x-ui 没有确认更新（输出：$(tr '\n' ' ' <<<"$out" | cut -c1-200)）"
  elif ! lock__settings_match; then
    vp_log "面板设置与本地记录不一致，重新写入"
    "$XUI_BIN" setting -username "$SECRET_PANEL_USERNAME" -password "$SECRET_PANEL_PASSWORD" \
      -port "$SECRET_PANEL_PORT" -webBasePath "$SECRET_PANEL_BASE_PATH" </dev/null >/dev/null
  fi
  "$XUI_BIN" setting -listenIP 127.0.0.1 </dev/null >/dev/null

  # 停服务再改数据库，避免和运行中的面板同时写
  systemctl stop x-ui
  lock__set_sub_setting subListen 127.0.0.1
  systemctl start x-ui

  if [[ ! -f "$TOKEN_ROTATED_MARK" ]]; then
    # 轮换后新 Token 不输出、不保存，原来打印过的 Token 随即失效
    "$XUI_BIN" setting -getApiToken -tokenName install </dev/null >/dev/null 2>&1 ||
      vp_warn "轮换 install Token 失败"
    date +%s >"$TOKEN_ROTATED_MARK"
  fi
}

step_verify() {
  [[ "$(lock__listen)" == "127.0.0.1" ]] || vp_fail E_PANEL_LISTEN "面板监听地址不是 127.0.0.1"
  lock__settings_match || vp_fail E_PANEL_SETTINGS "面板端口 / 路径 / 凭据与本地记录不一致"
  if ! vp_wait_until 30 2 vp_port_listening "$SECRET_PANEL_PORT" 127.0.0.1; then
    vp_fail E_PANEL_NOT_LISTENING "面板没有在 127.0.0.1:${SECRET_PANEL_PORT} 上监听"
  fi
  # 面板端口绝不能对外监听
  if ss -Hltn "sport = :${SECRET_PANEL_PORT}" | awk '{print $4}' | grep -Ev '^127\.0\.0\.1:' >/dev/null; then
    vp_fail E_PANEL_EXPOSED "面板端口仍在非本地地址上监听"
  fi
  [[ "$(lock__sub_setting subListen)" == "127.0.0.1" ]] ||
    vp_fail E_SUB_SETTINGS "订阅服务监听地址没有设置成 127.0.0.1"
  if ! vp_wait_until 30 2 lock__sub_private; then
    vp_fail E_SUB_EXPOSED "订阅服务（端口 $(lock__sub_port)）仍在非本地地址上监听"
  fi
  vp_fact sub_listen 127.0.0.1
  vp_fact sub_port "$(lock__sub_port)"
}
