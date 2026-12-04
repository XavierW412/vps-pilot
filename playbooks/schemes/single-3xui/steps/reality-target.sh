# shellcheck shell=bash
# 从 VPS 上检测 Reality 伪装目标（四重复检里的三项能在服务端做的都做）：
#   1) 必须支持 TLS 1.3 + HTTP/2（ALPN h2）；
#   2) 不能是 Cloudflare 前置的站点（否则回源会变成 CF 自己的证书链，且容易被当成“偷 CF”的肉鸡）；
#   3) 不能走国内 CDN（云上贵州 / 境内 CDN / 回源到国内，境外访问会绕路且证书不一致）。
# 第四项“中国大陆可直连”没法从境外 VPS 验证，靠候选域名本身保证，最终以客户端实测为准。
# 输入：IN_REALITY_TARGET

# 国内 CDN 常见的 CNAME 后缀（命中任一即判定为走国内 CDN）
RT_CN_CDN_PATTERNS='kunlun|wscloudcdn|wscdns|cdngd|jomodns|lxdns|chinacache|wangsu|aliyuncs|aliyun|myqcloud|qcloud|bdcloud|baidubce|tencent-cloud|cdntip|21vianet'

# 目标的 CNAME 链（dig 优先，没有 dig 用 host；都没有就输出空，只告警）
rt__cname() {
  local host="$1" out=""
  if vp_have dig; then
    out="$(dig +short CNAME "$host" 2>/dev/null </dev/null | sed -n '1,5p')"
  elif vp_have host; then
    out="$(host -t CNAME "$host" 2>/dev/null </dev/null | awk '/is an alias for|alias for/ {print $NF}' | sed -n '1,5p')"
  fi
  printf '%s' "$out"
}

step_apply() {
  local host="$IN_REALITY_TARGET" out headers cname
  [[ "$host" =~ ^[A-Za-z0-9.-]+$ ]] || vp_fail E_REALITY_TARGET_INVALID "目标不是合法域名：${host}"

  out="$(timeout 15 openssl s_client -connect "${host}:443" -servername "$host" -tls1_3 -alpn h2 \
    </dev/null 2>/dev/null || true)"
  if ! grep -Eq 'Protocol *: *TLSv1\.3|New, TLSv1\.3' <<<"$out"; then
    vp_fail E_REALITY_TARGET_TLS13 "${host} 不支持 TLS 1.3 或从 VPS 无法连接"
  fi
  if ! grep -q 'ALPN protocol: h2' <<<"$out"; then
    vp_fail E_REALITY_TARGET_H2 "${host} 不支持 HTTP/2（ALPN h2）"
  fi

  # Cloudflare 前置：响应头里有 cf-ray 或 server: cloudflare
  headers="$(curl -o /dev/null -sS -D - --max-time 10 "https://${host}/" 2>/dev/null || true)"
  if grep -Eqi '^(cf-ray|server: *cloudflare)' <<<"$headers"; then
    vp_fail E_REALITY_TARGET_CDN "${host} 是 Cloudflare 前置的站点（响应头有 cf-ray / server: cloudflare）。换一个非 CDN 的原站域名"
  fi

  # 国内 CDN：CNAME 命中常见国内 CDN 后缀
  cname="$(rt__cname "$host" | tr '[:upper:]' '[:lower:]')"
  if [[ -n "$cname" ]] && grep -Eqi "$RT_CN_CDN_PATTERNS" <<<"$cname"; then
    vp_fail E_REALITY_TARGET_CN_CDN "${host} 走国内 CDN（CNAME：$(tr '\n' ' ' <<<"$cname")）。境外 VPS 回源会绕路、证书也可能不一致，换一个原站域名"
  fi
  if [[ -z "$cname" ]]; then
    vp_warn "本机没有 dig / host，跳过了 ${host} 的国内 CDN 检查（CNAME）"
  else
    vp_fact reality_target_cname "$(tr '\n' ' ' <<<"$cname" | sed 's/ *$//')"
  fi

  local t code
  t="$(curl -o /dev/null -sS --max-time 10 -w '%{time_appconnect}' "https://${host}/" 2>/dev/null || echo "")"
  vp_fact reality_target_handshake_sec "${t:-unknown}"
  # 跳到别的域名（主域 301 到 www. 是正常的，只提示；跳到完全不同的站点不适合做目标）
  code="$(curl -o /dev/null -sS --max-time 10 -w '%{http_code}' "https://${host}/" 2>/dev/null || echo 000)"
  vp_fact reality_target_http_code "$code"
  local final_host
  final_host="$(curl -o /dev/null -sS --max-time 10 -w '%{url_effective}' "https://${host}/" 2>/dev/null || echo "")"
  if [[ -n "$final_host" ]]; then
    local eff_host
    eff_host="$(sed -E 's#^https?://([^/:]+).*#\1#' <<<"$final_host")"
    if [[ "$eff_host" != "$host" && "$eff_host" != "www.${host}" && "www.${eff_host}" != "$host" ]]; then
      vp_warn "${host} 会跳转到 ${eff_host}：如果跳转后不是同一个站点，主动探测可能暴露异常，建议直接填最终域名"
    fi
  fi
}

step_verify() {
  true
}
