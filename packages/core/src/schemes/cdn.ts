import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { CloudflareClient, CloudflareError, type FetchLike } from '../cloudflare/client.js';
import { failed, outcome, type RunContext, secretsOfRole } from '../engine/context.js';
import { registerLocalAction } from '../engine/runner.js';
import { cloudflareSecretKeys } from '../secrets/keys.js';
import { deploySecretKey } from '../store/deployments.js';

/** 子域名前缀：普通、不像代理的名字（避免 vpn / proxy / node 之类）。 */
export const CDN_SUBDOMAIN_PREFIXES = ['static', 'img', 'cdn', 'assets', 'media', 'files'];
/** 生成的子域名里不允许出现的敏感词。 */
export const CDN_FORBIDDEN_WORDS = ['vpn', 'proxy', 'node', 'v2ray', 'xray', 'tunnel'];

/** 随机子域名：<前缀>-<4 位十六进制>。 */
export function randomCdnSubdomain(rand: (n: number) => Buffer = randomBytes): string {
  const b = rand(3);
  const prefix = CDN_SUBDOMAIN_PREFIXES[(b[0] as number) % CDN_SUBDOMAIN_PREFIXES.length];
  const hex = (((b[1] as number) << 8) | (b[2] as number)).toString(16).padStart(4, '0');
  return `${prefix}-${hex}`;
}

/** 证书至少还有这么多天有效期才复用。 */
const REUSE_MIN_DAYS = 30;

/**
 * 已有证书能否复用：证书与私钥成对、包含该主机名、至少还有 30 天有效期。
 * 返回到期时间（ISO），不能复用返回 undefined。
 */
export function reusableCert(
  certPem: string | undefined,
  keyPem: string | undefined,
  hostname: string,
  now = Date.now(),
): string | undefined {
  if (!certPem || !keyPem) return undefined;
  try {
    const cert = new X509Certificate(certPem);
    if (!cert.checkHost(hostname)) return undefined;
    if (!cert.checkPrivateKey(createPrivateKey(keyPem))) return undefined;
    const end = new Date(cert.validTo).getTime();
    if (!(end - now > REUSE_MIN_DAYS * 86_400_000)) return undefined;
    return new Date(end).toISOString();
  } catch {
    return undefined;
  }
}

let fetchImpl: FetchLike | undefined;
/** 测试用：注入假 fetch（本地动作里所有网络请求都走它）。传 undefined 恢复默认。 */
export function setCdnFetch(f: FetchLike | undefined): void {
  fetchImpl = f;
}

function cfFailure(err: unknown) {
  if (err instanceof CloudflareError) return failed(err.code, err.message);
  return failed('E_CF_API', err instanceof Error ? err.message : String(err));
}

/** 把 PEM 的每一行也登记进脱敏器（日志按行输出，整段匹配会漏掉单行）。 */
function registerPem(ctx: RunContext, name: string, pem: string): void {
  ctx.redactor.add(name, pem);
  pem.split('\n').forEach((line, i) => {
    if (line && !line.startsWith('-----')) ctx.redactor.add(`${name}.line${i}`, line.trim());
  });
}

/** 本角色在密钥库里的 CDN 密钥键。 */
const vkey = (ctx: RunContext, name: string) =>
  deploySecretKey(ctx.host.id, ctx.scheme.def.id, name);

export async function cdnPrepare(ctx: RunContext, fetcher?: FetchLike) {
  const cdn = ctx.cdn;
  if (!cdn?.domain)
    return failed('E_CDN_DOMAIN', '计划里没有 cdn.domain（托管在 Cloudflare 的域名）');
  const token = await ctx.vault.get(cloudflareSecretKeys.apiToken);
  if (!token) {
    return failed(
      'E_CF_TOKEN_MISSING',
      '密钥库里没有 Cloudflare API Token（cloudflare/api-token）',
    );
  }
  ctx.redactor.add('cloudflareApiToken', token);
  const ip = ctx.facts.public_ipv4;
  if (!ip)
    return failed('E_CDN_NO_IP', '没有出口机的公网 IPv4（事实 public_ipv4），无法创建 DNS 记录');

  // 子域名：计划里写了就用；否则沿用上次（密钥库）；都没有才随机生成
  const prevHost = ctx.secrets.cdnHostname;
  const sub =
    cdn.subdomain ??
    (prevHost?.endsWith(`.${cdn.domain}`)
      ? prevHost.slice(0, -(cdn.domain.length + 1))
      : undefined) ??
    randomCdnSubdomain();
  const hostname = `${sub}.${cdn.domain}`;
  const log: string[] = [];
  const client = new CloudflareClient(token, fetcher ?? fetchImpl);

  let zone: string;
  try {
    zone = await client.zoneId(cdn.domain);
    const mode = await client.getSslMode(zone);
    if (mode !== 'strict') {
      if (!cdn.setSslStrict) {
        return failed(
          'E_CF_SSL_NOT_STRICT',
          `域名 ${cdn.domain} 的 Cloudflare SSL/TLS 模式是 ${mode}，需要 Full (strict)。` +
            '到 Cloudflare 把 SSL/TLS 模式设为 Full (strict)，或在计划里设置 cdn.setSslStrict: true 让工具修改' +
            '（这是整个域名的设置，会影响该域名下的其他站点）',
        );
      }
      await client.setSslMode(zone, 'strict');
      log.push(
        `已把 ${cdn.domain} 的 SSL/TLS 模式从 ${mode} 改为 Full (strict)（cdn.setSslStrict）`,
      );
    }
    const rec = await client.upsertDnsRecord(zone, { name: hostname, content: ip, proxied: true });
    log.push(
      `DNS：${hostname} → 出口机 IPv4（已开启 Cloudflare 代理），${rec.created ? '已创建' : '已更新'}`,
    );
  } catch (err) {
    return cfFailure(err);
  }

  let expires = reusableCert(ctx.secrets.cdnCert, ctx.secrets.cdnKey, hostname);
  if (expires) {
    log.push(`复用已有的 Origin CA 证书（主机名一致，到期 ${expires}）`);
    registerPem(ctx, 'cdnKey', ctx.secrets.cdnKey as string);
  } else {
    try {
      const issued = await client.issueOriginCert(hostname);
      const cert = issued.certificate.trim();
      const key = issued.privateKey.trim();
      // Cloudflare 的格式：2041-12-01 00:00:00 +0000 UTC
      const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(issued.expiresOn);
      expires = m ? `${m[1]}T${m[2]}Z` : issued.expiresOn;
      registerPem(ctx, 'cdnKey', key);
      await ctx.vault.setMany({
        [vkey(ctx, 'cdnCert')]: cert,
        [vkey(ctx, 'cdnKey')]: key,
        [vkey(ctx, 'cdnHostname')]: hostname,
      });
      ctx.secrets.cdnCert = cert;
      ctx.secrets.cdnKey = key;
      log.push(
        `已申请 Origin CA 证书（ECDSA，到期 ${expires}）。Cloudflare 不会提醒到期，请在到期前重新部署`,
      );
    } catch (err) {
      return cfFailure(err);
    }
  }
  if (ctx.secrets.cdnHostname !== hostname) {
    await ctx.vault.set(vkey(ctx, 'cdnHostname'), hostname);
    ctx.secrets.cdnHostname = hostname;
  }
  return outcome('ok', {
    facts: { cdn_hostname: hostname, cdn_cert_expires: expires as string },
    log,
  });
}

registerLocalAction('cdn-prepare', (ctx) => cdnPrepare(ctx));

/** 回源探测的结果说明（52x 的原因）。 */
export function describeCfStatus(status: number): string | undefined {
  switch (status) {
    case 521:
      return '521：Cloudflare 连不上出口机（源站拒绝连接）。检查 xray 是否在监听回源端口、CDN 端口是否只放行了 Cloudflare 网段';
    case 522:
      return '522：Cloudflare 连接出口机超时。检查云厂商安全组是否放行回源端口（TCP，对 Cloudflare 网段）';
    case 523:
      return '523：Cloudflare 找不到出口机（DNS 记录的 IP 不对）';
    case 525:
    case 526:
      return `${status}：Cloudflare 与出口机的 SSL 握手 / 证书校验失败。检查域名的 SSL/TLS 模式是 Full (strict)、Origin CA 证书与域名一致且未过期`;
    default:
      return status >= 520 && status <= 530 ? `${status}：Cloudflare 回源失败` : undefined;
  }
}

/** 从本机经 Cloudflare 访问入口：只要不是 52x 就说明回源成功（XHTTP 对非法请求的具体响应码不重要）。 */
export async function cdnProbe(
  ctx: RunContext,
  withParams: Record<string, string>,
  fetcher: FetchLike = fetchImpl ?? ((u, i) => fetch(u, i)),
) {
  // 出口角色：single 是本角色；relay-landing 的 finish 阶段在 local 上下文里，出口是 landing
  const exitRole = withParams.exitRole ?? ctx.role;
  const hostname = ctx.state.facts[exitRole]?.cdn_hostname;
  const port = Number(withParams.cdnPort ?? ctx.state.inputs.cdnPort);
  const path = secretsOfRole(ctx, exitRole).cdnPath;
  if (!hostname || !Number.isInteger(port) || !path) {
    return failed('E_CDN_PROBE', '缺少 CDN 探测参数（cdn_hostname / cdnPort / cdnPath）');
  }
  const url = `https://${hostname}:${port}/${path}`;
  // Cloudflare 刚创建的记录可能还没生效：最多尝试 3 次
  let lastErr = '';
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetcher(url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      const why = describeCfStatus(res.status);
      if (why)
        return failed('E_CDN_PROBE_ORIGIN', `经 Cloudflare 访问 ${hostname}:${port} 失败：${why}`);
      return outcome('ok', {
        facts: { cdn_probe: 'ok' },
        log: [`经 Cloudflare 访问 ${hostname}:${port} 成功（HTTP ${res.status}，回源可达）`],
      });
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      if (i < 2) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  return failed(
    'E_CDN_PROBE_NET',
    `从本机访问 ${hostname}:${port} 失败：${lastErr}。可能是 DNS 还没生效，或本机网络无法连到 Cloudflare 的该端口`,
  );
}

registerLocalAction('cdn-probe', (ctx, _step, w) => cdnProbe(ctx, w));
