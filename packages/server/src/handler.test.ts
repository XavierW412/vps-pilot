import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { createHandler, MAX_BODY_BYTES } from './handler.js';
import { createTestD1 } from './testing/d1-node.js';
import type { Env } from './types.js';

const TOKEN = 'admin-token-for-tests-0123';
const INSTALL = '123e4567-e89b-12d3-a456-426614174000';
const NOW = new Date('2026-12-01T10:00:00.000Z');

let env: Env;
let raw: ReturnType<typeof createTestD1>['raw'];
let handler: ReturnType<typeof createHandler>;

beforeEach(() => {
  const t = createTestD1();
  raw = t.raw;
  env = { DB: t.db, ADMIN_TOKEN: TOKEN };
  handler = createHandler({ now: () => NOW });
});

const call = (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
  h = handler,
) =>
  h.fetch(
    new Request(`https://srv.test${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    }),
    env,
  );
const admin = { authorization: `Bearer ${TOKEN}` };

function incident(over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    id: '2026-12-01-1a2b3c4d',
    status: 'new',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T01:00:00.000Z',
    scheme: { id: 'single-3xui', version: '0.1.0' },
    step: { key: 'common/init', originVersion: '1.0.0' },
    env: { osId: 'ubuntu', osVersion: '24.04', arch: 'x86_64', virt: 'kvm' },
    errorCode: 'E_APT_LOCK',
    category: 'environment',
    signature: 'E_APT_LOCK|could not get lock',
    symptom: 'dpkg lock held by <host>',
    resolved: true,
    rootCause: 'unattended-upgrades running',
    fix: { commands: ['systemctl stop unattended-upgrades'], notes: 'wait then retry' },
    occurrences: 2,
    absorbedIn: null,
    ...over,
  };
}

function bundle(incidents: unknown[] = [incident()], over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    kind: 'vps-pilot-incidents',
    app: { name: 'vps-pilot', version: '0.1.0' },
    exportedAt: '2026-12-01T02:00:00.000Z',
    installId: INSTALL,
    playbooks: { 'single-3xui': '0.1.0' },
    incidents,
    extraRedactions: 0,
    ...over,
  };
}

function run(over: Record<string, unknown> = {}) {
  return {
    runId: 'r-0123456789abcdef0123',
    at: '2026-12-01T00:00:00.000Z',
    scheme: { id: 'single-3xui', version: '0.1.0' },
    topology: 'single',
    features: { cdn: false },
    roles: 1,
    ok: false,
    durationSec: 120,
    steps: [
      { key: 'common/init', status: 'ok', durationSec: 30 },
      { key: 'xui/install', status: 'failed', code: 'E_DOWNLOAD', durationSec: 5 },
    ],
    failedStep: 'xui/install',
    errorCode: 'E_DOWNLOAD',
    os: { id: 'ubuntu', version: '24.04', arch: 'x86_64', virt: 'kvm' },
    ...over,
  };
}

const telemetry = (runs: unknown[] = [run()]) => ({
  schemaVersion: 1,
  installId: INSTALL,
  app: { name: 'vps-pilot', version: '0.1.0' },
  runs,
});

async function errCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe('POST /v1/incidents', () => {
  it('接收并按 (installId, id) 去重', async () => {
    let res = await call('POST', '/v1/incidents', bundle());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1, duplicates: 0 });
    res = await call(
      'POST',
      '/v1/incidents',
      bundle([incident(), incident({ id: '2026-12-01-ffffffff' })]),
    );
    expect(await res.json()).toEqual({ accepted: 1, duplicates: 1 });
    const n = raw.prepare('SELECT COUNT(*) AS n FROM incidents').get() as { n: number };
    expect(n.n).toBe(2);
  });

  it('同一错题再次上传时更新内容；较旧的更新不覆盖较新的', async () => {
    await call('POST', '/v1/incidents', bundle([incident()]));
    await call(
      'POST',
      '/v1/incidents',
      bundle([incident({ occurrences: 5, updatedAt: '2026-12-01T05:00:00.000Z' })]),
    );
    await call(
      'POST',
      '/v1/incidents',
      bundle([incident({ occurrences: 1, updatedAt: '2026-11-30T00:00:00.000Z' })]),
    );
    const row = raw.prepare('SELECT occurrences FROM incidents').get() as { occurrences: number };
    expect(row.occurrences).toBe(5);
  });

  it('错误的 schemaVersion / kind / 条数超限 -> 400', async () => {
    expect((await call('POST', '/v1/incidents', bundle([], { schemaVersion: 2 }))).status).toBe(
      400,
    );
    expect((await call('POST', '/v1/incidents', bundle([], { kind: 'x' }))).status).toBe(400);
    const many = Array.from({ length: 201 }, (_, i) => incident({ id: `2026-12-01-${i}` }));
    const res = await call('POST', '/v1/incidents', bundle(many));
    expect(res.status).toBe(400);
    expect(await errCode(res)).toBe('E_BAD_REQUEST');
    expect((await call('POST', '/v1/incidents', 'not json')).status).toBe(400);
  });

  it('200 条以内可以接收', async () => {
    const many = Array.from({ length: 200 }, (_, i) => incident({ id: `2026-12-01-${i}` }));
    const res = await call('POST', '/v1/incidents', bundle(many));
    expect(await res.json()).toEqual({ accepted: 200, duplicates: 0 });
  });

  it('疑似敏感内容 -> 422，整个请求被拒绝，只返回路径不回显内容', async () => {
    const res = await call(
      'POST',
      '/v1/incidents',
      bundle([
        incident(),
        incident({ id: '2026-12-01-bbbbbbbb', symptom: 'failed to reach 203.0.113.7' }),
      ]),
    );
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).toContain('E_SENSITIVE');
    expect(text).toContain('incidents[1].symptom');
    expect(text).not.toContain('203.0.113.7');
    const n = raw.prepare('SELECT COUNT(*) AS n FROM incidents').get() as { n: number };
    expect(n.n).toBe(0);
  });

  it.each([
    ['IPv6', 'route via 2001:db8::1'],
    ['邮箱', 'owner someone@example.com'],
    ['长随机串', 'token Abcdef0123456789Abcdef0123456789'],
  ])('%s 命中 422', async (_n, symptom) => {
    const res = await call('POST', '/v1/incidents', bundle([incident({ symptom })]));
    expect(res.status).toBe(422);
  });

  it('同一 installId 每天最多 20 次，第二天重置', async () => {
    for (let i = 0; i < 20; i++) {
      expect((await call('POST', '/v1/incidents', bundle())).status).toBe(200);
    }
    const res = await call('POST', '/v1/incidents', bundle());
    expect(res.status).toBe(429);
    expect(await errCode(res)).toBe('E_RATE_LIMIT');
    const tomorrow = createHandler({ now: () => new Date('2026-12-02T00:00:01.000Z') });
    expect((await call('POST', '/v1/incidents', bundle(), {}, tomorrow)).status).toBe(200);
  });

  it('别的 installId 不受影响；全局上限生效', async () => {
    const tight = createHandler({ now: () => NOW, installDailyLimit: 1, globalDailyLimit: 3 });
    const as = (id: string) => bundle([incident()], { installId: id });
    expect((await call('POST', '/v1/incidents', as('aaaaaaaa-1'), {}, tight)).status).toBe(200);
    expect((await call('POST', '/v1/incidents', as('aaaaaaaa-1'), {}, tight)).status).toBe(429);
    expect((await call('POST', '/v1/incidents', as('bbbbbbbb-2'), {}, tight)).status).toBe(200);
    expect((await call('POST', '/v1/incidents', as('cccccccc-3'), {}, tight)).status).toBe(200);
    const res = await call('POST', '/v1/incidents', as('dddddddd-4'), {}, tight);
    expect(res.status).toBe(429);
  });

  it('单个 installId 超限后的请求不消耗全局配额', async () => {
    const tight = createHandler({ now: () => NOW, installDailyLimit: 1, globalDailyLimit: 3 });
    const as = (id: string) => bundle([incident()], { installId: id });
    expect((await call('POST', '/v1/incidents', as('aaaaaaaa-1'), {}, tight)).status).toBe(200);
    for (let i = 0; i < 10; i++) {
      expect((await call('POST', '/v1/incidents', as('aaaaaaaa-1'), {}, tight)).status).toBe(429);
    }
    expect((await call('POST', '/v1/incidents', as('bbbbbbbb-2'), {}, tight)).status).toBe(200);
    expect((await call('POST', '/v1/incidents', as('cccccccc-3'), {}, tight)).status).toBe(200);
    expect((await call('POST', '/v1/incidents', as('dddddddd-4'), {}, tight)).status).toBe(429);
  });

  it('incidents[i].id 必须是安全 ID 格式', async () => {
    for (const id of ['a@b.example.com', '1.2.3.4-1111', 'x y z w', 'ab']) {
      const res = await call('POST', '/v1/incidents', bundle([incident({ id })]));
      expect(res.status).toBe(400);
    }
  });

  it('请求体超过 256 KB -> 413（声明的和实际的都检查）', async () => {
    const big = bundle([incident({ symptom: 'x'.repeat(MAX_BODY_BYTES) })]);
    const res = await call('POST', '/v1/incidents', big);
    expect(res.status).toBe(413);
    // 不带 content-length 的流式请求体
    const payload = new TextEncoder().encode(JSON.stringify(big));
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(payload);
        c.close();
      },
    });
    const req = new Request('https://srv.test/v1/incidents', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect((await handler.fetch(req, env)).status).toBe(413);
  });
});

describe('POST /v1/telemetry', () => {
  it('接收并按 runId 去重', async () => {
    let res = await call('POST', '/v1/telemetry', telemetry());
    expect(await res.json()).toEqual({ accepted: 1, duplicates: 0 });
    res = await call(
      'POST',
      '/v1/telemetry',
      telemetry([run(), run({ runId: 'r-ffffffffffffffffffff' })]),
    );
    expect(await res.json()).toEqual({ accepted: 1, duplicates: 1 });
  });

  it('条数 > 100 -> 400；敏感 -> 422；限流 -> 429', async () => {
    const many = Array.from({ length: 101 }, (_, i) =>
      run({ runId: `r-${String(i).padStart(8, '0')}` }),
    );
    expect((await call('POST', '/v1/telemetry', telemetry(many))).status).toBe(400);
    const res = await call(
      'POST',
      '/v1/telemetry',
      telemetry([run({ failedStep: 'a@b.example.com' })]),
    );
    expect(res.status).toBe(422);
    expect(await res.text()).toContain('runs[0].failedStep');
    for (let i = 0; i < 20; i++) await call('POST', '/v1/telemetry', telemetry());
    expect((await call('POST', '/v1/telemetry', telemetry())).status).toBe(429);
  });

  it('错题与运行摘要的限流互相独立', async () => {
    for (let i = 0; i < 20; i++) await call('POST', '/v1/incidents', bundle());
    expect((await call('POST', '/v1/telemetry', telemetry())).status).toBe(200);
  });
});

describe('GET /v1/manifest', () => {
  it('公开、带缓存头；没有数据时给默认值', async () => {
    const res = await call('GET', '/v1/manifest');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(await res.json()).toEqual({
      latestCli: '0.0.0',
      minCli: '0.0.0',
      playbooks: {},
      notices: [],
    });
  });

  it('maintainer 更新后可读；过期公告不返回', async () => {
    const m = {
      latestCli: '0.2.0',
      minCli: '0.1.0',
      playbooks: { 'single-3xui': '0.2.0' },
      notices: [
        { id: 'n1', level: 'warn', text: '请升级', until: '2026-12-31' },
        { id: 'n2', level: 'info', text: '旧公告', until: '2026-11-01' },
        { id: 'n3', level: 'info', text: '长期公告' },
      ],
    };
    expect((await call('PUT', '/v1/admin/manifest', m, admin)).status).toBe(200);
    const body = (await (await call('GET', '/v1/manifest')).json()) as typeof m;
    expect(body.latestCli).toBe('0.2.0');
    expect(body.notices.map((n) => n.id)).toEqual(['n1', 'n3']);
  });

  it('PUT 校验结构', async () => {
    expect((await call('PUT', '/v1/admin/manifest', { latestCli: '1' }, admin)).status).toBe(400);
    const m = {
      latestCli: '1.0.0',
      minCli: '1.0.0',
      playbooks: {},
      notices: [{ id: 'x', level: 'bad', text: 't' }],
    };
    expect((await call('PUT', '/v1/admin/manifest', m, admin)).status).toBe(400);
  });
});

describe('维护者接口', () => {
  it('没有令牌 / 令牌错误 / 未配置令牌：全部同样的 401', async () => {
    const paths: Array<[string, string]> = [
      ['GET', '/v1/admin/incidents'],
      ['GET', '/v1/admin/runs/stats'],
      ['PUT', '/v1/admin/manifest'],
    ];
    const bodies: string[] = [];
    for (const [m, p] of paths) {
      for (const headers of [
        {} as Record<string, string>,
        { authorization: 'Bearer wrong' },
        { authorization: 'Basic abc' },
      ]) {
        const res = await call(m, p, m === 'PUT' ? {} : undefined, headers);
        expect(res.status).toBe(401);
        bodies.push(await res.text());
      }
    }
    expect(new Set(bodies).size).toBe(1);
    env = { ...env, ADMIN_TOKEN: undefined };
    const res = await call('GET', '/v1/admin/incidents', undefined, { authorization: 'Bearer ' });
    expect(res.status).toBe(401);
    expect(
      (await call('GET', '/v1/admin/incidents', undefined, { authorization: 'Bearer undefined' }))
        .status,
    ).toBe(401);
  });

  it('GET /v1/admin/incidents 按 (step, errorCode, signature) 聚合并支持过滤', async () => {
    const other = '223e4567-e89b-12d3-a456-426614174001';
    await call(
      'POST',
      '/v1/incidents',
      bundle([
        incident(),
        incident({ id: '2026-12-01-bbbbbbbb', errorCode: 'E_OTHER', signature: 'E_OTHER|x' }),
      ]),
    );
    await call(
      'POST',
      '/v1/incidents',
      bundle(
        [
          incident({
            occurrences: 3,
            resolved: false,
            rootCause: '',
            fix: { commands: [], notes: '' },
            updatedAt: '2026-12-02T01:00:00.000Z',
          }),
        ],
        { installId: other },
      ),
    );
    const res = await call('GET', '/v1/admin/incidents', undefined, admin);
    const { groups } = (await res.json()) as { groups: Array<Record<string, unknown>> };
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      step: 'common/init',
      errorCode: 'E_APT_LOCK',
      occurrences: 5,
      installs: 2,
      sampleRootCause: 'unattended-upgrades running',
      sampleFix: 'wait then retry',
      sampleFixCommands: ['systemctl stop unattended-upgrades'],
    });
    expect((await call('GET', '/v1/admin/incidents?limit=1.5', undefined, admin)).status).toBe(200);
    const f = await call('GET', '/v1/admin/incidents?errorCode=E_OTHER&limit=5', undefined, admin);
    expect(((await f.json()) as { groups: unknown[] }).groups).toHaveLength(1);
    const s = await call('GET', '/v1/admin/incidents?since=2027-01-01', undefined, admin);
    expect(((await s.json()) as { groups: unknown[] }).groups).toHaveLength(0);
    const st = await call('GET', '/v1/admin/incidents?step=nope', undefined, admin);
    expect(((await st.json()) as { groups: unknown[] }).groups).toHaveLength(0);
    expect((await call('GET', '/v1/admin/incidents?since=garbage', undefined, admin)).status).toBe(
      400,
    );
  });

  it('带 since 过滤时样例只取窗口内的行：已解决的行早于 since、未解决的行晚于 since', async () => {
    const other = '223e4567-e89b-12d3-a456-426614174001';
    await call(
      'POST',
      '/v1/incidents',
      bundle([incident({ updatedAt: '2026-11-01T00:00:00.000Z' })]),
    );
    await call(
      'POST',
      '/v1/incidents',
      bundle(
        [
          incident({
            resolved: false,
            rootCause: '',
            fix: { commands: [], notes: '' },
            updatedAt: '2026-12-01T00:00:00.000Z',
          }),
        ],
        { installId: other },
      ),
    );
    const res = await call('GET', '/v1/admin/incidents?since=2026-11-20', undefined, admin);
    const { groups } = (await res.json()) as { groups: Array<Record<string, unknown>> };
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      installs: 1,
      sampleRootCause: '',
      sampleFix: '',
      sampleFixCommands: [],
    });
  });

  it('时间字段统一存成 UTC 的 ISO 字符串', async () => {
    await call(
      'POST',
      '/v1/incidents',
      bundle([incident({ updatedAt: '2026-12-01T09:00:00+08:00' })]),
    );
    const row = raw.prepare('SELECT last_seen FROM incidents').get() as { last_seen: string };
    expect(row.last_seen).toBe('2026-12-01T01:00:00.000Z');
  });

  it('GET /v1/admin/runs/stats 统计成功率与失败分布', async () => {
    await call(
      'POST',
      '/v1/telemetry',
      telemetry([
        run({ runId: 'r-aaaaaaaaaaaa' }),
        run({ runId: 'r-bbbbbbbbbbbb', ok: true, failedStep: undefined, errorCode: undefined }),
        run({ runId: 'r-cccccccccccc', ok: true, failedStep: undefined, errorCode: undefined }),
      ]),
    );
    const res = await call('GET', '/v1/admin/runs/stats', undefined, admin);
    const body = (await res.json()) as {
      schemes: Array<Record<string, unknown>>;
      failures: Array<Record<string, unknown>>;
    };
    expect(body.schemes[0]).toMatchObject({
      schemeId: 'single-3xui',
      runs: 3,
      ok: 2,
      successRate: 0.667,
    });
    expect(body.failures).toEqual([
      {
        schemeId: 'single-3xui',
        schemeVersion: '0.1.0',
        failedStep: 'xui/install',
        errorCode: 'E_DOWNLOAD',
        count: 1,
      },
    ]);
    const s = await call('GET', '/v1/admin/runs/stats?since=2027-01-01', undefined, admin);
    expect(((await s.json()) as { schemes: unknown[] }).schemes).toHaveLength(0);
  });
});

describe('其他', () => {
  it('未知路径 404、方法不对 405、错误格式统一', async () => {
    const res = await call('GET', '/nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: 'E_NOT_FOUND', message: expect.any(String) },
    });
    expect((await call('GET', '/v1/incidents')).status).toBe(405);
    expect((await call('OPTIONS', '/v1/incidents')).status).toBe(405);
  });

  it('不开放 CORS', async () => {
    for (const res of [await call('GET', '/v1/manifest'), await call('GET', '/nope')]) {
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('不记录来源 IP：请求头里的 IP 不会进入任何表，代码里也不读取', async () => {
    await call('POST', '/v1/incidents', bundle(), {
      'cf-connecting-ip': '203.0.113.99',
      'x-forwarded-for': '203.0.113.98',
    });
    await call('POST', '/v1/telemetry', telemetry(), { 'cf-connecting-ip': '203.0.113.99' });
    const dump = JSON.stringify([
      raw.prepare('SELECT * FROM incidents').all(),
      raw.prepare('SELECT * FROM runs').all(),
      raw.prepare('SELECT * FROM rate').all(),
    ]);
    expect(dump).not.toContain('203.0.113');
    const src = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/connecting-ip|x-forwarded-for|x-real-ip|console\./i);
  });

  it('数据库异常时返回通用 500，不泄露内容', async () => {
    const broken: Env = {
      ...env,
      DB: {
        prepare() {
          throw new Error('boom 203.0.113.5');
        },
        batch: async () => [],
      },
    };
    const res = await handler.fetch(new Request('https://srv.test/v1/manifest'), broken);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('203.0.113.5');
  });
});
