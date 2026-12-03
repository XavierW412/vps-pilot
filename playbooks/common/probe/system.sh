# shellcheck shell=bash
# 探测系统、架构、虚拟化、资源，并判断是否受支持。
# 输入：WITH_SUPPORTED_OS（例如 "ubuntu:22.04,24.04;debian:12,13"）、WITH_SUPPORTED_ARCH、IN_ALLOW_UNTESTED_OS

step_apply() {
  # shellcheck disable=SC1091
  source /etc/os-release
  local os_id="${ID:-unknown}" os_version="${VERSION_ID:-unknown}"
  vp_fact os_id "$os_id"
  vp_fact os_version "$os_version"
  vp_fact os_codename "${VERSION_CODENAME:-}"
  vp_fact os_pretty "${PRETTY_NAME:-}"
  vp_fact kernel "$(uname -r)"

  case "$os_id" in
    ubuntu | debian) vp_fact os_family apt ;;
    *) vp_fail E_OS_UNSUPPORTED "不支持的系统：${PRETTY_NAME:-$os_id}。目前只支持 Ubuntu / Debian，请在厂商后台重装系统" ;;
  esac

  local tested=0 entry versions
  IFS=';' read -ra entries <<<"${WITH_SUPPORTED_OS:-}"
  for entry in "${entries[@]}"; do
    if [[ "${entry%%:*}" == "$os_id" ]]; then
      versions=",${entry#*:},"
      [[ "$versions" == *",${os_version},"* ]] && tested=1
    fi
  done
  vp_fact os_tested "$tested"
  if ((tested == 0)); then
    if [[ "${IN_ALLOW_UNTESTED_OS:-0}" == "1" ]]; then
      vp_warn "系统版本 ${os_id} ${os_version} 未经验证，按用户要求继续"
    else
      vp_fail E_OS_UNTESTED "系统版本 ${os_id} ${os_version} 未经验证（已验证：${WITH_SUPPORTED_OS:-无}）"
    fi
  fi

  local arch
  arch="$(dpkg --print-architecture 2>/dev/null || uname -m)"
  vp_fact arch "$arch"
  if [[ ",${WITH_SUPPORTED_ARCH:-amd64,arm64}," != *",${arch},"* ]]; then
    vp_fail E_ARCH_UNSUPPORTED "不支持的 CPU 架构：${arch}"
  fi

  local virt
  virt="$(systemd-detect-virt 2>/dev/null || true)"
  vp_fact virt "${virt:-none}"
  case "$virt" in
    lxc | lxc-libvirt | openvz | systemd-nspawn | docker | podman)
      vp_fact virt_container 1
      vp_warn "检测到容器虚拟化（${virt}）：无法修改内核参数，BBR 等优化可能无法开启"
      ;;
    *) vp_fact virt_container 0 ;;
  esac

  if ! pidof systemd >/dev/null 2>&1 && [[ "$(ps -p 1 -o comm= 2>/dev/null)" != "systemd" ]]; then
    vp_fail E_NO_SYSTEMD "PID 1 不是 systemd，无法继续"
  fi

  vp_fact cpu_cores "$(nproc)"
  vp_fact mem_mb "$(awk '/^MemTotal:/ {printf "%d", $2/1024}' /proc/meminfo)"
  vp_fact swap_mb "$(awk '/^SwapTotal:/ {printf "%d", $2/1024}' /proc/meminfo)"
  vp_fact disk_free_mb "$(df -Pm / | awk 'NR==2 {print $4}')"

  local sshd_ports="" listen cfg
  # socket 激活（ssh.socket active）时监听端口由 socket 决定，sshd -T 的 port 只是配置值
  if vp_have systemctl && systemctl is-active --quiet ssh.socket 2>/dev/null; then
    listen="$(systemctl show ssh.socket -p Listen 2>/dev/null </dev/null || true)"
    sshd_ports="$(awk '/^Listen=/ {a = $1; sub(/^Listen=/, "", a); sub(/.*:/, "", a); if (a ~ /^[0-9]+$/ && a >= 1 && a <= 65535) print a}' <<<"$listen")"
  fi
  if [[ -z "$sshd_ports" ]] && vp_have sshd; then
    cfg="$(sshd -T 2>/dev/null </dev/null || true)"
    sshd_ports="$(awk '$1 == "port" && $2 ~ /^[0-9]+$/ && $2 >= 1 && $2 <= 65535 {print $2}' <<<"$cfg")"
  fi
  if [[ -z "$sshd_ports" && "${IN_SSH_PORT:-}" =~ ^[0-9]+$ ]] && ((10#$IN_SSH_PORT >= 1 && 10#$IN_SSH_PORT <= 65535)); then
    sshd_ports="$((10#$IN_SSH_PORT))"
  fi
  if [[ -n "$sshd_ports" ]]; then
    sshd_ports="$(sort -un <<<"$sshd_ports")"
    vp_fact ssh_port "$(awk 'NR == 1 {print $1}' <<<"$sshd_ports")"
    vp_fact ssh_ports "${sshd_ports//$'\n'/,}"
  else
    vp_warn "未能探测到 SSH 监听端口"
    vp_fact ssh_port ""
    vp_fact ssh_ports ""
  fi

  if [[ -x /usr/local/x-ui/x-ui ]]; then
    vp_fact xui_present 1
  else
    vp_fact xui_present 0
  fi

  local free_mb
  free_mb="$(df -Pm / | awk 'NR==2 {print $4}')"
  if ((free_mb < 1024)); then
    vp_fail E_DISK_LOW "根分区剩余空间不足 1GB（当前 ${free_mb}MB）"
  fi
}

step_verify() {
  [[ -r /etc/os-release ]] || vp_fail E_OS_UNSUPPORTED "缺少 /etc/os-release"
}
