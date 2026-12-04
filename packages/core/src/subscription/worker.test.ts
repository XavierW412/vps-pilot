import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  handleSubscriptionRequest,
  type KvLike,
  SUBSCRIPTION_WORKER_SOURCE,
  type SubscriptionTargetPayload,
  type SubscriptionTokenPayload,
} from './worker.js';

function memoryKv(seed: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(seed));
  const gets: string[] = [];
  const puts: Array<[string, string]> = [];
  const kv: KvLike = {
    async get(key: string) {
      gets.push(key);
      return store.has(key) ? (store.get(key) as string) : null;
    },
    async put(key: string, value: string) {
      puts.push([key, value]);
      store.set(key, value);
    },
  };
  return { kv, store, gets, puts };
}

const TOKEN = 'a1b2c3d4e5f60718'.repeat(4);
const TOKEN_HASH = createHash('sha256').update(TOKEN, 'utf8').digest('hex');

const SAMPLE_TOKEN: SubscriptionTokenPayload = {
  deviceId: 'iphone',
  deviceName: 'iphone',
  target: 'my-plan',
  createdAt: '2026-12-01T00:00:00.000Z',
};

const SAMPLE_TARGET: SubscriptionTargetPayload = {
  mihomo: 'proxies:\n  - name: demo\n',
  linksBase64: Buffer.from('vless://demo#node1', 'utf8').toString('base64'),
  profileName: 'my-plan',
  expireUnix: 1798761599,
  updatedAt: '2026-12-01T01:00:00.000Z',
};

async function loadBundledWorker(): Promise<{
  default: {
    fetch: (
      req: Request,
      env: { SUB_KV: KvLike },
      ctx?: { waitUntil?: (p: Promise<unknown>) => void },
    ) => Promise<Response>;
  };
}> {
  const dataUrl = `data:text/javascript;base64,${Buffer.from(SUBSCRIPTION_WORKER_SOURCE, 'utf8').toString('base64')}`;
  return (await import(dataUrl)) as never;
}

describe('subscription worker', () => {
  it('SUBSCRIPTION_WORKER_SOURCE 是合法 ES Module，且与 handleSubscriptionRequest 行为一致', async () => {
    expect(SUBSCRIPTION_WORKER_SOURCE).not.toMatch(/cf-connecting-ip|x-forwarded-for/i);
    const mod = await loadBundledWorker();
    expect(typeof mod.default?.fetch).toBe('function');

    const { kv, store } = memoryKv({
      [`tok:${TOKEN_HASH}`]: JSON.stringify(SAMPLE_TOKEN),
      'target:my-plan': JSON.stringify(SAMPLE_TARGET),
    });
    const pending: Promise<unknown>[] = [];
    const req = Object.assign(
      new Request(`https://sub.example.com/${TOKEN}`, {
        headers: { 'User-Agent': 'Clash-Verge/2.0.2' },
      }),
      { cf: { country: 'jp' } },
    );

    const res = await mod.default.fetch(req, { SUB_KV: kv }, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(SAMPLE_TARGET.mihomo);
    expect(res.headers.get('Content-Type')).toBe('text/yaml; charset=utf-8');
    const logs = JSON.parse(store.get('log:iphone') ?? '[]');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ country: 'JP', uaKind: 'mihomo' });
  });

  it('只允许 GET 与 HEAD，其他方法返回 405 且不读取 KV', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const { kv, gets } = memoryKv();
      const res = await handleSubscriptionRequest(
        new Request(`https://sub.example.com/${TOKEN}`, { method }),
        kv,
      );
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toBe('GET, HEAD');
      expect(gets).toHaveLength(0);
    }
  });

  it('上传的 Worker 源码与本地实现行为一致（表驱动比对，防止两份实现漂移）', async () => {
    const mod = await loadBundledWorker();
    const seed = {
      [`tok:${TOKEN_HASH}`]: JSON.stringify(SAMPLE_TOKEN),
      'target:my-plan': JSON.stringify(SAMPLE_TARGET),
    };
    const cases: Array<{ name: string; url: string; ua?: string; method?: string }> = [
      { name: 'Clash UA', url: `https://sub.example.com/${TOKEN}`, ua: 'Clash-Verge/2.0.2' },
      { name: 'Shadowrocket UA', url: `https://sub.example.com/${TOKEN}`, ua: 'Shadowrocket/2.2' },
      { name: 'format=base64', url: `https://sub.example.com/${TOKEN}?format=base64` },
      {
        name: 'format=mihomo',
        url: `https://sub.example.com/${TOKEN}?format=mihomo`,
        ua: 'v2rayN',
      },
      { name: '未知 token', url: `https://sub.example.com/${'f'.repeat(64)}` },
      { name: '路径不合法', url: 'https://sub.example.com/abc' },
      { name: '方法不允许', url: `https://sub.example.com/${TOKEN}`, method: 'POST' },
    ];

    for (const c of cases) {
      const build = () =>
        new Request(c.url, {
          method: c.method ?? 'GET',
          headers: c.ua ? { 'User-Agent': c.ua } : {},
        });

      const localKv = memoryKv(seed);
      const local = await handleSubscriptionRequest(build(), localKv.kv);
      const localBody = await local.text();

      const remoteKv = memoryKv(seed);
      const pending: Promise<unknown>[] = [];
      const remote = await mod.default.fetch(
        build(),
        { SUB_KV: remoteKv.kv },
        {
          waitUntil: (p) => pending.push(p),
        },
      );
      await Promise.all(pending);
      const remoteBody = await remote.text();

      expect(remote.status).toBe(local.status);
      expect(remoteBody).toBe(localBody);
      expect(remote.headers.get('Content-Type')).toBe(local.headers.get('Content-Type'));
      expect(remote.headers.get('Profile-Update-Interval')).toBe(
        local.headers.get('Profile-Update-Interval'),
      );
      expect(remote.headers.get('Content-Disposition')).toBe(
        local.headers.get('Content-Disposition'),
      );
      expect(remote.headers.get('Subscription-Userinfo')).toBe(
        local.headers.get('Subscription-Userinfo'),
      );
    }
  });

  it('路径不严格匹配 64 位小写 hex 时直接 404 且不查 KV', async () => {
    const invalidPaths = [
      '/',
      '/favicon.ico',
      '/robots.txt',
      `/${TOKEN.slice(0, 63)}`,
      `/${TOKEN}0`,
      `/${TOKEN.toUpperCase()}`,
      `/${TOKEN}/extra`,
    ];
    for (const p of invalidPaths) {
      const { kv, gets } = memoryKv({
        [`tok:${TOKEN_HASH}`]: JSON.stringify(SAMPLE_TOKEN),
      });
      const res = await handleSubscriptionRequest(new Request(`https://sub.example.com${p}`), kv);
      expect(res.status, p).toBe(404);
      expect(gets, p).toHaveLength(0);
    }
  });

  it('未知 token 或未推送 target 返回 404', async () => {
    const unknown = memoryKv();
    const r1 = await handleSubscriptionRequest(
      new Request(`https://sub.example.com/${TOKEN}`),
      unknown.kv,
    );
    expect(r1.status).toBe(404);
    expect(unknown.gets).toEqual([`tok:${TOKEN_HASH}`]);

    const noTarget = memoryKv({
      [`tok:${TOKEN_HASH}`]: JSON.stringify(SAMPLE_TOKEN),
    });
    const r2 = await handleSubscriptionRequest(
      new Request(`https://sub.example.com/${TOKEN}`),
      noTarget.kv,
    );
    expect(r2.status).toBe(404);
    expect(await r2.text()).toContain('尚未推送');

    const r2Head = await handleSubscriptionRequest(
      new Request(`https://sub.example.com/${TOKEN}`, { method: 'HEAD' }),
      noTarget.kv,
    );
    expect(r2Head.status).toBe(404);
    expect(await r2Head.text()).toBe('');
  });

  it('按 ?format= 与 User-Agent 返回对应格式，Shadowrocket 不误判为 Clash', async () => {
    const { kv } = memoryKv({
      [`tok:${TOKEN_HASH}`]: JSON.stringify(SAMPLE_TOKEN),
      'target:my-plan': JSON.stringify(SAMPLE_TARGET),
    });

    // ?format 显式覆盖 UA
    for (const fmt of ['mihomo', 'clash']) {
      const res = await handleSubscriptionRequest(
        new Request(`https://sub.example.com/${TOKEN}?format=${fmt}`, {
          headers: { 'User-Agent': 'Shadowrocket/1900' },
        }),
        kv,
      );
      expect(await res.text()).toBe(SAMPLE_TARGET.mihomo);
      expect(res.headers.get('Content-Type')).toBe('text/yaml; charset=utf-8');
    }

    for (const fmt of ['base64', 'links', 'v2ray']) {
      const res = await handleSubscriptionRequest(
        new Request(`https://sub.example.com/${TOKEN}?format=${fmt}`, {
          headers: { 'User-Agent': 'Clash-Verge/2.0' },
        }),
        kv,
      );
      expect(await res.text()).toBe(SAMPLE_TARGET.linksBase64);
      expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    }

    // 未传 format 时按 User-Agent 判断
    const mihomoUAs = [
      'Clash-Verge/1.7.7',
      'mihomo/1.18.9',
      'FlClash/0.8.68',
      'Stash/2.6.4 Clash/1.11.0',
      'clash.meta/v1.17.0',
    ];
    for (const ua of mihomoUAs) {
      const res = await handleSubscriptionRequest(
        new Request(`https://sub.example.com/${TOKEN}`, { headers: { 'User-Agent': ua } }),
        kv,
      );
      expect(await res.text(), ua).toBe(SAMPLE_TARGET.mihomo);
    }

    const linkUAs = [
      'Shadowrocket/1950 CFNetwork/1496.0.7',
      'Shadowrocket/2.2.48 (Clash compatible)',
      'v2rayN/6.45',
      'v2rayNG/1.8.29',
      'Karing/1.0.28',
      '',
    ];
    for (const ua of linkUAs) {
      const res = await handleSubscriptionRequest(
        new Request(`https://sub.example.com/${TOKEN}`, {
          headers: ua ? { 'User-Agent': ua } : {},
        }),
        kv,
      );
      expect(await res.text(), ua || '<empty>').toBe(SAMPLE_TARGET.linksBase64);
    }
  });

  it('响应头完整（禁缓存/防爬虫/更新间隔/文件名/到期时间）且 HEAD 返回空 body', async () => {
    const { kv } = memoryKv({
      [`tok:${TOKEN_HASH}`]: JSON.stringify(SAMPLE_TOKEN),
      'target:my-plan': JSON.stringify(SAMPLE_TARGET),
    });

    const getRes = await handleSubscriptionRequest(
      new Request(`https://sub.example.com/${TOKEN}?format=mihomo`),
      kv,
    );
    expect(getRes.headers.get('Cache-Control')).toBe('no-store');
    expect(getRes.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(getRes.headers.get('Profile-Update-Interval')).toBe('12');
    expect(getRes.headers.get('Content-Disposition')).toBe(
      "attachment; filename='my-plan.yaml'; filename*=UTF-8''my-plan.yaml",
    );
    expect(getRes.headers.get('Subscription-Userinfo')).toBe(
      'upload=0; download=0; total=0; expire=1798761599',
    );

    const headRes = await handleSubscriptionRequest(
      new Request(`https://sub.example.com/${TOKEN}?format=mihomo`, { method: 'HEAD' }),
      kv,
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('Subscription-Userinfo')).toBe(
      'upload=0; download=0; total=0; expire=1798761599',
    );
    expect(await headRes.text()).toBe('');

    // 无 expireUnix 时不附带 Subscription-Userinfo
    const noExpireKv = memoryKv({
      [`tok:${TOKEN_HASH}`]: JSON.stringify(SAMPLE_TOKEN),
      'target:my-plan': JSON.stringify({ ...SAMPLE_TARGET, expireUnix: undefined }),
    });
    const noExpRes = await handleSubscriptionRequest(
      new Request(`https://sub.example.com/${TOKEN}`),
      noExpireKv.kv,
    );
    expect(noExpRes.headers.get('Subscription-Userinfo')).toBeNull();
  });

  it('访问记录保留最近 10 条、绝不记录客户端 IP，且日志写入异常不影响响应', async () => {
    const { kv, store } = memoryKv({
      [`tok:${TOKEN_HASH}`]: JSON.stringify(SAMPLE_TOKEN),
      'target:my-plan': JSON.stringify(SAMPLE_TARGET),
    });

    for (let i = 0; i < 12; i++) {
      const country = i === 11 ? undefined : `C${String.fromCharCode(65 + i)}`;
      await handleSubscriptionRequest(
        new Request(`https://sub.example.com/${TOKEN}`, {
          headers: {
            'CF-Connecting-IP': '203.0.113.99',
            'X-Forwarded-For': '198.51.100.88',
            'User-Agent': i % 2 === 0 ? 'FlClash/1.0' : 'v2rayN/6.0',
          },
        }),
        kv,
        undefined,
        country,
      );
    }

    const rawLog = store.get('log:iphone') ?? '';
    expect(rawLog).not.toContain('203.0.113.99');
    expect(rawLog).not.toContain('198.51.100.88');
    const logs = JSON.parse(rawLog) as Array<{ at: string; country: string; uaKind: string }>;
    expect(logs).toHaveLength(10);
    // 前两条 CA, CB 被挤出，第 12 条无国家记为 XX
    expect(logs[0]?.country).toBe('CC');
    expect(logs[9]?.country).toBe('XX');

    // KV 写入抛错时不影响 200 响应
    const brokenKv: KvLike = {
      get: (k) => kv.get(k),
      async put() {
        throw new Error('KV quota exceeded');
      },
    };
    const okRes = await handleSubscriptionRequest(
      new Request(`https://sub.example.com/${TOKEN}`),
      brokenKv,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe(SAMPLE_TARGET.linksBase64);
  });
});
