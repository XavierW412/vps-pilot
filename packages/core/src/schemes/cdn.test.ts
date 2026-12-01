import { afterEach, describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { fakeCloudflare } from '../cloudflare/fake-cloudflare.js';
import { hasOpenssl } from '../cloudflare/test-ca.js';
import { makeHarness } from '../engine/test-helpers.js';
import { cloudflareSecretKeys } from '../secrets/keys.js';
import { Redactor } from '../secrets/redact.js';
import {
  CDN_FORBIDDEN_WORDS,
  CDN_SUBDOMAIN_PREFIXES,
  cdnPrepare,
  cdnProbe,
  describeCfStatus,
  randomCdnSubdomain,
  reusableCert,
  setCdnFetch,
} from './cdn.js';

const TOKEN = 'cf-token-SECRET-0123456789';

afterEach(() => setCdnFetch(undefined));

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

describe.skipIf(!hasOpenssl)('cdn-prepare', () => {
  it('首次：取 zone、检查 SSL、创建 A 记录（proxied）、申请证书并存密钥库；事实带回域名与到期时间', async () => {
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    const { ctx, h } = await ctxFor({ cdn: { subdomain: 'static-1a2b' } });
    const r = await (await import('./cdn.js')).cdnPrepare(ctx);
    expect(r.status, r.error?.message).toBe('ok');
    expect(r.facts.cdn_hostname).toBe('static-1a2b.example.com');
    expect(r.facts.cdn_cert_expires).toBe('2041-12-01T00:00:00Z');
    expect(cf.dns.get('static-1a2b.example.com')?.content).toBe('203.0.113.7');
    const dnsPost = cf.calls.find((c) => c.method === 'POST' && c.path.endsWith('/dns_records'));
    expect(dnsPost?.body).toMatchObject({ type: 'A', proxied: true, content: '203.0.113.7' });
    // 证书与私钥进密钥库（按主机 / 方案），本角色 secrets 同步
    const cert = await h.vault.get('deploy/solo/single-3xui/cdnCert');
    const key = await h.vault.get('deploy/solo/single-3xui/cdnKey');
    expect(cert).toContain('BEGIN CERTIFICATE');
    expect(key).toContain('BEGIN PRIVATE KEY');
    expect(await h.vault.get('deploy/solo/single-3xui/cdnHostname')).toBe(
      'static-1a2b.example.com',
    );
    expect((ctx as unknown as { secrets: Record<string, string> }).secrets.cdnKey).toBe(key);
    // SSL 没被修改
    expect(cf.calls.some((c) => c.method === 'PATCH')).toBe(false);
    // 所有请求都带 Token（只在头里）
    for (const c of cf.calls) expect(c.auth).toBe(`Bearer ${TOKEN}`);
  });

  it('没有写子域名：随机生成；续跑沿用（密钥库里记着），证书复用不再申请', async () => {
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    const first = await ctxFor({});
    const r1 = await cdnPrepare(first.ctx);
    expect(r1.status, r1.error?.message).toBe('ok');
    const host = r1.facts.cdn_hostname as string;
    expect(host).toMatch(/^[a-z]+-[0-9a-f]{4}\.example\.com$/);

    // 续跑：把上次存的密钥放进 secrets
    const prior = {
      cdnCert: (await first.h.vault.get('deploy/solo/single-3xui/cdnCert')) as string,
      cdnKey: (await first.h.vault.get('deploy/solo/single-3xui/cdnKey')) as string,
      cdnHostname: host,
    };
    const certCallsBefore = cf.calls.filter((c) => c.path === '/certificates').length;
    const second = await ctxFor({ secrets: prior });
    const r2 = await cdnPrepare(second.ctx);
    expect(r2.status, r2.error?.message).toBe('ok');
    expect(r2.facts.cdn_hostname).toBe(host);
    expect(cf.calls.filter((c) => c.path === '/certificates').length).toBe(certCallsBefore);
    expect(r2.log.join('\n')).toContain('复用已有的 Origin CA 证书');
    // DNS 已存在 -> 更新而不是新建
    expect(cf.calls.filter((c) => c.method === 'PUT').length).toBe(1);
  });

  it('证书复用条件：主机名不一致 / 临近到期 / 私钥不成对 都不复用', async () => {
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    const a = await ctxFor({ cdn: { subdomain: 'img-0001' } });
    expect((await cdnPrepare(a.ctx)).status).toBe('ok');
    const cert = (await a.h.vault.get('deploy/solo/single-3xui/cdnCert')) as string;
    const key = (await a.h.vault.get('deploy/solo/single-3xui/cdnKey')) as string;
    const now = Date.now();
    expect(reusableCert(cert, key, 'img-0001.example.com', now)).toBeDefined();
    expect(reusableCert(cert, key, 'img-0002.example.com', now)).toBeUndefined();
    expect(
      reusableCert(cert, key, 'img-0001.example.com', now + 5470 * 86_400_000),
    ).toBeUndefined();
    const other = await ctxFor({ cdn: { subdomain: 'img-0003' } });
    expect((await cdnPrepare(other.ctx)).status).toBe('ok');
    const otherKey = (await other.h.vault.get('deploy/solo/single-3xui/cdnKey')) as string;
    expect(reusableCert(cert, otherKey, 'img-0001.example.com', now)).toBeUndefined();
    expect(reusableCert(undefined, key, 'img-0001.example.com')).toBeUndefined();
    expect(reusableCert('garbage', 'garbage', 'img-0001.example.com')).toBeUndefined();
  });

  it('子域名变了（计划里改了）-> 重新申请证书', async () => {
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    const a = await ctxFor({ cdn: { subdomain: 'img-0001' } });
    await cdnPrepare(a.ctx);
    const prior = {
      cdnCert: (await a.h.vault.get('deploy/solo/single-3xui/cdnCert')) as string,
      cdnKey: (await a.h.vault.get('deploy/solo/single-3xui/cdnKey')) as string,
      cdnHostname: 'img-0001.example.com',
    };
    const b = await ctxFor({ cdn: { subdomain: 'img-0002' }, secrets: prior });
    const r = await cdnPrepare(b.ctx);
    expect(r.facts.cdn_hostname).toBe('img-0002.example.com');
    expect(cf.calls.filter((c) => c.path === '/certificates')).toHaveLength(2);
  });

  it('SSL 模式不是 strict：不擅自修改，E_CF_SSL_NOT_STRICT（给出两种处理办法），且不创建 DNS / 证书', async () => {
    const cf = fakeCloudflare({ ssl: 'full' });
    setCdnFetch(cf.f);
    const { ctx } = await ctxFor({});
    const r = await cdnPrepare(ctx);
    expect(r.status).toBe('failed');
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
    const key = (await c.h.vault.get('deploy/solo/single-3xui/cdnKey')) as string;
    const body = key.split('\n')[1] as string;
    expect(c.redactor.redact(`line: ${body}`)).not.toContain(body);
    expect(c.redactor.redact(key)).not.toContain('MIG');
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

  it('非 52x（含 404 / 400）视为回源成功；请求地址是 https://域名:端口/路径', async () => {
    const urls: string[] = [];
    for (const status of [200, 400, 404, 403]) {
      const r = await cdnProbe(baseCtx(), {}, async (u) => {
        urls.push(u);
        return new Response('', { status });
      });
      expect(r.status).toBe('ok');
    }
    expect(urls[0]).toBe('https://a.example.com:2053/PATH1234567890AB');
  });

  it('52x 分别给出原因', async () => {
    for (const [status, word] of [
      [521, '拒绝连接'],
      [522, '超时'],
      [525, 'Full (strict)'],
      [526, '证书'],
    ] as const) {
      const r = await cdnProbe(baseCtx(), {}, async () => new Response('', { status }));
      expect(r.status).toBe('failed');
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
