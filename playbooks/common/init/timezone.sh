# shellcheck shell=bash
# 设置时区。WITH_TIMEZONE=auto 时按 VPS 公网 IP 的地理位置查询时区；查询失败保持现状并警告。

tz__current() {
  timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo unknown
}

tz__valid() {
  [[ -n "$1" && "$1" =~ ^[A-Za-z0-9_+/-]+$ && -f "/usr/share/zoneinfo/$1" ]]
}

tz__detect() {
  local tz body
  tz="$(curl -fsS --max-time 6 https://ipinfo.io/timezone </dev/null 2>/dev/null | tr -d '[:space:]' || true)"
  if tz__valid "$tz"; then
    printf '%s' "$tz"
    return 0
  fi
  if vp_have jq; then
    body="$(curl -fsS --max-time 6 https://get.geojs.io/v1/ip/geo.json </dev/null 2>/dev/null || true)"
    tz="$(jq -r '.timezone // empty' <<<"$body" 2>/dev/null | tr -d '[:space:]' || true)"
    if tz__valid "$tz"; then
      printf '%s' "$tz"
      return 0
    fi
  fi
  return 1
}

TZ_TARGET=""

tz__target() {
  if [[ -n "$TZ_TARGET" ]]; then
    printf '%s' "$TZ_TARGET"
    return 0
  fi
  local want="${WITH_TIMEZONE:-auto}"
  if [[ "$want" == "auto" ]]; then
    if ! want="$(tz__detect)"; then
      return 1
    fi
  fi
  TZ_TARGET="$want"
  printf '%s' "$want"
}

step_check() {
  local target
  target="$(tz__target)" || return 0 # 查不到就不改，交给 verify 提示
  [[ "$(tz__current)" == "$target" ]]
}

step_apply() {
  local target
  if ! target="$(tz__target)"; then
    vp_not_applicable "无法根据 IP 查询时区，保持当前时区 $(tz__current)"
  fi
  tz__valid "$target" || vp_fail E_TZ_INVALID "无效的时区：${target}"
  if ! timedatectl set-timezone "$target" 2>/dev/null; then
    # 容器里 timedatectl 可能不可用
    ln -sf "/usr/share/zoneinfo/${target}" /etc/localtime
    printf '%s\n' "$target" >/etc/timezone
  fi
}

step_verify() {
  local current
  current="$(tz__current)"
  if TZ_TARGET="$(tz__target)"; then
    if [[ "$current" != "$TZ_TARGET" ]]; then
      vp_fail E_TZ_NOT_SET "时区设置未生效：当前 ${current}，期望 ${TZ_TARGET}"
    fi
  else
    vp_warn "无法根据 IP 查询时区，保持当前时区 ${current}"
  fi
  vp_fact timezone "$current"
}
