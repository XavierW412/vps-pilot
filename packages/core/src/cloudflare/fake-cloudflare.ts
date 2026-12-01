import type { FetchLike } from './client.js';
import { signCsr } from './test-ca.js';

/** 有状态的假 Cloudflare：记录调用，按配置返回 SSL 模式与证书。 */
export function fakeCloudflare(
  opts: { ssl?: string; zone?: boolean; originStatus?: number; certDays?: number } = {},
) {
  const calls: Array<{
    method: string;
    path: string;
    body?: Record<string, unknown>;
    auth?: string;
  }> = [];
  const dns = new Map<string, { id: string; content: string }>();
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
      return new Response('x', { status: opts.originStatus ?? 404 });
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
      return json(e ? [{ id: e.id }] : []);
    }
    if (path === '/zones/zone1/dns_records' && method === 'POST') {
      const b = body as { name: string; content: string };
      dns.set(b.name, { id: `r${dns.size + 1}`, content: b.content });
      return json({ id: dns.get(b.name)?.id });
    }
    if (path.startsWith('/zones/zone1/dns_records/') && method === 'PUT') {
      const b = body as { name: string; content: string };
      dns.set(b.name, { id: path.split('/').pop() as string, content: b.content });
      return json({});
    }
    if (path === '/certificates') {
      const b = body as { csr: string; hostnames: string[] };
      return json({
        id: 'cert1',
        certificate: signCsr(b.csr, opts.certDays ?? 5475),
        expires_on: '2041-12-01 00:00:00 +0000 UTC',
        hostnames: b.hostnames,
      });
    }
    return new Response('{}', { status: 404 });
  };
  return { f, calls, dns, ssl: () => ssl };
}
