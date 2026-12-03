import { X509Certificate } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { fakeCloudflare } from '../cloudflare/fake-cloudflare.js';
import { TEST_CERT_1, TEST_KEY_1, TEST_KEY_2, testKeygen } from '../cloudflare/test-fixtures.js';
import { makeHarness } from '../engine/test-helpers.js';
import { cloudflareSecretKeys } from '../secrets/keys.js';
import { isRevealable, Redactor } from '../secrets/redact.js';
import {
  CDN_FORBIDDEN_WORDS,
  CDN_SUBDOMAIN_PREFIXES,
  cdnPrepare,
  cdnProbe,
  describeCfStatus,
  randomCdnSubdomain,
  reusableCert,
  setCdnFetch,
  setCdnKeygen,
} from './cdn.js';

const TOKEN = 'cf-token-SECRET-0123456789';

beforeEach(() => setCdnKeygen(testKeygen));
afterEach(() => {
  setCdnFetch(undefined);
  setCdnKeygen(undefined);
});

async function ctxFor(over: {
  cdn?: Record<string, unknown>;
  secrets?: Record<string, string>;
  facts?: Record<string, string>;
  withToken?: boolean;
}) {
  const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
  if (over.withToken !== false) await h.vault.set(cloudflareSecretKeys.apiToken, TOKEN);
  const redactor = new Redactor();
  const logs: string[] = [];
  const ctx = {
    role: 'main',
    host: { id: 'solo', address: '10.0.0.9' },
    scheme: { def: { id: 'single-3xui' } },
    vault: h.vault,
    redactor,
    secrets: { ...(over.secrets ?? {}) },
    facts: { public_ipv4: '203.0.113.7', ...(over.facts ?? {}) },
    cdn: { domain: 'example.com', ...(over.cdn ?? {}) },
    log: (l: string) => logs.push(l),
  } as never;
  return { ctx: ctx as unknown as Parameters<typeof cdnPrepare>[0], h, redactor, logs };
}

describe('子域名生成', () => {
  it('<前缀>-<4 位十六进制>，不含 vpn / proxy / node 等敏感词，且随机', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const s = randomCdnSubdomain();
      expect(s).toMatch(/^[a-z]+-[0-9a-f]{4}$/);
      expect(CDN_SUBDOMAIN_PREFIXES).toContain(s.split('-')[0]);
      for (const w of CDN_FORBIDDEN_WORDS) expect(s).not.toContain(w);
      seen.add(s);
    }
    expect(seen.size).toBeGreaterThan(100);
    for (const p of CDN_SUBDOMAIN_PREFIXES) {
      for (const w of CDN_FORBIDDEN_WORDS) expect(p).not.toContain(w);
    }
  });
});

const priorOf = async (c: Awaited<ReturnType<typeof ctxFor>>, host: string) => ({
  cdnCert: (await c.h.vault.get('deploy/solo/single-3xui/cdnCert')) as string,
  cdnKey: (await c.h.vault.get('deploy/solo/single-3xui/cdnKey')) as string,
  cdnHostname: host,
  cdnDnsHost: host,
});

describe('cdn-prepare', () => {
  it('首次：取 zone、检查 SSL、创建 A 记录（proxied）、申请证书并存密钥库；事实带回域名与到期时间', async () => {
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    const { ctx, h } = await ctxFor({ cdn: { subdomain: 'static-1a2b' } });
    const r = await cdnPrepare(ctx);
    expect(r.status, r.error?.message).toBe('ok');
    expect(r.facts.cdn_hostname).toBe('static-1a2b.example.com');
    expect(r.facts.cdn_cert_expires).toBe('2041-12-01T00:00:00Z');
    expect(cf.dns.get('static-1a2b.example.com')?.content).toBe('203.0.113.7');
    const dnsPost = cf.calls.find((c) => c.method === 'POST' && c.path.endsWith('/dns_records'));
    expect(dnsPost?.body).toMatchObject({ type: 'A', proxied: true, content: '203.0.113.7' });
    expect(await h.vault.get('deploy/solo/single-3xui/cdnCert')).toBe(TEST_CERT_1);
    expect(await h.vault.get('deploy/solo/single-3xui/cdnKey')).toBe(TEST_KEY_1);
    expect(await h.vault.get('deploy/solo/single-3xui/cdnHostname')).toBe(
      'static-1a2b.example.com',
    );
    expect(await h.vault.get('deploy/solo/single-3xui/cdnDnsHost')).toBe('static-1a2b.example.com');
    expect((ctx as unknown as { secrets: Record<string, string> }).secrets.cdnKey).toBe(TEST_KEY_1);
    expect(cf.calls.some((c) => c.method === 'PATCH')).toBe(false);
    for (const c of cf.calls) expect(c.auth).toBe(`Bearer ${TOKEN}`);
  });

  it('证书申请失败（403）后重跑：子域名不变、DNS 只创建一次、再次更新而不是新建', async () => {
    const bad = fakeCloudflare({ certStatus: 403 });
    setCdnFetch(bad.f);
    const first = await ctxFor({});
    const r1 = await cdnPrepare(first.ctx);
    expect(r1.error?.code).toBe('E_CF_PERMISSION');
    expect(r1.error?.message).toContain('SSL and Certificates:Edit');
    // 失败时域名已经记进密钥库（先于任何 Cloudflare 调用），DNS 已建
    const host = (await first.h.vault.get('deploy/solo/single-3xui/cdnHostname')) as string;
    expect(host).toMatch(/^[a-z]+-[0-9a-f]{4}\.example\.com$/);
    expect(
      bad.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/dns_records')),
    ).toHaveLength(1);

    // 权限补上后重跑（同一个密钥库 / 假 Cloudflare 状态）：同一个子域名
    const good = fakeCloudflare({ seedDns: [] });
    good.dns.set(host, { id: 'r1', type: 'A', content: '203.0.113.7' });
    setCdnFetch(good.f);
    const second = await ctxFor({
      secrets: { cdnHostname: host, cdnDnsHost: host },
    });
    const r2 = await cdnPrepare(second.ctx);
    expect(r2.status, r2.error?.message).toBe('ok');
    expect(r2.facts.cdn_hostname).toBe(host);
    expect(
      good.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/dns_records')),
    ).toHaveLength(0);
    expect(good.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });

  it('域名一确定就登记脱敏（首次与续跑一致）', async () => {
    setCdnFetch(fakeCloudflare({ certStatus: 403 }).f);
    const c = await ctxFor({});
    await cdnPrepare(c.ctx);
    const host = (await c.h.vault.get('deploy/solo/single-3xui/cdnHostname')) as string;
    expect(c.redactor.redact(`访问 ${host}`)).toBe('访问 {{secret:main.cdnHostname}}');
  });

  it('没有写子域名：随机生成；续跑沿用（密钥库里记着），证书复用不再申请', async () => {
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    const first = await ctxFor({});
    const r1 = await cdnPrepare(first.ctx);
    expect(r1.status, r1.error?.message).toBe('ok');
    const host = r1.facts.cdn_hostname as string;
    expect(host).toMatch(/^[a-z]+-[0-9a-f]{4}\.example\.com$/);

    const certCallsBefore = cf.calls.filter((c) => c.path === '/certificates').length;
    const second = await ctxFor({ secrets: await priorOf(first, host) });
    const r2 = await cdnPrepare(second.ctx);
    expect(r2.status, r2.error?.message).toBe('ok');
    expect(r2.facts.cdn_hostname).toBe(host);
    expect(cf.calls.filter((c) => c.path === '/certificates').length).toBe(certCallsBefore);
    expect(r2.log.join('\n')).toContain('复用已有的 Origin CA 证书');
    expect(cf.calls.filter((c) => c.method === 'PUT').length).toBe(1);
  });

  it('证书复用条件：主机名不一致 / 临近到期 / 私钥不成对 / 无内容 都不复用', () => {
    const end = new Date(new X509Certificate(TEST_CERT_1).validTo).getTime();
    const now = Date.now();
    expect(reusableCert(TEST_CERT_1, TEST_KEY_1, 'img-0001.example.com', now)).toBeDefined();
    expect(reusableCert(TEST_CERT_1, TEST_KEY_1, 'img-0001.other.org', now)).toBeUndefined();
    expect(
      reusableCert(TEST_CERT_1, TEST_KEY_1, 'img-0001.example.com', end - 10 * 86_400_000),
    ).toBeUndefined();
    expect(reusableCert(TEST_CERT_1, TEST_KEY_2, 'img-0001.example.com', now)).toBeUndefined();
    expect(reusableCert(undefined, TEST_KEY_1, 'img-0001.example.com')).toBeUndefined();
    expect(reusableCert('garbage', 'garbage', 'img-0001.example.com')).toBeUndefined();
  });

  it('子域名变了（计划里改了）-> 域名不匹配证书时重新申请；旧域名的 DNS 记录给出警告', async () => {
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    // 证书只对 other.org 有效（固定证书是 *.example.com），所以换到 other.org 的域名必须重新申请
    const prior = {
      cdnCert: TEST_CERT_1,
      cdnKey: TEST_KEY_1,
      cdnHostname: 'img-0001.example.com',
      cdnDnsHost: 'img-0001.example.com',
    };
    const b = await ctxFor({ cdn: { domain: 'other.org', subdomain: 'img-0002' }, secrets: prior });
    const r = await cdnPrepare(b.ctx);
    expect(r.facts.cdn_hostname).toBe('img-0002.other.org');
    expect(cf.calls.filter((c) => c.path === '/certificates')).toHaveLength(1);
    expect(r.warnings.join('\n')).toContain('旧域名的 DNS 记录不会自动删除');
  });

  it('SSL 模式不是 strict：不擅自修改，E_CF_SSL_NOT_STRICT（给出两种处理办法），且不创建 DNS / 证书', async () => {
    const cf = fakeCloudflare({ ssl: 'full' });
    setCdnFetch(cf.f);
    const { ctx } = await ctxFor({});
    const r = await cdnPrepare(ctx);
    expect(r.error?.code).toBe('E_CF_SSL_NOT_STRICT');
    expect(r.error?.message).toContain('Full (strict)');
    expect(r.error?.message).toContain('cdn.setSslStrict: true');
    expect(cf.calls.some((c) => c.method === 'PATCH' || c.method === 'POST')).toBe(false);
  });

  it('setSslStrict: true：调用修改再继续', async () => {
    const cf = fakeCloudflare({ ssl: 'flexible' });
    setCdnFetch(cf.f);
    const { ctx } = await ctxFor({ cdn: { setSslStrict: true } });
    const r = await cdnPrepare(ctx);
    expect(r.status, r.error?.message).toBe('ok');
    expect(cf.ssl()).toBe('strict');
    expect(r.log.join('\n')).toContain('flexible');
  });

  it('同名记录冲突：别人的 A 记录 / CNAME / AAAA 都不覆盖，E_CF_DNS_CONFLICT', async () => {
    for (const seed of [
      { name: 'static-1a2b.example.com', type: 'A', content: '198.51.100.1' },
      { name: 'static-1a2b.example.com', type: 'CNAME', content: 'foo.example.net' },
      { name: 'static-1a2b.example.com', type: 'AAAA', content: '2001:db8::1' },
    ]) {
      const cf = fakeCloudflare({ seedDns: [seed] });
      setCdnFetch(cf.f);
      const { ctx } = await ctxFor({ cdn: { subdomain: 'static-1a2b' } });
      const r = await cdnPrepare(ctx);
      expect(r.error?.code, seed.type).toBe('E_CF_DNS_CONFLICT');
      expect(cf.calls.some((c) => c.method === 'PUT' || c.method === 'POST')).toBe(false);
    }
    // 内容正好是出口 IP 的 A 记录：直接更新（幂等）
    const same = fakeCloudflare({
      seedDns: [{ name: 'static-1a2b.example.com', type: 'A', content: '203.0.113.7' }],
    });
    setCdnFetch(same.f);
    expect(
      (await cdnPrepare((await ctxFor({ cdn: { subdomain: 'static-1a2b' } })).ctx)).status,
    ).toBe('ok');
    // 本工具之前为该域名建过记录（cdnDnsHost），出口 IP 变了 -> 允许更新
    const mine = fakeCloudflare({
      seedDns: [{ name: 'static-1a2b.example.com', type: 'A', content: '198.51.100.1' }],
    });
    setCdnFetch(mine.f);
    const c = await ctxFor({
      cdn: { subdomain: 'static-1a2b' },
      secrets: { cdnDnsHost: 'static-1a2b.example.com' },
    });
    expect((await cdnPrepare(c.ctx)).status).toBe('ok');
    expect(mine.dns.get('static-1a2b.example.com')?.content).toBe('203.0.113.7');
  });

  it('域名不在账号下 / 没有 Token / 没有公网 IP', async () => {
    setCdnFetch(fakeCloudflare({ zone: false }).f);
    expect((await cdnPrepare((await ctxFor({})).ctx)).error?.code).toBe('E_CF_ZONE_NOT_FOUND');
    expect((await cdnPrepare((await ctxFor({ withToken: false })).ctx)).error?.code).toBe(
      'E_CF_TOKEN_MISSING',
    );
    expect((await cdnPrepare((await ctxFor({ facts: { public_ipv4: '' } })).ctx)).error?.code).toBe(
      'E_CDN_NO_IP',
    );
  });

  it('失败信息里没有 Token', async () => {
    setCdnFetch(async () => new Response('{}', { status: 403 }));
    const r = await cdnPrepare((await ctxFor({})).ctx);
    expect(r.error?.code).toBe('E_CF_PERMISSION');
    expect(r.error?.message).not.toContain(TOKEN);
  });

  it('私钥登记进脱敏器（整段和每一行）', async () => {
    setCdnFetch(fakeCloudflare().f);
    const c = await ctxFor({});
    await cdnPrepare(c.ctx);
    const body = TEST_KEY_1.split('\n')[1] as string;
    expect(c.redactor.redact(`line: ${body}`)).not.toContain(body);
    expect(c.redactor.redact(TEST_KEY_1)).not.toContain('MIG');
  });

  it('多出口：两台落地机共享 Redactor 时各自私钥（含每行）与子域名互不覆盖，且 *.cdnKey 不可还原', async () => {
    setCdnFetch(fakeCloudflare().f);
    const h = await makeHarness({
      root: playbooksDir(),
      hosts: { 'h-rack': '10.0.0.2', 'h-lisa': '10.0.0.3' },
    });
    await h.vault.set(cloudflareSecretKeys.apiToken, TOKEN);
    const sharedRedactor = new Redactor();

    const makeCtx = (role: string, hostId: string, ip: string, subdomain: string) =>
      ({
        role,
        host: { id: hostId, address: ip },
        scheme: { def: { id: 'relay-landing' } },
        vault: h.vault,
        redactor: sharedRedactor,
        secrets: {},
        facts: { public_ipv4: ip },
        cdn: { domain: 'example.com', subdomain },
        log: () => {},
      }) as unknown as Parameters<typeof cdnPrepare>[0];

    setCdnKeygen(() => ({ privateKeyPem: TEST_KEY_1, csrPem: 'CSR-1' }));
    const r1 = await cdnPrepare(makeCtx('landing:rack', 'h-rack', '203.0.113.1', 'static-1111'));
    expect(r1.status, r1.error?.message).toBe('ok');

    setCdnKeygen(() => ({ privateKeyPem: TEST_KEY_2, csrPem: 'CSR-2' }));
    const r2 = await cdnPrepare(makeCtx('landing:lisa', 'h-lisa', '203.0.113.2', 'assets-2222'));
    expect(r2.status, r2.error?.message).toBe('ok');

    // 两台机器各自的子域名都被脱敏，互不覆盖
    const redactedHosts = sharedRedactor.redact(
      'rack=static-1111.example.com lisa=assets-2222.example.com',
    );
    expect(redactedHosts).toBe(
      'rack={{secret:landing:rack.cdnHostname}} lisa={{secret:landing:lisa.cdnHostname}}',
    );
    // 两台机器各自的私钥整段和每一行都被脱敏
    const line1 = TEST_KEY_1.split('\n')[1] as string;
    const line2 = TEST_KEY_2.split('\n')[1] as string;
    expect(line1).not.toBe(line2);
    expect(sharedRedactor.redact(`k1=${line1} k2=${line2}`)).not.toContain(line1);
    expect(sharedRedactor.redact(`k1=${line1} k2=${line2}`)).not.toContain(line2);
    expect(sharedRedactor.redact(TEST_KEY_1)).toBe('{{secret:landing:rack.cdnKey}}');
    expect(sharedRedactor.redact(TEST_KEY_2)).toBe('{{secret:landing:lisa.cdnKey}}');
    // 带角色前缀的 cdnKey 仍不可还原
    expect(isRevealable('landing:rack.cdnKey')).toBe(false);
    expect(isRevealable('landing:lisa.cdnKey')).toBe(false);
  });
});

describe('cdn-probe', () => {
  const baseCtx = (over: Record<string, unknown> = {}) =>
    ({
      role: 'main',
      state: { inputs: { cdnPort: '2053' }, facts: { main: { cdn_hostname: 'a.example.com' } } },
      secrets: { cdnPath: 'PATH1234567890AB' },
      ...over,
    }) as never;
  const reply =
    (status: number, headers: Record<string, string> = {}) =>
    async () =>
      new Response('', { status, headers });

  it('只有 400 / 404 且没有 cf-mitigated 头才算回源成功；请求路径不带结尾 /', async () => {
    const urls: string[] = [];
    for (const status of [400, 404]) {
      const r = await cdnProbe(baseCtx(), {}, async (u) => {
        urls.push(u);
        return new Response('', { status });
      });
      expect(r.status).toBe('ok');
    }
    expect(urls[0]).toBe('https://a.example.com:2053/PATH1234567890AB');
    expect(urls[0]?.endsWith('/')).toBe(false);
  });

  it('403(cf-mitigated) / 403 / 502 / 503 / 504 / 200 都判失败并说明原因', async () => {
    const mitigated = await cdnProbe(baseCtx(), {}, reply(403, { 'cf-mitigated': 'challenge' }));
    expect(mitigated.error?.code).toBe('E_CDN_PROBE_ORIGIN');
    expect(mitigated.error?.message).toContain('Bot Fight Mode');
    // 404 带 cf-mitigated 同样不算成功
    expect(
      (await cdnProbe(baseCtx(), {}, reply(404, { 'cf-mitigated': 'challenge' }))).status,
    ).toBe('failed');
    expect((await cdnProbe(baseCtx(), {}, reply(403))).error?.message).toContain('403');
    for (const [status, word] of [
      [502, '回源'],
      [504, '超时'],
      [503, 'Under Attack'],
    ] as const) {
      const r = await cdnProbe(baseCtx(), {}, reply(status));
      expect(r.error?.code).toBe('E_CDN_PROBE_ORIGIN');
      expect(r.error?.message).toContain(word);
    }
    const odd = await cdnProbe(baseCtx(), {}, reply(200));
    expect(odd.error?.code).toBe('E_CDN_PROBE_ORIGIN');
    expect(odd.error?.message).toContain('意外');
  });

  it('52x 分别给出原因', async () => {
    for (const [status, word] of [
      [521, '拒绝连接'],
      [522, '超时'],
      [525, 'Full (strict)'],
      [526, '证书'],
    ] as const) {
      const r = await cdnProbe(baseCtx(), {}, reply(status));
      expect(r.error?.code).toBe('E_CDN_PROBE_ORIGIN');
      expect(r.error?.message).toContain(String(status));
      expect(r.error?.message).toContain(word);
    }
    expect(describeCfStatus(200)).toBeUndefined();
    expect(describeCfStatus(523)).toContain('DNS');
  });

  it('多角色：出口角色取自 with.exitRole，路径取自该角色的密钥', async () => {
    const ctx = {
      role: 'relay',
      state: { inputs: { cdnPort: '8443' }, facts: { landing: { cdn_hostname: 'b.example.com' } } },
      secrets: {},
      secretsByRole: { landing: { cdnPath: 'LANDINGPATH12345' } },
    } as never;
    let url = '';
    const r = await cdnProbe(ctx, { exitRole: 'landing' }, async (u) => {
      url = u;
      return new Response('', { status: 404 });
    });
    expect(r.status).toBe('ok');
    expect(url).toBe('https://b.example.com:8443/LANDINGPATH12345');
  });

  it('缺参数 -> E_CDN_PROBE', async () => {
    const r = await cdnProbe(
      { role: 'main', state: { inputs: {}, facts: {} }, secrets: {} } as never,
      {},
    );
    expect(r.error?.code).toBe('E_CDN_PROBE');
  });
});
