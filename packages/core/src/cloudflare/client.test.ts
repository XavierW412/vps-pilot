import { describe, expect, it } from 'vitest';
import { CloudflareClient, CloudflareError, type FetchLike } from './client.js';
import { fakeCloudflare } from './fake-cloudflare.js';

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
      fake({ 'GET /zones/z/dns_records?name=a.example.com': { status: 403, body: {} } }).f,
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
      'GET /zones/z/dns_records?name=a.example.com': ok([]),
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
      'GET /zones/z/dns_records?name=a.example.com': ok([
        { id: 'r1', type: 'A', content: '1.2.3.4' },
      ]),
      'PUT /zones/z/dns_records/r1': ok({ id: 'r1' }),
    });
    const r = await new CloudflareClient('t', f).upsertDnsRecord(
      'z',
      { name: 'a.example.com', content: '5.6.7.8', proxied: true },
      { ownedByUs: true },
    );
    expect(r).toEqual({ id: 'r1', created: false });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PUT']);
    expect(calls[1]?.body).toMatchObject({ content: '5.6.7.8' });
  });

  it('upsertDnsRecord：同名 CNAME / 别人的 A 记录 -> E_CF_DNS_CONFLICT（不覆盖）；本工具的记录可更新', async () => {
    const mk = (type: string, content: string) =>
      fake({
        'GET /zones/z/dns_records?name=a.example.com': ok([{ id: 'r1', type, content }]),
        'PUT /zones/z/dns_records/r1': ok({ id: 'r1' }),
      });
    const rec = { name: 'a.example.com', content: '5.6.7.8', proxied: true } as const;
    for (const [type, content] of [
      ['CNAME', 'x.example.net'],
      ['AAAA', '::1'],
      ['A', '9.9.9.9'],
    ] as const) {
      const f = mk(type, content);
      const e = await new CloudflareClient('t', f.f).upsertDnsRecord('z', rec).catch((x) => x);
      expect(e.code, type).toBe('E_CF_DNS_CONFLICT');
      expect(e.needsUser).toBe(true);
      expect(f.calls.map((c) => c.method)).toEqual(['GET']);
    }
    const mine = mk('A', '9.9.9.9');
    await new CloudflareClient('t', mine.f).upsertDnsRecord('z', rec, { ownedByUs: true });
    expect(mine.calls.map((c) => c.method)).toEqual(['GET', 'PUT']);
  });

  it('upsertDnsRecord：同名 TXT / MX 可与 A 记录共存，不算冲突；只有它们时新建 A 记录', async () => {
    const rec = { name: 'a.example.com', content: '5.6.7.8', proxied: true } as const;
    const onlyTxt = fake({
      'GET /zones/z/dns_records?name=a.example.com': ok([
        { id: 't1', type: 'TXT', content: 'v=spf1 -all' },
        { id: 'm1', type: 'MX', content: 'mail.example.com' },
      ]),
      'POST /zones/z/dns_records': ok({ id: 'new' }),
    });
    const r1 = await new CloudflareClient('t', onlyTxt.f).upsertDnsRecord('z', rec);
    expect(r1).toEqual({ id: 'new', created: true });
    expect(onlyTxt.calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    // TXT 在前、本工具的 A 在后：更新的是 A 记录而不是 TXT
    const withA = fake({
      'GET /zones/z/dns_records?name=a.example.com': ok([
        { id: 't1', type: 'TXT', content: 'x' },
        { id: 'a1', type: 'A', content: '5.6.7.8' },
      ]),
      'PUT /zones/z/dns_records/a1': ok({ id: 'a1' }),
    });
    const r2 = await new CloudflareClient('t', withA.f).upsertDnsRecord('z', rec);
    expect(r2).toEqual({ id: 'a1', created: false });
  });

  it('400 + 6003 / 6111（Token 格式错误）-> E_CF_AUTH', async () => {
    for (const code of [6003, 6111]) {
      const f = fake({
        'GET /zones?name=a.com': {
          status: 400,
          body: { success: false, errors: [{ code, message: 'Invalid' }] },
        },
      });
      const e = await new CloudflareClient('t', f.f).zoneId('a.com').catch((x) => x);
      expect(e.code).toBe('E_CF_AUTH');
      expect(e.needsUser).toBe(true);
    }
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

  it('zoneInfo：返回 zoneId 与 accountId；缺失 accountId 报 E_CF_API', async () => {
    const cf = fakeCloudflare({ accountId: 'acc-99' });
    const c = new CloudflareClient('tok', cf.f);
    expect(await c.zoneInfo('example.com')).toEqual({ zoneId: 'zone1', accountId: 'acc-99' });

    const missingAcc = fakeCloudflare({ accountId: '' });
    const err = await new CloudflareClient('tok', missingAcc.f)
      .zoneInfo('example.com')
      .catch((e) => e);
    expect(err).toBeInstanceOf(CloudflareError);
    expect(err.code).toBe('E_CF_API');
    expect(err.message).toContain('accountId');
  });

  it('ensureKvNamespace：新建、幂等复用与分页查找', async () => {
    const cf = fakeCloudflare();
    const c = new CloudflareClient('tok', cf.f);
    const first = await c.ensureKvNamespace('acc1', 'vps-pilot-sub');
    expect(first).toEqual({ id: 'kv-acc1-1', created: true });
    const second = await c.ensureKvNamespace('acc1', 'vps-pilot-sub');
    expect(second).toEqual({ id: 'kv-acc1-1', created: false });

    // 分页：第 1 页没取满（不足 100 条）时认为没有下一页；这里用满页模拟翻页
    const many = Array.from({ length: 100 }, (_, i) => ({ id: `ns${i}`, title: `other-${i}` }));
    const paged = fake({
      'GET /accounts/acc1/storage/kv/namespaces?per_page=100&page=1': {
        body: { success: true, result: many, result_info: { page: 1, total_pages: 2 } },
      },
      'GET /accounts/acc1/storage/kv/namespaces?per_page=100&page=2': {
        body: {
          success: true,
          result: [{ id: 'kv-page2', title: 'vps-pilot-sub' }],
          result_info: { page: 2, total_pages: 2 },
        },
      },
    });
    expect(
      await new CloudflareClient('tok', paged.f).ensureKvNamespace('acc1', 'vps-pilot-sub'),
    ).toEqual({
      id: 'kv-page2',
      created: false,
    });
  });

  it('KV 读写删：纯文本不二次 stringify、404 返回 undefined、DELETE 404 幂等', async () => {
    const cf = fakeCloudflare({ seedKvNamespaces: [{ id: 'ns1', title: 'vps-pilot-sub' }] });
    const c = new CloudflareClient('tok', cf.f);

    // 不存在的键返回 undefined，DELETE 不抛错
    expect(await c.getKvValue('acc1', 'ns1', 'tok:missing')).toBeUndefined();
    await expect(c.deleteKvValue('acc1', 'ns1', 'tok:missing')).resolves.toBeUndefined();

    // 纯文本与特殊 JSON 字符串都能原样往返（不会被二次 JSON.stringify，也不会被当成错误信封）
    await c.putKvValue('acc1', 'ns1', 'tok:abc', 'plain-text-value');
    const putCall = cf.calls.find((x) => x.method === 'PUT' && x.path.includes('/values/'));
    expect(putCall?.headers?.['Content-Type']).toBe('text/plain; charset=utf-8');
    expect(putCall?.rawBody).toBe('plain-text-value');
    expect(await c.getKvValue('acc1', 'ns1', 'tok:abc')).toBe('plain-text-value');

    const tricky = JSON.stringify({ success: false, note: 'raw payload' });
    await c.putKvValue('acc1', 'ns1', 'target:p1', tricky);
    expect(await c.getKvValue('acc1', 'ns1', 'target:p1')).toBe(tricky);

    await c.deleteKvValue('acc1', 'ns1', 'tok:abc');
    expect(await c.getKvValue('acc1', 'ns1', 'tok:abc')).toBeUndefined();
  });

  it('putWorkerScript：FormData 上传 ES Module 与 KV 绑定，不手动设置 application/json', async () => {
    const cf = fakeCloudflare();
    const c = new CloudflareClient('tok', cf.f);
    const src = 'export default { async fetch() { return new Response("ok"); } };';
    await c.putWorkerScript('acc1', 'vps-pilot-sub', src, {
      name: 'SUB_KV',
      namespaceId: 'ns-123',
    });

    const putCall = cf.calls.find((x) => x.path === '/accounts/acc1/workers/scripts/vps-pilot-sub');
    expect(putCall?.headers?.['Content-Type']).toBeUndefined();
    expect(cf.workers.get('vps-pilot-sub')).toEqual({
      script: src,
      metadata: {
        main_module: 'worker.mjs',
        compatibility_date: '2024-09-23',
        bindings: [{ type: 'kv_namespace', name: 'SUB_KV', namespace_id: 'ns-123' }],
      },
    });
  });

  it('ensureWorkerCustomDomain：新建、幂等、其他 Worker 占用与 DNS 冲突保护', async () => {
    const cf = fakeCloudflare();
    const c = new CloudflareClient('tok', cf.f);

    const created = await c.ensureWorkerCustomDomain(
      'acc1',
      'zone1',
      'sub-1234.example.com',
      'vps-pilot-sub',
    );
    expect(created).toEqual({ id: 'wd1', created: true });

    // 再次绑定同一 Worker：幂等返回 created: false（即使已有 Workers 自动生成的 AAAA 100::）
    const reused = await c.ensureWorkerCustomDomain(
      'acc1',
      'zone1',
      'sub-1234.example.com',
      'vps-pilot-sub',
    );
    expect(reused).toEqual({ id: 'wd1', created: false });

    // 已被另一个 Worker 占用 -> E_CF_DOMAIN_CONFLICT，绝不覆盖
    const occupied = fakeCloudflare({
      seedWorkerDomains: [
        { id: 'wd-other', hostname: 'sub.example.com', service: 'user-other-worker' },
      ],
    });
    const eOccupied = await new CloudflareClient('tok', occupied.f)
      .ensureWorkerCustomDomain('acc1', 'zone1', 'sub.example.com', 'vps-pilot-sub')
      .catch((e) => e);
    expect(eOccupied.code).toBe('E_CF_DOMAIN_CONFLICT');
    expect(eOccupied.needsUser).toBe(true);
    expect(eOccupied.message).toContain('user-other-worker');
    expect(occupied.workerDomains.get('sub.example.com')?.service).toBe('user-other-worker');

    // DNS 已有非 Workers 托管记录 -> E_CF_DNS_CONFLICT
    const dnsConflict = fakeCloudflare({
      seedDns: [{ name: 'sub.example.com', type: 'A', content: '9.9.9.9' }],
    });
    const eDns = await new CloudflareClient('tok', dnsConflict.f)
      .ensureWorkerCustomDomain('acc1', 'zone1', 'sub.example.com', 'vps-pilot-sub')
      .catch((e) => e);
    expect(eDns.code).toBe('E_CF_DNS_CONFLICT');
    expect(eDns.needsUser).toBe(true);

    // 只有 Workers 托管的 AAAA 100:: 时允许创建
    const workersDns = fakeCloudflare({
      seedDns: [{ name: 'sub.example.com', type: 'AAAA', content: '100::' }],
    });
    const okWorkersDns = await new CloudflareClient('tok', workersDns.f).ensureWorkerCustomDomain(
      'acc1',
      'zone1',
      'sub.example.com',
      'vps-pilot-sub',
    );
    expect(okWorkersDns.created).toBe(true);
  });

  it('ensureWorkerCustomDomain：使用 PUT 绑定域名（写错方法会报错）', async () => {
    const cf = fakeCloudflare();
    await new CloudflareClient('tok', cf.f).ensureWorkerCustomDomain(
      'acc1',
      'zone1',
      'sub-1234.example.com',
      'vps-pilot-sub',
    );
    const createCall = cf.calls.find(
      (x) => x.path === '/accounts/acc1/workers/domains' && x.method !== 'GET',
    );
    expect(createCall?.method).toBe('PUT');
  });

  it('checkWorkerCustomDomain：查 DNS 记录返回 403 时提示 DNS:Edit 权限', async () => {
    const secret = 'cf-super-secret-token';
    const fetchMock = async (url: string) => {
      if (url.includes('/workers/domains')) {
        return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10000, message: 'Authentication error' }],
        }),
        { status: 403 },
      );
    };
    const eDns = await new CloudflareClient(secret, fetchMock)
      .checkWorkerCustomDomain('acc1', 'zone1', 'sub.example.com', 'vps-pilot-sub')
      .catch((e) => e);
    expect(eDns.code).toBe('E_CF_PERMISSION');
    expect(eDns.message).toContain('DNS:Edit');
    expect(eDns.message).not.toContain(secret);
  });

  it('Workers / KV / Custom Domain 403 给出精确中文权限提示且不含 Token', async () => {
    const secret = 'cf-super-secret-token';
    const eKv = await new CloudflareClient(secret, fakeCloudflare({ kvStatus: 403 }).f)
      .ensureKvNamespace('acc1', 'vps-pilot-sub')
      .catch((e) => e);
    expect(eKv.code).toBe('E_CF_PERMISSION');
    expect(eKv.message).toContain('Account → Workers KV Storage:Edit');
    expect(eKv.message).not.toContain(secret);

    const eKvGet = await new CloudflareClient(secret, fakeCloudflare({ kvStatus: 403 }).f)
      .getKvValue('acc1', 'ns1', 'k')
      .catch((e) => e);
    expect(eKvGet.code).toBe('E_CF_PERMISSION');
    expect(eKvGet.message).toContain('Account → Workers KV Storage:Edit');

    const eWorker = await new CloudflareClient(secret, fakeCloudflare({ workerStatus: 403 }).f)
      .putWorkerScript('acc1', 'vps-pilot-sub', 'export default {}', {
        name: 'SUB_KV',
        namespaceId: 'ns1',
      })
      .catch((e) => e);
    expect(eWorker.code).toBe('E_CF_PERMISSION');
    expect(eWorker.message).toContain('Account → Workers Scripts:Edit');
    expect(eWorker.message).not.toContain(secret);

    const eDomain = await new CloudflareClient(secret, fakeCloudflare({ domainStatus: 403 }).f)
      .ensureWorkerCustomDomain('acc1', 'zone1', 'sub.example.com', 'vps-pilot-sub')
      .catch((e) => e);
    expect(eDomain.code).toBe('E_CF_PERMISSION');
    expect(eDomain.message).toContain('Zone → Workers Routes:Edit（及 DNS:Edit）');
    expect(eDomain.message).not.toContain(secret);
  });
});
