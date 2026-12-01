# shellcheck shell=bash
# 把本工具生成的公钥加入登录用户的 authorized_keys（只追加，不改动已有的密钥）。
# 输入：SECRET_SSH_PUBLIC_KEY（一行 OpenSSH 格式公钥，以 "vps-pilot@<主机>" 结尾）、WITH_LOGIN_USER（默认 root）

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

step_check() {
  key__present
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
  printf '%s\n' "$SECRET_SSH_PUBLIC_KEY" >>"$file"
  chmod 600 "$file"
  chown "$user:$(id -gn "$user")" "$file"
}

step_verify() {
  key__present || vp_fail E_SSH_KEY_MISSING "authorized_keys 里没有找到公钥"
  # sshd 必须允许公钥登录（先存变量再 grep，避免管道下游提前退出）
  local effective
  effective="$(sshd -T 2>/dev/null || true)"
  if grep -Fx 'pubkeyauthentication no' <<<"$effective" >/dev/null; then
    vp_fail E_SSH_PUBKEY_DISABLED "sshd 关闭了公钥登录（PubkeyAuthentication no）"
  fi
  vp_fact ssh_key_installed 1
}
