# shellcheck shell=bash
# 关闭密码登录，只允许密钥。
#
# 注意 sshd 配置的规则：同一个选项以“第一次出现的值”为准，sshd_config 开头会先 Include
# /etc/ssh/sshd_config.d/*.conf（按文件名排序）。云镜像常带 50-cloud-init.conf 写着
# PasswordAuthentication yes，所以我们的文件必须排在它前面：01-vps-pilot.conf。
#
# 前提：编排器已经用密钥成功登录过（common/ssh-key 的 switch 步骤），FACT_SSH_KEY_VERIFIED=1。

HARDEN_CONF=/etc/ssh/sshd_config.d/01-vps-pilot.conf

harden__want() {
  printf '%s\n' \
    '# 由 vps-pilot 生成（common/sshd-harden）。删除本文件并重载 ssh 即可恢复密码登录。' \
    'PasswordAuthentication no' \
    'KbdInteractiveAuthentication no' \
    'PermitRootLogin prohibit-password' \
    'PubkeyAuthentication yes'
}

harden__effective() {
  local t
  t="$(sshd -T 2>/dev/null)"
  grep -Fx 'passwordauthentication no' <<<"$t" >/dev/null &&
    grep -Fx 'kbdinteractiveauthentication no' <<<"$t" >/dev/null &&
    grep -Fx 'pubkeyauthentication yes' <<<"$t" >/dev/null
}

harden__ssh_unit() {
  if systemctl list-unit-files ssh.service >/dev/null 2>&1; then
    printf 'ssh'
  else
    printf 'sshd'
  fi
}

step_check() {
  [[ -f "$HARDEN_CONF" && "$(cat "$HARDEN_CONF")" == "$(harden__want)" ]] && harden__effective
}

step_apply() {
  if [[ "${FACT_SSH_KEY_VERIFIED:-0}" != "1" ]]; then
    vp_fail E_SSH_KEY_NOT_VERIFIED "还没有用密钥成功登录过，不能关闭密码登录（会导致失联）"
  fi
  grep -Eq '^\s*Include\s+/etc/ssh/sshd_config\.d/' /etc/ssh/sshd_config ||
    vp_fail E_SSHD_NO_INCLUDE "sshd_config 没有包含 sshd_config.d 目录，需要人工处理"

  local unit
  unit="$(harden__ssh_unit)"
  # 回滚：删除我们的配置并重载 sshd
  vp_schedule_rollback sshd "${WITH_ROLLBACK_SEC:-300}" \
    /bin/sh -c "rm -f ${HARDEN_CONF} && systemctl reload ${unit}"

  mkdir -p /etc/ssh/sshd_config.d
  harden__want >"$HARDEN_CONF"
  chmod 644 "$HARDEN_CONF"
  if ! sshd -t 2>/dev/null; then
    rm -f "$HARDEN_CONF"
    vp_cancel_rollback sshd
    vp_fail E_SSHD_CONFIG "sshd 配置校验失败，已撤销：$(sshd -t 2>&1 | tail -n 3)"
  fi
  # reload 不会断开已建立的连接
  systemctl reload "$unit"
}

step_verify() {
  harden__effective || vp_fail E_SSHD_HARDEN "sshd 实际配置仍允许密码登录：$(sshd -T 2>/dev/null | grep -E '^(passwordauthentication|kbdinteractiveauthentication) ')"
  vp_fact ssh_password_login 0
}
