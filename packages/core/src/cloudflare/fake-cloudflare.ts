import type { FetchLike } from './client.js';
import { TEST_CERT_1 } from './test-fixtures.js';

/** 有状态的假 Cloudflare：记录调用，按配置返回 SSL 模式、证书、KV 与 Workers。 */
export function fakeCloudflare(
  opts: {
    ssl?: string;
    zone?: boolean;
    /** 域名所属 accountId（默认 'acc1'；传 '' 模拟缺失 account） */
    accountId?: string;
    /** 域名 → accountId 的映射（模拟多个账号：换域名就是换账号） */
    zoneAccounts?: Record<string, string>;
    /** 探测请求的响应状态与头 */
    originStatus?: number;
    originHeaders?: Record<string, string>;
    /** POST /certificates 的状态码（默认 200；403 模拟缺权限） */
    certStatus?: number;
    /** KV 相关接口状态码覆盖 */
    kvStatus?: number;
    /** Workers 脚本上传状态码覆盖 */
    workerStatus?: number;
    /** Workers 自定义域名状态码覆盖 */
    domainStatus?: number;
    /** 预先存在的 DNS 记录（用来测试冲突） */
    seedDns?: Array<{ name: string; type: string; content: string }>;
    /** 预先存在的 KV 命名空间 */
    seedKvNamespaces?: Array<{ id: string; title: string }>;
    /** 预先存在的 Worker 自定义域名 */
    seedWorkerDomains?: Array<{
      id?: string;
      hostname: string;
      service: string;
      zone_id?: string;
      environment?: string;
    }>;
  } = {},
) {
  const calls: Array<{
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
    rawBody?: string;
    auth?: string;
  }> = [];
  const dns = new Map<string, { id: string; type: string; content: string }>();
  for (const r of opts.seedDns ?? []) dns.set(r.name, { id: `seed-${dns.size}`, ...r });

  const kvNamespaces = new Map<string, { id: string; title: string; accountId: string }>();
  const kvStore = new Map<string, Map<string, string>>();
  for (const ns of opts.seedKvNamespaces ?? []) {
    kvNamespaces.set(ns.id, { ...ns, accountId: opts.accountId ?? 'acc1' });
    kvStore.set(ns.id, new Map());
  }

  const workers = new Map<string, { script: string; metadata: Record<string, unknown> }>();
  const workerDomains = new Map<
    string,
    { id: string; hostname: string; service: string; zone_id: string; environment: string }
  >();
  for (const d of opts.seedWorkerDomains ?? []) {
    const id = d.id ?? `seed-wd-${workerDomains.size + 1}`;
    workerDomains.set(d.hostname.toLowerCase(), {
      id,
      hostname: d.hostname,
      service: d.service,
      zone_id: d.zone_id ?? 'zone1',
      environment: d.environment ?? 'production',
    });
  }

  const accountId = opts.accountId === undefined ? 'acc1' : opts.accountId;
  let ssl = opts.ssl ?? 'strict';

  const nsMap = (nsId: string): Map<string, string> => {
    let m = kvStore.get(nsId);
    if (!m) {
      m = new Map();
      kvStore.set(nsId, m);
    }
    return m;
  };

  const f: FetchLike = async (url, init) => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const contentType = headers['Content-Type'] ?? headers['content-type'] ?? '';
    let body: Record<string, unknown> | undefined;
    let rawBody: string | undefined;

    if (init?.body instanceof FormData) {
      const metaPart = init.body.get('metadata');
      const scriptPart = init.body.get('worker.mjs');
      const metaText = metaPart instanceof Blob ? await metaPart.text() : String(metaPart ?? '{}');
      const scriptText =
        scriptPart instanceof Blob ? await scriptPart.text() : String(scriptPart ?? '');
      body = {
        metadata: JSON.parse(metaText) as Record<string, unknown>,
        script: scriptText,
      };
    } else if (typeof init?.body === 'string') {
      rawBody = init.body;
      if (!contentType.startsWith('text/plain')) {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          body = undefined;
        }
      }
    }

    if (u.hostname !== 'api.cloudflare.com') {
      // 探测：经 Cloudflare 访问域名
      calls.push({ method, path: `PROBE ${u.host}${u.pathname}` });
      return new Response('x', { status: opts.originStatus ?? 404, headers: opts.originHeaders });
    }
    const path = u.pathname.replace('/client/v4', '');
    calls.push({ method, path, headers, body, rawBody, auth: headers.Authorization });
    const json = (result: unknown) => new Response(JSON.stringify({ success: true, result }));

    if (path === '/zones') {
      if (opts.zone === false) return json([]);
      const zoneName = (u.searchParams.get('name') ?? '').toLowerCase();
      const zoneAccount = opts.zoneAccounts?.[zoneName] ?? (accountId ? accountId : undefined);
      return json([{ id: 'zone1', ...(zoneAccount ? { account: { id: zoneAccount } } : {}) }]);
    }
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

    // KV 命名空间（按账号隔离：别的账号的命名空间不可见）
    const kvNsMatch = /^\/accounts\/([^/]+)\/storage\/kv\/namespaces$/.exec(path);
    if (kvNsMatch) {
      if (opts.kvStatus && opts.kvStatus !== 200) {
        return new Response('{}', { status: opts.kvStatus });
      }
      const acc = decodeURIComponent(kvNsMatch[1] as string);
      if (method === 'GET') {
        return json([...kvNamespaces.values()].filter((ns) => ns.accountId === acc));
      }
      if (method === 'POST') {
        const title = String((body as { title?: string })?.title ?? '');
        const id = `kv-${acc}-${kvNamespaces.size + 1}`;
        const item = { id, title, accountId: acc };
        kvNamespaces.set(id, item);
        nsMap(id);
        return json({ id, title });
      }
    }

    // KV 键列表（用来确认当前 Token 能不能访问这个命名空间）
    const kvKeysMatch = /^\/accounts\/([^/]+)\/storage\/kv\/namespaces\/([^/]+)\/keys$/.exec(path);
    if (kvKeysMatch) {
      if (opts.kvStatus && opts.kvStatus !== 200) {
        return new Response('{}', { status: opts.kvStatus });
      }
      const acc = decodeURIComponent(kvKeysMatch[1] as string);
      const nsId = decodeURIComponent(kvKeysMatch[2] as string);
      const ns = kvNamespaces.get(nsId);
      if (!ns) return new Response('{}', { status: 404 });
      if (ns.accountId !== acc) {
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10000, message: 'namespace not found' }],
          }),
          { status: 403 },
        );
      }
      // 真实 API：按 cursor 翻页，响应里带下一页的游标
      const all = [...nsMap(nsId).keys()].sort();
      const limit = Number(u.searchParams.get('limit') ?? '100');
      const start = Number(u.searchParams.get('cursor') ?? '0');
      const page = all.slice(start, start + limit);
      const next = start + limit < all.length ? String(start + limit) : undefined;
      return new Response(
        JSON.stringify({
          success: true,
          result: page.map((name) => ({ name })),
          ...(next ? { result_info: { cursor: next } } : {}),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // KV 键值读写删
    const kvValMatch = /^\/accounts\/([^/]+)\/storage\/kv\/namespaces\/([^/]+)\/values\/(.+)$/.exec(
      path,
    );
    if (kvValMatch) {
      if (opts.kvStatus && opts.kvStatus !== 200) {
        return new Response('{}', { status: opts.kvStatus });
      }
      const acc = decodeURIComponent(kvValMatch[1] as string);
      const nsId = decodeURIComponent(kvValMatch[2] as string);
      const ns = kvNamespaces.get(nsId);
      if (!ns) return new Response('{}', { status: 404 });
      if (ns.accountId !== acc) {
        // 别的账号的命名空间：真实 API 会返回 403（Token 没有该账号的权限）
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10000, message: 'namespace not found' }],
          }),
          { status: 403 },
        );
      }
      const key = decodeURIComponent(kvValMatch[3] as string);
      const store = nsMap(nsId);
      if (method === 'PUT') {
        store.set(key, rawBody ?? '');
        return json({});
      }
      if (method === 'GET') {
        if (!store.has(key)) {
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 10009, message: 'key not found' }] }),
            { status: 404 },
          );
        }
        return new Response(store.get(key) ?? '', {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
      if (method === 'DELETE') {
        if (!store.has(key)) {
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 10009, message: 'key not found' }] }),
            { status: 404 },
          );
        }
        store.delete(key);
        return json({});
      }
    }

    // Worker 脚本上传
    const workerScriptMatch = /^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)$/.exec(path);
    if (workerScriptMatch && method === 'PUT') {
      if (opts.workerStatus && opts.workerStatus !== 200) {
        return new Response('{}', { status: opts.workerStatus });
      }
      const scriptName = decodeURIComponent(workerScriptMatch[2] as string);
      const parsed = body as { metadata: Record<string, unknown>; script: string } | undefined;
      workers.set(scriptName, {
        metadata: parsed?.metadata ?? {},
        script: parsed?.script ?? '',
      });
      return json({ id: scriptName });
    }

    // Worker 自定义域名
    const workerDomainsMatch = /^\/accounts\/([^/]+)\/workers\/domains$/.exec(path);
    if (workerDomainsMatch) {
      if (opts.domainStatus && opts.domainStatus !== 200) {
        return new Response('{}', { status: opts.domainStatus });
      }
      if (method === 'GET') {
        return json([...workerDomains.values()]);
      }
      if (method === 'PUT') {
        const b = body as {
          account_id: string;
          zone_id: string;
          hostname: string;
          service: string;
          environment: string;
        };
        const record = {
          id: `wd${workerDomains.size + 1}`,
          hostname: b.hostname,
          service: b.service,
          zone_id: b.zone_id,
          environment: b.environment,
        };
        workerDomains.set(b.hostname.toLowerCase(), record);
        if (!dns.has(b.hostname)) {
          dns.set(b.hostname, { id: `wdns-${dns.size + 1}`, type: 'AAAA', content: '100::' });
        }
        return json(record);
      }
      // Cloudflare Workers Domains Attach 端点仅接受 PUT（GET 列表、PUT 绑定）：写错方法直接报错
      return new Response(
        JSON.stringify({ success: false, errors: [{ code: 405, message: 'Method Not Allowed' }] }),
        { status: 405, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response('{}', { status: 404 });
  };

  return {
    f,
    calls,
    dns,
    ssl: () => ssl,
    kvNamespaces,
    kvStore,
    workers,
    workerDomains,
    /** 返回可直接传入 handleSubscriptionRequest 的内存 KV 适配器。 */
    kvFor(namespaceId: string) {
      const store = nsMap(namespaceId);
      return {
        async get(key: string): Promise<string | null> {
          return store.has(key) ? (store.get(key) as string) : null;
        },
        async put(key: string, value: string): Promise<void> {
          store.set(key, value);
        },
      };
    },
  };
}
