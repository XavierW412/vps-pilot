# shellcheck shell=bash
# vps-pilot 步骤运行时（在 VPS 上执行）。
#
# 编排器把以下内容拼接成一个脚本，通过 `bash -s` 以 root 身份执行：
#   1. 前导：set 选项 + 导出的变量（IN_* 输入、FACT_* 事实、SECRET_* 密钥、VP_* 元信息）
#   2. 本文件（lib/common.sh）
#   3. 系统适配层（lib/os/<family>.sh）
#   4. 步骤脚本（定义 step_check / step_apply / step_verify）
#   5. 调用 vp_main
#
# 输出协议（以 "::" 开头的行由编排器解析，其他行都是普通日志）：
#   ::fact::<key>=<value>        记录事实，后续步骤可通过 FACT_<KEY> 读取
#   ::warn::<message>            警告（不影响结果）
#   ::error::<CODE>::<message>   失败，CODE 是错误码（E_ 开头）
#   ::result::<status>           ok | satisfied | not_applicable
# 详细规范见 docs/playbook-spec.md。

VP_STATE_DIR="${VP_STATE_DIR:-/var/lib/vps-pilot}"
VP_UNIT_PREFIX="${VP_UNIT_PREFIX:-vps-pilot}"
VP_SYSTEMD_DIR="${VP_SYSTEMD_DIR:-/etc/systemd/system}"

# jq 过滤器片段：把 3x-ui 面板的 settings / streamSettings 归一化成对象。
# 面板列表接口（3x-ui 3.12.0）返回的是对象，老版本返回的是字符串（提交入站时也必须是字符串），
# 所以比较前统一用 asobj 处理；解析失败或不是对象时按空对象处理，绝不因此判定“一致”。
# shellcheck disable=SC2034 # 步骤脚本（add-inbound / add-hysteria2 / add-cdn-inbound）里使用
VP_JQ_ASOBJ='def asobj: (if type == "string" then (try fromjson catch {}) else . end) | if type == "object" then . else {} end;'

vp_log() {
  printf '[%s] %s\n' "${VP_STEP_ID:-step}" "$*"
}

vp_warn() {
  printf '::warn::%s\n' "$*"
}

# vp_fact <key> <value>：value 中的换行会被替换成空格。
vp_fact() {
  local key="$1"
  shift
  local value="$*"
  value="${value//$'\n'/ }"
  printf '::fact::%s=%s\n' "$key" "$value"
}

# vp_fail <CODE> <message>：以指定错误码失败并退出。
vp_fail() {
  local code="$1"
  shift
  printf '::error::%s::%s\n' "$code" "$*"
  exit 1
}

# vp_not_applicable <reason>：该步骤在当前环境下不适用（例如容器虚拟化无法开启 BBR）。
vp_not_applicable() {
  vp_warn "$*"
  printf '::result::not_applicable\n'
  exit 0
}

vp__on_err() {
  local line="$1" cmd="$2"
  printf '::error::E_UNEXPECTED::line %s: %s\n' "$line" "$cmd"
  exit 1
}

# vp_retry <次数> <间隔秒> <命令...>
vp_retry() {
  local times="$1" delay="$2" i
  shift 2
  for ((i = 1; i <= times; i++)); do
    if "$@"; then
      return 0
    fi
    if ((i < times)); then
      vp_log "命令失败，${delay}s 后重试（${i}/${times}）：$*"
      sleep "$delay"
    fi
  done
  return 1
}

# vp_wait_until <超时秒> <间隔秒> <命令...>：直到命令成功或超时。
vp_wait_until() {
  local timeout="$1" interval="$2" waited=0
  shift 2
  until "$@"; do
    if ((waited >= timeout)); then
      return 1
    fi
    sleep "$interval"
    waited=$((waited + interval))
  done
}

vp_have() {
  command -v "$1" >/dev/null 2>&1
}

# vp_port_listening <port> [addr]：TCP 端口是否在监听（可选地限定监听地址）。
vp_port_listening() {
  local port="$1" addr="${2:-}"
  if [[ -n "$addr" ]]; then
    ss -Hltn "sport = :${port}" | awk '{print $4}' | grep -E "^\[?${addr//./\\.}\]?:${port}$" >/dev/null
  else
    ss -Hltn "sport = :${port}" | grep . >/dev/null
  fi
}

# 把 UTC epoch 秒格式化为 systemd OnCalendar 可解析的绝对时间（兼容 GNU date -d 与 BSD/macOS date -r）。
vp__utc_calendar() {
  local epoch="$1"
  if date --version >/dev/null 2>&1; then
    date -u -d "@${epoch}" '+%Y-%m-%d %H:%M:%S UTC'
  else
    date -u -r "${epoch}" '+%Y-%m-%d %H:%M:%S UTC'
  fi
}

# vp_schedule_rollback <name> <秒> <命令...>：用持久 systemd timer + 脚本文件安排回滚（防失联，重启后不丢）。
vp_schedule_rollback() {
  local name="$1" seconds="$2"
  shift 2
  if [[ ! "$name" =~ ^[A-Za-z0-9_-]+$ ]] || [[ ! "$seconds" =~ ^[0-9]+$ ]] || ((10#$seconds <= 0)) || (($# == 0)); then
    vp_fail E_ROLLBACK_ARGS "回滚任务参数非法：name=${name} seconds=${seconds}"
  fi
  local unit="${VP_UNIT_PREFIX}-rollback-${name}"
  local rollback_dir="${VP_STATE_DIR}/rollback"
  local script_path="${rollback_dir}/${name}.sh"
  local service_file="${VP_SYSTEMD_DIR}/${unit}.service"
  local timer_file="${VP_SYSTEMD_DIR}/${unit}.timer"

  systemctl disable --now "${unit}.timer" >/dev/null 2>&1 || true
  systemctl stop "${unit}.service" >/dev/null 2>&1 || true
  systemctl reset-failed "${unit}.service" "${unit}.timer" >/dev/null 2>&1 || true

  mkdir -p "$rollback_dir" "$VP_SYSTEMD_DIR"
  chmod 700 "$rollback_dir"

  local prev_umask
  prev_umask="$(umask)"
  umask 077
  {
    printf '#!/bin/bash\n'
    printf '%q ' "$@"
    printf '\nrc=$?\n'
    printf 'systemctl disable --now %q >/dev/null 2>&1 || true\n' "${unit}.timer"
    printf 'systemctl clean --what=state %q >/dev/null 2>&1 || true\n' "${unit}.timer"
    printf 'rm -f %q %q %q %q\n' \
      "$timer_file" "$service_file" "${VP_SYSTEMD_DIR}/timers.target.wants/${unit}.timer" "$script_path"
    printf 'systemctl daemon-reload >/dev/null 2>&1 || true\n'
    printf 'exit "$%s"\n' 'rc'
  } >"$script_path"
  umask "$prev_umask"
  chmod 700 "$script_path"

  local exec_script="${script_path//%/%%}"
  exec_script="${exec_script//\"/\\\"}"
  cat >"$service_file" <<EOF
[Unit]
Description=vps-pilot rollback (${name})

[Service]
Type=oneshot
ExecStart=/bin/bash "${exec_script}"
EOF
  chmod 644 "$service_file"

  local now target_epoch target_cal
  now="$(date -u +%s)"
  target_epoch=$((now + 10#$seconds))
  target_cal="$(vp__utc_calendar "$target_epoch")"
  cat >"$timer_file" <<EOF
[Unit]
Description=vps-pilot rollback timer (${name})

[Timer]
OnCalendar=${target_cal}
Persistent=true
RemainAfterElapse=no
AccuracySec=1s
Unit=${unit}.service

[Install]
WantedBy=timers.target
EOF
  chmod 644 "$timer_file"

  systemctl daemon-reload
  systemctl enable --now "${unit}.timer"
  vp_fact "rollback_unit_${name}" "$unit"
  vp_log "已安排持久回滚任务 ${unit}：${seconds}s 后（${target_cal}）执行：$*"
}

vp_cancel_rollback() {
  local name="$1"
  local unit="${VP_UNIT_PREFIX}-rollback-${name}"
  systemctl disable --now "${unit}.timer" >/dev/null 2>&1 || true
  systemctl stop "${unit}.service" >/dev/null 2>&1 || true
  systemctl clean --what=state "${unit}.timer" >/dev/null 2>&1 || true
  systemctl reset-failed "${unit}.service" "${unit}.timer" >/dev/null 2>&1 || true
  rm -f \
    "${VP_SYSTEMD_DIR}/${unit}.timer" \
    "${VP_SYSTEMD_DIR}/${unit}.service" \
    "${VP_SYSTEMD_DIR}/timers.target.wants/${unit}.timer" \
    "${VP_STATE_DIR}/rollback/${name}.sh"
  systemctl daemon-reload >/dev/null 2>&1 || true
}

vp_rollback_pending() {
  local name="$1"
  local unit="${VP_UNIT_PREFIX}-rollback-${name}"
  systemctl is-active --quiet "${unit}.timer" 2>/dev/null ||
    systemctl is-enabled --quiet "${unit}.timer" 2>/dev/null
}

vp_main() {
  set -Eeuo pipefail
  trap 'vp__on_err "$LINENO" "$BASH_COMMAND"' ERR
  mkdir -p "$VP_STATE_DIR"
  chmod 700 "$VP_STATE_DIR"

  if ! declare -F step_verify >/dev/null; then
    vp_fail E_STEP_INVALID "步骤缺少 step_verify"
  fi

  if [[ "${VP_MODE:-run}" == "verify" ]]; then
    step_verify
    printf '::result::ok\n'
    return 0
  fi

  if declare -F step_check >/dev/null && step_check; then
    vp_log "检查通过，已满足，跳过执行"
    step_verify
    printf '::result::satisfied\n'
    return 0
  fi

  if ! declare -F step_apply >/dev/null; then
    vp_fail E_STEP_INVALID "步骤缺少 step_apply"
  fi
  step_apply
  step_verify
  printf '::result::ok\n'
}
