import type { FetchLike } from './client.js';
import { TEST_CERT_1 } from './test-fixtures.js';

/** 有状态的假 Cloudflare：记录调用，按配置返回 SSL 模式与证书。 */
export function fakeCloudflare(
  opts: {
    ssl?: string;
    zone?: boolean;
    /** 探测请求的响应状态与头 */
    originStatus?: number;
    originHeaders?: Record<string, string>;
    /** POST /certificates 的状态码（默认 200；403 模拟缺权限） */
    certStatus?: number;
    /** 预先存在的 DNS 记录（用来测试冲突） */
    seedDns?: Array<{ name: string; type: string; content: string }>;
  } = {},
) {
  const calls: Array<{
    method: string;
    path: string;
    body?: Record<string, unknown>;
    auth?: string;
  }> = [];
  const dns = new Map<string, { id: string; type: string; content: string }>();
  for (const r of opts.seedDns ?? []) dns.set(r.name, { id: `seed-${dns.size}`, ...r });
  let ssl = opts.ssl ?? 'strict';
  const f: FetchLike = async (url, init) => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body
      ? (JSON.parse(init.body as string) as Record<string, unknown>)
      : undefined;
    if (u.hostname !== 'api.cloudflare.com') {
      // 探测：经 Cloudflare 访问域名
      calls.push({ method, path: `PROBE ${u.host}${u.pathname}` });
      return new Response('x', { status: opts.originStatus ?? 404, headers: opts.originHeaders });
    }
    const path = u.pathname.replace('/client/v4', '');
    calls.push({ method, path, body, auth: headers.Authorization });
    const json = (result: unknown) => new Response(JSON.stringify({ success: true, result }));
    if (path === '/zones') return json(opts.zone === false ? [] : [{ id: 'zone1' }]);
    if (path === '/zones/zone1/settings/ssl') {
      if (method === 'PATCH') ssl = (body as { value: string }).value;
      return json({ value: ssl });
    }
    if (path === '/zones/zone1/dns_records' && method === 'GET') {
      const e = dns.get(u.searchParams.get('name') ?? '');
      return json(e ? [e] : []);
    }
    if (path === '/zones/zone1/dns_records' && method === 'POST') {
      const b = body as { name: string; content: string };
      dns.set(b.name, { id: `r${dns.size + 1}`, type: 'A', content: b.content });
      return json({ id: dns.get(b.name)?.id });
    }
    if (path.startsWith('/zones/zone1/dns_records/') && method === 'PUT') {
      const b = body as { name: string; content: string };
      dns.set(b.name, { id: path.split('/').pop() as string, type: 'A', content: b.content });
      return json({});
    }
    if (path === '/certificates') {
      if (opts.certStatus && opts.certStatus !== 200) {
        return new Response('{}', { status: opts.certStatus });
      }
      const b = body as { csr: string; hostnames: string[] };
      return json({
        id: 'cert1',
        certificate: TEST_CERT_1,
        expires_on: '2041-12-01 00:00:00 +0000 UTC',
        hostnames: b.hostnames,
      });
    }
    return new Response('{}', { status: 404 });
  };
  return { f, calls, dns, ssl: () => ssl };
}
