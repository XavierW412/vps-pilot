# shellcheck shell=bash
# 把本工具生成的公钥加入登录用户的 authorized_keys（只追加，不改动已有的密钥）。
# 输入：SECRET_SSH_PUBLIC_KEY（一行 OpenSSH 格式公钥，以 "vps-pilot@<主机>" 结尾）、WITH_LOGIN_USER（默认 root）
# 部分厂商镜像在 sshd_config 里写了 PubkeyAuthentication no：这时写一个 drop-in 打开公钥登录
# （sshd 以第一次出现的值为准，sshd_config.d 在主文件开头被 Include），不影响密码登录。

KEY_PUBKEY_CONF=/etc/ssh/sshd_config.d/00-vps-pilot-pubkey.conf

key__home() {
  local entry
  # 用户不存在时输出空（由 step_apply 报 E_SSH_KEY_USER），不能让管道失败触发 ERR
  entry="$(getent passwd "${WITH_LOGIN_USER:-root}" || true)"
  printf '%s' "$entry" | cut -d: -f6
}

key__file() {
  printf '%s/.ssh/authorized_keys' "$(key__home)"
}

key__present() {
  local file
  file="$(key__file)"
  if [[ -f "$file" ]] && grep -Fx "$SECRET_SSH_PUBLIC_KEY" "$file" >/dev/null; then
    return 0
  fi
  return 1
}

# sshd 实际生效的配置是否允许公钥登录（先存变量再 grep，避免管道下游提前退出）
key__pubkey_enabled() {
  local effective
  effective="$(sshd -T 2>/dev/null || true)"
  if grep -Fx 'pubkeyauthentication no' <<<"$effective" >/dev/null; then
    return 1
  fi
  return 0
}

key__enable_pubkey() {
  grep -Eq '^\s*Include\s+/etc/ssh/sshd_config\.d/' /etc/ssh/sshd_config ||
    vp_fail E_SSHD_NO_INCLUDE "sshd_config 关闭了公钥登录，且没有包含 sshd_config.d 目录，需要人工处理"
  printf '%s\n' '# vps-pilot：厂商镜像关闭了公钥登录，这里重新打开（不影响密码登录）' \
    'PubkeyAuthentication yes' >"$KEY_PUBKEY_CONF"
  chmod 644 "$KEY_PUBKEY_CONF"
  if ! sshd -t; then
    rm -f "$KEY_PUBKEY_CONF"
    vp_fail E_SSHD_CONFIG "打开公钥登录后 sshd 配置校验失败，已撤销"
  fi
  # reload 不会断开已有连接
  os_ssh_reload_config
  vp_warn "sshd_config 关闭了公钥登录，已通过 ${KEY_PUBKEY_CONF} 重新打开（密码登录不受影响）"
}

step_check() {
  key__present && key__pubkey_enabled
}

step_apply() {
  [[ "$SECRET_SSH_PUBLIC_KEY" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+(\ .*)?$ ]] ||
    vp_fail E_SSH_KEY_FORMAT "公钥格式不正确"
  local user="${WITH_LOGIN_USER:-root}" home dir file
  home="$(key__home)"
  [[ -n "$home" && -d "$home" ]] || vp_fail E_SSH_KEY_USER "找不到用户 ${user} 的主目录"
  dir="${home}/.ssh"
  file="${dir}/authorized_keys"
  install -d -m 700 -o "$user" -g "$(id -gn "$user")" "$dir"
  touch "$file"
  # 文件末尾没有换行时先补一个，避免和上一行连在一起
  if [[ -s "$file" && -n "$(tail -c 1 "$file")" ]]; then
    printf '\n' >>"$file"
  fi
  if ! key__present; then
    printf '%s\n' "$SECRET_SSH_PUBLIC_KEY" >>"$file"
  fi
  chmod 600 "$file"
  chown "$user:$(id -gn "$user")" "$file"
  key__pubkey_enabled || key__enable_pubkey
}

step_verify() {
  key__present || vp_fail E_SSH_KEY_MISSING "authorized_keys 里没有找到公钥"
  key__pubkey_enabled || vp_fail E_SSH_PUBKEY_DISABLED "sshd 仍然关闭了公钥登录（PubkeyAuthentication no）"
  vp_fact ssh_key_installed 1
}
