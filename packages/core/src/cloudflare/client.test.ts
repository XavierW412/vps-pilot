import { describe, expect, it } from 'vitest';
import { CloudflareClient, CloudflareError, type FetchLike } from './client.js';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** 假 fetch：按 "METHOD path" 找响应；记录每次调用。 */
function fake(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const f: FetchLike = async (url, init) => {
    const u = new URL(url);
    const key = `${init?.method ?? 'GET'} ${u.pathname.replace('/client/v4', '')}${u.search}`;
    calls.push({
      method: init?.method ?? 'GET',
      url,
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    });
    const r = routes[key];
    if (!r)
      return new Response(
        JSON.stringify({ success: false, errors: [{ message: `no route ${key}` }] }),
        { status: 404 },
      );
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  };
  return { f, calls };
}

const ok = (result: unknown) => ({ body: { success: true, result } });

describe('CloudflareClient', () => {
  it('zoneId：成功；Token 只在 Authorization 头里', async () => {
    const { f, calls } = fake({ 'GET /zones?name=example.com': ok([{ id: 'z1' }]) });
    const c = new CloudflareClient('tok-secret-123', f);
    expect(await c.zoneId('example.com')).toBe('z1');
    expect(calls[0]?.headers.Authorization).toBe('Bearer tok-secret-123');
    expect(calls[0]?.url).not.toContain('tok-secret-123');
  });

  it('zone 不存在 -> E_CF_ZONE_NOT_FOUND（需要用户处理）', async () => {
    const { f } = fake({ 'GET /zones?name=nope.com': ok([]) });
    const err = await new CloudflareClient('t', f).zoneId('nope.com').catch((e) => e);
    expect(err).toBeInstanceOf(CloudflareError);
    expect(err.code).toBe('E_CF_ZONE_NOT_FOUND');
    expect(err.needsUser).toBe(true);
    expect(err.message).toContain('不在这个 Cloudflare 账号');
  });

  it('401 -> Token 无效；403 -> 指出缺哪项权限；429 -> 速率限制；错误信息不含 Token', async () => {
    const t = 'tok-secret-123';
    const e401 = await new CloudflareClient(
      t,
      fake({ 'GET /zones?name=a.com': { status: 401, body: {} } }).f,
    )
      .zoneId('a.com')
      .catch((e) => e);
    expect(e401.code).toBe('E_CF_TOKEN_INVALID');
    const e403 = await new CloudflareClient(
      t,
      fake({ 'POST /certificates': { status: 403, body: {} } }).f,
    )
      .createOriginCert({ csr: 'x', hostnames: ['a.example.com'] })
      .catch((e) => e);
    expect(e403.code).toBe('E_CF_PERMISSION');
    expect(e403.message).toContain('SSL and Certificates:Edit');
    const e403dns = await new CloudflareClient(
      t,
      fake({ 'GET /zones/z/dns_records?type=A&name=a.example.com': { status: 403, body: {} } }).f,
    )
      .upsertDnsRecord('z', { name: 'a.example.com', content: '1.2.3.4', proxied: true })
      .catch((e) => e);
    expect(e403dns.message).toContain('DNS:Edit');
    const e429 = await new CloudflareClient(
      t,
      fake({ 'GET /zones?name=a.com': { status: 429, body: {} } }).f,
    )
      .zoneId('a.com')
      .catch((e) => e);
    expect(e429.code).toBe('E_CF_RATE_LIMIT');
    for (const e of [e401, e403, e403dns, e429]) expect(e.message).not.toContain(t);
  });

  it('网络错误 -> E_CF_NETWORK（不含 Token）', async () => {
    const c = new CloudflareClient('tok-secret-123', async () => {
      throw new Error('ECONNRESET');
    });
    const e = await c.zoneId('a.com').catch((x) => x);
    expect(e.code).toBe('E_CF_NETWORK');
    expect(e.message).not.toContain('tok-secret-123');
  });

  it('upsertDnsRecord：不存在则创建（proxied: true）', async () => {
    const { f, calls } = fake({
      'GET /zones/z/dns_records?type=A&name=a.example.com': ok([]),
      'POST /zones/z/dns_records': ok({ id: 'r9' }),
    });
    const r = await new CloudflareClient('t', f).upsertDnsRecord('z', {
      name: 'a.example.com',
      content: '1.2.3.4',
      proxied: true,
    });
    expect(r).toEqual({ id: 'r9', created: true });
    expect(calls[1]?.body).toEqual({
      type: 'A',
      name: 'a.example.com',
      content: '1.2.3.4',
      proxied: true,
      ttl: 1,
    });
  });

  it('upsertDnsRecord：同名记录已存在则更新', async () => {
    const { f, calls } = fake({
      'GET /zones/z/dns_records?type=A&name=a.example.com': ok([{ id: 'r1' }]),
      'PUT /zones/z/dns_records/r1': ok({ id: 'r1' }),
    });
    const r = await new CloudflareClient('t', f).upsertDnsRecord('z', {
      name: 'a.example.com',
      content: '5.6.7.8',
      proxied: true,
    });
    expect(r).toEqual({ id: 'r1', created: false });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PUT']);
    expect(calls[1]?.body).toMatchObject({ content: '5.6.7.8' });
  });

  it('getSslMode / setSslMode', async () => {
    const { f, calls } = fake({
      'GET /zones/z/settings/ssl': ok({ value: 'full' }),
      'PATCH /zones/z/settings/ssl': ok({ value: 'strict' }),
    });
    const c = new CloudflareClient('t', f);
    expect(await c.getSslMode('z')).toBe('full');
    await c.setSslMode('z', 'strict');
    expect(calls[1]?.body).toEqual({ value: 'strict' });
  });

  it('createOriginCert：请求体字段；issueOriginCert 在本地生成私钥与 CSR', async () => {
    const { f, calls } = fake({
      'POST /certificates': ok({
        id: 'c1',
        certificate: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
        expires_on: '2041-12-01 00:00:00 +0000 UTC',
        hostnames: ['a.example.com'],
      }),
    });
    const c = new CloudflareClient('t', f);
    const r = await c.issueOriginCert('a.example.com');
    const body = calls[0]?.body as Record<string, unknown>;
    expect(body.request_type).toBe('origin-ecc');
    expect(body.requested_validity).toBe(5475);
    expect(body.hostnames).toEqual(['a.example.com']);
    expect(String(body.csr)).toContain('BEGIN CERTIFICATE REQUEST');
    expect(r.privateKey).toContain('BEGIN PRIVATE KEY');
    // 私钥不会发给 Cloudflare
    expect(JSON.stringify(body)).not.toContain('PRIVATE KEY');
  });
});
