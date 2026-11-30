# shellcheck shell=bash
# 从 VPS 上检测 Reality 伪装目标：必须支持 TLS 1.3 + HTTP/2（ALPN h2），并记录握手延迟。
# 输入：IN_REALITY_TARGET

step_apply() {
  local host="$IN_REALITY_TARGET" out
  [[ "$host" =~ ^[A-Za-z0-9.-]+$ ]] || vp_fail E_REALITY_TARGET_INVALID "目标不是合法域名：${host}"

  out="$(timeout 15 openssl s_client -connect "${host}:443" -servername "$host" -tls1_3 -alpn h2 \
    </dev/null 2>/dev/null || true)"
  if ! grep -Eq 'Protocol *: *TLSv1\.3|New, TLSv1\.3' <<<"$out"; then
    vp_fail E_REALITY_TARGET_TLS13 "${host} 不支持 TLS 1.3 或从 VPS 无法连接"
  fi
  if ! grep -q 'ALPN protocol: h2' <<<"$out"; then
    vp_fail E_REALITY_TARGET_H2 "${host} 不支持 HTTP/2（ALPN h2）"
  fi

  local t
  t="$(curl -o /dev/null -sS --max-time 10 -w '%{time_appconnect}' "https://${host}/" 2>/dev/null || echo "")"
  vp_fact reality_target_handshake_sec "${t:-unknown}"
  # 跳转到其他域名的目标不适合（例如 301 到另一个主域）
  local code
  code="$(curl -o /dev/null -sS --max-time 10 -w '%{http_code}' "https://${host}/" 2>/dev/null || echo 000)"
  vp_fact reality_target_http_code "$code"
}

step_verify() {
  true
}
