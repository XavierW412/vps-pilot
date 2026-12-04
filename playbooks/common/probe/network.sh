# shellcheck shell=bash
# 探测公网 IP、IPv6、默认网卡、时钟偏差、外网连通性。

probe__public_ipv4() {
  local url ip
  for url in https://api4.ipify.org https://ipv4.icanhazip.com https://v4.ident.me; do
    ip="$(curl -4 -fsS --max-time 5 "$url" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      printf '%s' "$ip"
      return 0
    fi
  done
  return 1
}

probe__is_global_ipv6() {
  local addr="${1:-}" lower
  [[ "$addr" == *:* ]] || return 1
  [[ "$addr" =~ ^[0-9a-fA-F:]+$ ]] || return 1
  # macOS 自带 bash 3.2，不支持 ${var,,}，统一用 tr 转小写
  lower="$(printf '%s' "$addr" | tr '[:upper:]' '[:lower:]')"
  case "$lower" in
    ::|::1|fe8*|fe9*|fea*|feb*|fc*|fd*|ff*) return 1 ;;
  esac
  return 0
}

probe__public_ipv6() {
  local ip
  ip="$(curl -6 -fsS --max-time 5 https://api6.ipify.org 2>/dev/null | tr -d '[:space:]' || true)"
  if probe__is_global_ipv6 "$ip"; then
    printf '%s' "$ip"
    return 0
  fi
  return 1
}

step_apply() {
  if ! vp_have curl; then
    # 极简镜像可能没有 curl；探测阶段不装包，留给 init 模块
    vp_warn "系统没有 curl，部分网络探测跳过"
    vp_fact public_ipv4 ""
    return 0
  fi

  local ipv4
  ipv4="$(probe__public_ipv4 || true)"
  vp_fact public_ipv4 "$ipv4"
  if [[ -z "$ipv4" ]]; then
    vp_warn "无法获取公网 IPv4（出站网络可能受限）"
  fi

  local iface
  iface="$(ip -4 route show default 2>/dev/null | awk 'NR == 1 {print $5}')"
  vp_fact default_iface "${iface:-}"
  if [[ -n "$iface" ]]; then
    vp_fact mtu "$(cat "/sys/class/net/${iface}/mtu" 2>/dev/null || true)"
    local local_ipv4
    local_ipv4="$(ip -4 addr show dev "$iface" scope global 2>/dev/null | awk '/inet / && !f {sub(/\/.*/, "", $2); print $2; f = 1}')"
    vp_fact local_ipv4 "${local_ipv4:-}"
    # 网卡地址与公网地址不同，说明是 NAT 机（或云厂商的 1:1 NAT，例如 AWS / GCP / Oracle）
    if [[ -n "$ipv4" && -n "$local_ipv4" && "$ipv4" != "$local_ipv4" ]]; then
      vp_fact behind_nat 1
    else
      vp_fact behind_nat 0
    fi
  fi

  local ipv6=""
  if ip -6 route show default 2>/dev/null | grep . >/dev/null; then
    ipv6="$(probe__public_ipv6 || true)"
  fi
  if [[ -n "$ipv6" ]]; then
    vp_fact has_ipv6 1
    vp_fact public_ipv6 "$ipv6"
  else
    vp_fact has_ipv6 0
    vp_fact public_ipv6 ""
  fi

  if curl -fsS --max-time 8 -o /dev/null https://github.com 2>/dev/null; then
    vp_fact github_reachable 1
  else
    vp_fact github_reachable 0
    vp_warn "VPS 访问 GitHub 失败，3x-ui 安装可能失败"
  fi

  # 时钟偏差：Reality 对时间敏感（默认容忍 ±90 秒左右）
  local remote_date remote_epoch now skew
  remote_date="$(curl -fsSI --max-time 5 https://www.cloudflare.com 2>/dev/null | awk -F': ' 'tolower($1)=="date" {print $2}' | tr -d '\r' || true)"
  if [[ -n "$remote_date" ]] && remote_epoch="$(date -d "$remote_date" +%s 2>/dev/null)"; then
    now="$(date +%s)"
    skew=$((now - remote_epoch))
    vp_fact clock_skew_sec "$skew"
    if ((skew > 30 || skew < -30)); then
      vp_warn "系统时钟偏差 ${skew}s，init 模块会开启时间同步"
    fi
  fi
}

step_verify() {
  true
}
