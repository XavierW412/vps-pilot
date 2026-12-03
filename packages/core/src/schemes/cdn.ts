import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import {
  CloudflareClient,
  CloudflareError,
  type FetchLike,
  type KeyGen,
} from '../cloudflare/client.js';
import { failed, outcome, type RunContext, secretsOfRole } from '../engine/context.js';
import { registerLocalAction } from '../engine/runner.js';
import { cloudflareSecretKeys } from '../secrets/keys.js';
import { addSecretValue } from '../secrets/redact.js';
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

let keygenImpl: KeyGen | undefined;
/** 测试用：注入固定的私钥 / CSR（不依赖随机数与 openssl）。 */
export function setCdnKeygen(k: KeyGen | undefined): void {
  keygenImpl = k;
}

function cfFailure(err: unknown) {
  if (err instanceof CloudflareError) return failed(err.code, err.message);
  return failed('E_CF_API', err instanceof Error ? err.message : String(err));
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
  const warnings: string[] = [];
  // 域名一确定就记进密钥库并登记脱敏（带角色前缀避免多出口互相覆盖）：之后任何一步失败，重跑都用同一个子域名
  ctx.redactor.add(`${ctx.role}.cdnHostname`, hostname);
  if (prevHost !== hostname) {
    await ctx.vault.set(vkey(ctx, 'cdnHostname'), hostname);
    ctx.secrets.cdnHostname = hostname;
    if (prevHost) {
      warnings.push(
        `CDN 域名从 ${prevHost} 变成了 ${hostname}：旧域名的 DNS 记录不会自动删除，可到 Cloudflare 手动删除`,
      );
    }
  }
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
    const rec = await client.upsertDnsRecord(
      zone,
      { name: hostname, content: ip, proxied: true },
      // 只有本工具之前为这个域名成功创建 / 更新过记录，才允许覆盖内容不同的同名 A 记录
      { ownedByUs: ctx.secrets.cdnDnsHost === hostname },
    );
    if (ctx.secrets.cdnDnsHost !== hostname) {
      await ctx.vault.set(vkey(ctx, 'cdnDnsHost'), hostname);
      ctx.secrets.cdnDnsHost = hostname;
    }
    log.push(
      `DNS：${hostname} → 出口机 IPv4（已开启 Cloudflare 代理），${rec.created ? '已创建' : '已更新'}`,
    );
  } catch (err) {
    return cfFailure(err);
  }

  let expires = reusableCert(ctx.secrets.cdnCert, ctx.secrets.cdnKey, hostname);
  if (expires) {
    log.push(`复用已有的 Origin CA 证书（主机名一致，到期 ${expires}）`);
    addSecretValue(ctx.redactor, `${ctx.role}.cdnKey`, ctx.secrets.cdnKey);
  } else {
    try {
      const issued = await client.issueOriginCert(hostname, 5475, keygenImpl);
      const cert = issued.certificate.trim();
      const key = issued.privateKey.trim();
      // Cloudflare 的格式：2041-12-01 00:00:00 +0000 UTC
      const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(issued.expiresOn);
      expires = m ? `${m[1]}T${m[2]}Z` : issued.expiresOn;
      addSecretValue(ctx.redactor, `${ctx.role}.cdnKey`, key);
      await ctx.vault.setMany({
        [vkey(ctx, 'cdnCert')]: cert,
        [vkey(ctx, 'cdnKey')]: key,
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
  return outcome('ok', {
    warnings,
    facts: { cdn_hostname: hostname, cdn_cert_expires: expires as string },
    log,
  });
}

registerLocalAction('cdn-prepare', (ctx) => cdnPrepare(ctx));

/** 回源探测失败时对状态码的说明；返回 undefined 表示不是已知的失败（由调用方判断是否成功）。 */
export function describeCfStatus(status: number, mitigated = false): string | undefined {
  if (mitigated) {
    return `${status}：被 Cloudflare 的安全功能拦截（响应带 cf-mitigated 头，多半是 Bot Fight Mode / 挑战页）。到 Cloudflare 关闭 Bot Fight Mode，或为该域名放行`;
  }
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
    case 502:
    case 504:
      return `${status}：Cloudflare 从出口机拿到错误响应或等待超时（回源问题）。检查 xray / 3x-ui 是否正常、回源端口是否可达`;
    case 503:
      return '503：Cloudflare 暂时无法提供服务（多半是 Under Attack 模式 / 限流，或回源不可用）。关闭 Under Attack 模式后重试，并检查出口机';
    case 403:
      return '403：请求被拒绝（Cloudflare 防火墙规则 / Bot Fight Mode，或出口机拒绝）。关闭 Bot Fight Mode 与相关防火墙规则后重试';
    default:
      return status >= 520 && status <= 530 ? `${status}：Cloudflare 回源失败` : undefined;
  }
}

/**
 * 从本机经 Cloudflare 访问入口（路径不带结尾 /，xray 对不是 XHTTP 会话的请求返回 400 / 404）。
 * 只有 400 / 404 且响应没有 cf-mitigated 头才算回源成功（说明请求到了 xray）；其他状态都判失败并说明原因。
 */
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
      const mitigated = res.headers.get('cf-mitigated') !== null;
      const why = describeCfStatus(res.status, mitigated);
      if (why)
        return failed('E_CDN_PROBE_ORIGIN', `经 Cloudflare 访问 ${hostname}:${port} 失败：${why}`);
      if ((res.status === 400 || res.status === 404) && !mitigated) {
        return outcome('ok', {
          facts: { cdn_probe: 'ok' },
          log: [`经 Cloudflare 访问 ${hostname}:${port} 成功（HTTP ${res.status}，回源可达）`],
        });
      }
      return failed(
        'E_CDN_PROBE_ORIGIN',
        `经 Cloudflare 访问 ${hostname}:${port} 得到意外的响应 HTTP ${res.status}（期望 xray 对非 XHTTP 请求返回 400 / 404）。` +
          '可能是域名没有指向出口机、被 Cloudflare 规则改写，或回源到了别的服务',
      );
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
