# shellcheck shell=bash
# 按固定版本 + sha256 下载官方 3x-ui 压缩包（含面板、Xray 内核、x-ui.sh、service unit）并本地非交互安装。
# 输入：WITH_VERSION、WITH_TARBALL_AMD64_URL、WITH_TARBALL_AMD64_SHA256、
#       WITH_TARBALL_ARM64_URL、WITH_TARBALL_ARM64_SHA256、FACT_ARCH、
#       SECRET_PANEL_USERNAME、SECRET_PANEL_PASSWORD、SECRET_PANEL_PORT、SECRET_PANEL_BASE_PATH

XUI_DIR="${XUI_DIR:-/usr/local/x-ui}"
XUI_BIN="${XUI_BIN:-${XUI_DIR}/x-ui}"
XUI_CLI="${XUI_CLI:-/usr/bin/x-ui}"
XUI_SERVICE="${XUI_SERVICE:-/etc/systemd/system/x-ui.service}"
XUI_LOG_DIR="${XUI_LOG_DIR:-/var/log/x-ui}"
XUI_ETC_DIR="${XUI_ETC_DIR:-/etc/x-ui}"
XUI_MARK="${XUI_MARK:-${VP_STATE_DIR}/xui-installed}"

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

  local arch url sha256
  arch="${FACT_ARCH:-}"
  if [[ -z "$arch" ]]; then
    arch="$(dpkg --print-architecture 2>/dev/null || uname -m)"
  fi
  case "$arch" in
    amd64 | x86_64 | x64)
      arch="amd64"
      url="${WITH_TARBALL_AMD64_URL:-}"
      sha256="${WITH_TARBALL_AMD64_SHA256:-}"
      ;;
    arm64 | aarch64)
      arch="arm64"
      url="${WITH_TARBALL_ARM64_URL:-}"
      sha256="${WITH_TARBALL_ARM64_SHA256:-}"
      ;;
    *)
      vp_fail E_ARCH_UNSUPPORTED "不支持的 CPU 架构：${arch:-unknown}"
      ;;
  esac
  if [[ -z "$url" || -z "$sha256" ]]; then
    vp_fail E_XUI_INSTALL "缺少 3x-ui（${arch}）下载地址或 sha256 配置"
  fi

  # 通过上面的检查后、安装开始前先写 pending 标记：安装被中断后重跑，不会把本工具装了一半的 3x-ui 当成外来的
  mkdir -p "$VP_STATE_DIR"
  printf 'pending\n' >"$XUI_MARK"

  pkg_install curl tar ca-certificates openssl cron tzdata socat

  local workdir
  workdir="$(mktemp -d)"
  if ! curl -fsSL --retry 3 --connect-timeout 15 -o "${workdir}/x-ui.tar.gz" "$url" </dev/null; then
    rm -rf "$workdir"
    vp_fail E_DOWNLOAD "下载 3x-ui 压缩包失败：${url}"
  fi
  if ! printf '%s  %s\n' "$sha256" "${workdir}/x-ui.tar.gz" | sha256sum -c --quiet -; then
    rm -rf "$workdir"
    vp_fail E_CHECKSUM "3x-ui 压缩包 sha256 校验失败，可能被篡改，或 versions.lock.yaml 需要更新"
  fi

  mkdir -p "${workdir}/extract"
  if ! tar -xzf "${workdir}/x-ui.tar.gz" -C "${workdir}/extract"; then
    rm -rf "$workdir"
    vp_fail E_XUI_INSTALL "解压 3x-ui 压缩包失败"
  fi

  local extracted="${workdir}/extract/x-ui"
  local unit_src=""
  if [[ -f "${extracted}/x-ui.service.debian" ]]; then
    unit_src="${extracted}/x-ui.service.debian"
  elif [[ -f "${extracted}/x-ui.service" ]]; then
    unit_src="${extracted}/x-ui.service"
  fi
  if [[ ! -s "${extracted}/x-ui" || ! -s "${extracted}/bin/xray-linux-${arch}" || -z "$unit_src" ]]; then
    rm -rf "$workdir"
    vp_fail E_XUI_INSTALL "3x-ui 压缩包缺少必要文件（x-ui / xray-linux-${arch} / service unit）"
  fi

  vp_log "开始安装 3x-ui ${WITH_VERSION}（${arch}，已校验 sha256）"
  if systemctl is-active --quiet x-ui 2>/dev/null; then
    systemctl stop x-ui >/dev/null 2>&1 || true
  fi
  mkdir -p "$(dirname "$XUI_DIR")" "$(dirname "$XUI_CLI")" "$(dirname "$XUI_SERVICE")" "$XUI_LOG_DIR" "$XUI_ETC_DIR"
  rm -rf "$XUI_DIR"
  mv "$extracted" "$XUI_DIR"
  chmod +x "$XUI_BIN" "${XUI_DIR}/bin/xray-linux-${arch}"
  if [[ -f "${XUI_DIR}/x-ui.sh" ]]; then
    chmod +x "${XUI_DIR}/x-ui.sh"
    cp -f "${XUI_DIR}/x-ui.sh" "${XUI_CLI}.tmp.$$"
    chmod +x "${XUI_CLI}.tmp.$$"
    mv -f "${XUI_CLI}.tmp.$$" "$XUI_CLI"
  fi
  if [[ -f "${XUI_DIR}/bin/mtg-linux-${arch}" ]]; then
    chmod +x "${XUI_DIR}/bin/mtg-linux-${arch}"
  fi

  local settings_out settings_rc=0
  settings_out="$("$XUI_BIN" setting \
    -username "$SECRET_PANEL_USERNAME" \
    -password "$SECRET_PANEL_PASSWORD" \
    -port "$SECRET_PANEL_PORT" \
    -webBasePath "$SECRET_PANEL_BASE_PATH" </dev/null 2>&1)" || settings_rc=$?
  if ((settings_rc != 0)) ||
    ! grep -Fx "Port set successfully: ${SECRET_PANEL_PORT}" <<<"$settings_out" >/dev/null ||
    ! grep -Fx 'Username and password updated successfully' <<<"$settings_out" >/dev/null ||
    ! grep -Fx 'Base URI path set successfully' <<<"$settings_out" >/dev/null; then
    rm -rf "$workdir"
    vp_fail E_XUI_INSTALL "配置 3x-ui 面板凭据失败"
  fi

  local svc_src=""
  if [[ -f "${XUI_DIR}/x-ui.service.debian" ]]; then
    svc_src="${XUI_DIR}/x-ui.service.debian"
  else
    svc_src="${XUI_DIR}/x-ui.service"
  fi
  cp -f "$svc_src" "${XUI_SERVICE}.tmp.$$"
  chmod 644 "${XUI_SERVICE}.tmp.$$"
  chown root:root "${XUI_SERVICE}.tmp.$$" 2>/dev/null || true
  mv -f "${XUI_SERVICE}.tmp.$$" "$XUI_SERVICE"

  systemctl daemon-reload
  systemctl enable x-ui >/dev/null 2>&1
  systemctl restart x-ui

  rm -rf "$workdir"
  rm -f "${XUI_ETC_DIR}/install-result.env"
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
