import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer } from 'node:tls';
import { describe, expect, it } from 'vitest';
import { TEST_CERT_1, TEST_KEY_1 } from '../cloudflare/test-fixtures.js';
import { LEGACY_SECURITY } from '../plan/types.js';
import { DeploymentStore } from '../store/deployments.js';
import { type HostRecord, HostStore } from '../store/hosts.js';
import {
  allProbesFailed,
  applyResults,
  classifyError,
  DEFAULT_REFERENCE_HOSTS,
  daysUntil,
  describeJudgement,
  expiryReminders,
  inspectOnce,
  type ProbeFn,
  probeAll,
  probeReferences,
  probeTarget,
  readDaemonStatus,
} from './inspect.js';
import type { ResultKind, TargetResult } from './judge.js';
import { acquireLock, lockPath } from './lock.js';
import type { Notifier } from './notify.js';
import { runDaemon } from './run.js';
import { DEFAULT_CONFIG, emptyState, readNotifications, readState, writeState } from './state.js';
import type { ProbeTarget } from './targets.js';

const T = (id: string, kind: ProbeTarget['kind']): ProbeTarget => ({
  id,
  group: 'p/main',
  groupName: '东京',
  kind,
  label: kind,
  host: `${id}.example`,
  port: 1000,
});
const targets = [T('r', 'reality'), T('s', 'ssh'), T('c', 'cdn'), T('h', 'hysteria2')];

const round = (n: number, byId: Record<string, ResultKind>) =>
  new Map<string, TargetResult>(
    targets.map((t) => [
      t.id,
      { at: `t${n}`, kind: t.kind === 'hysteria2' ? 'skipped' : (byId[t.id] ?? 'ok'), detail: '' },
    ]),
  );

describe('applyResults：只在状态变化时通知', () => {
  it('单次失败不通知；连续失败通知一次；持续失败不重复；恢复通知一次', () => {
    const blocked = { r: 'timeout', s: 'timeout' } as const;
    let state = emptyState();
    const now = new Date('2026-06-01T00:00:00Z');

    let r = applyResults(state, targets, round(1, blocked), 2, now);
    expect(r.notifications).toHaveLength(0);
    state = r.state;

    r = applyResults(state, targets, round(2, blocked), 2, now);
    expect(r.groups[0]?.judgement.status).toBe('blocked_suspected');
    expect(r.notifications).toHaveLength(1);
    expect(r.notifications[0]?.title).toContain('疑似被墙');
    expect(r.notifications[0]?.body).toContain('r.example:1000');
    state = r.state;

    r = applyResults(state, targets, round(3, blocked), 2, now);
    expect(r.notifications).toHaveLength(0);
    state = r.state;

    r = applyResults(state, targets, round(4, {}), 2, now);
    expect(r.notifications).toHaveLength(1);
    expect(r.notifications[0]?.type).toBe('recovered');
    state = r.state;

    r = applyResults(state, targets, round(5, {}), 2, now);
    expect(r.notifications).toHaveLength(0);
  });

  it('失败类状态之间变化（down → blocked_suspected）再通知一次', () => {
    let state = emptyState();
    const now = new Date();
    const allDown = { r: 'timeout', s: 'timeout', c: 'timeout' } as const;
    for (let i = 0; i < 2; i++)
      state = applyResults(state, targets, round(i, allDown), 2, now).state;
    expect(state.groups['p/main']?.notifiedStatus).toBe('down');
    const r1 = applyResults(state, targets, round(3, { r: 'timeout', s: 'timeout' }), 2, now);
    expect(r1.groups[0]?.judgement.status).toBe('blocked_suspected'); // CDN 恢复通了
    expect(r1.notifications).toHaveLength(1);
    expect(r1.notifications[0]?.title).toContain('疑似被墙');
    const r2 = applyResults(r1.state, targets, round(4, { r: 'timeout', s: 'timeout' }), 2, now);
    expect(r2.notifications).toHaveLength(0);
  });

  it('历史只保留 10 条，不再存在的目标被丢弃', () => {
    let state = emptyState();
    for (let i = 0; i < 12; i++)
      state = applyResults(state, targets, round(i, {}), 2, new Date()).state;
    expect(state.targets.r?.history).toHaveLength(10);
    const fewer = applyResults(state, targets.slice(0, 2), round(99, {}), 2, new Date()).state;
    expect(Object.keys(fewer.targets).sort()).toEqual(['r', 's']);
  });
});

describe('classifyError', () => {
  it('超时 / 拒绝 / 其他', () => {
    expect(classifyError('TCP 连接失败：timeout')).toBe('timeout');
    expect(classifyError('TLS 握手超时')).toBe('timeout');
    expect(classifyError('TCP 连接失败：ETIMEDOUT')).toBe('timeout');
    expect(classifyError('TCP 连接失败：ECONNREFUSED')).toBe('refused');
    expect(classifyError('certificate has expired')).toBe('error');
  });
});

describe('到期提醒', () => {
  const host = (expiresAt?: string): HostRecord => ({
    id: 'h1',
    address: '1.2.3.4',
    sshPort: 22,
    username: 'root',
    auth: 'password',
    createdAt: '',
    expiresAt,
  });
  const day = (d: number) => new Date(2026, 5, d, 9, 30);

  it('daysUntil 按本地日期算', () => {
    expect(daysUntil('2026-06-10', day(10))).toBe(0);
    expect(daysUntil('2026-06-10', new Date(2026, 5, 3, 23, 59))).toBe(7);
    expect(daysUntil('2026-06-10', day(11))).toBe(-1);
    expect(daysUntil('bad', day(1))).toBeUndefined();
  });

  it('7 / 3 / 1 / 0 天各提醒一次，不重复', () => {
    let expiry: ReturnType<typeof expiryReminders>['expiry'] = {};
    const sent: string[] = [];
    for (const d of [1, 2, 3, 3, 4, 7, 7, 8, 9, 9, 10, 10, 11]) {
      const r = expiryReminders([host('2026-06-10')], expiry, day(d));
      expiry = r.expiry;
      for (const n of r.notifications) sent.push(`${d}:${n.title}`);
    }
    expect(sent).toEqual([
      '3:h1 7 天后到期',
      '7:h1 3 天后到期',
      '9:h1 1 天后到期',
      '10:h1 今天到期',
    ]);
  });

  it('关得久（直接到了 2 天前）只提醒一次最近的档位', () => {
    const r = expiryReminders([host('2026-06-10')], {}, day(8));
    expect(r.notifications).toHaveLength(1);
    expect(r.notifications[0]?.title).toBe('h1 2 天后到期');
    expect(expiryReminders([host('2026-06-10')], r.expiry, day(8)).notifications).toHaveLength(0);
  });

  it('改了到期日 → 重新计；没有到期日 / 太远 → 不提醒', () => {
    const first = expiryReminders([host('2026-06-10')], {}, day(9));
    const changed = expiryReminders([host('2026-06-11')], first.expiry, day(9));
    expect(changed.notifications).toHaveLength(1);
    expect(expiryReminders([host()], {}, day(9)).notifications).toHaveLength(0);
    expect(expiryReminders([host('2026-12-31')], {}, day(9)).notifications).toHaveLength(0);
  });
});

function setupDeployment() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-inspect-'));
  const hosts = new HostStore(dir);
  hosts.upsert({
    id: 'h1',
    address: '203.0.113.7',
    sshPort: 14022,
    username: 'root',
    auth: 'password',
    createdAt: '',
    expiresAt: '2026-06-02',
  });
  const store = new DeploymentStore(dir);
  store.save({
    version: 2,
    planName: 'h1-single-3xui',
    schemeId: 'single-3xui',
    schemeVersion: '1',
    hosts: { main: 'h1' },
    inputs: {},
    security: { ...LEGACY_SECURITY },
    facts: {},
    steps: {},
    secretNames: [],
    startedAt: '',
    updatedAt: '',
  });
  const out = store.outputsDir('h1', 'single-3xui');
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, 'entries.json'),
    JSON.stringify({
      exits: [
        {
          id: 'main',
          name: '东京',
          entries: [
            {
              kind: 'reality',
              name: 'a',
              backup: false,
              shareLink: 'vless://u@203.0.113.7:23456?sni=www.example.org#a',
            },
            {
              kind: 'cdn',
              name: 'b',
              backup: true,
              shareLink: 'vless://u@cdn.example.com:2053?sni=cdn.example.com#b',
            },
          ],
        },
      ],
    }),
  );
  return { dir, hosts };
}

describe('inspectOnce', () => {
  const blockedProbe: ProbeFn = async (t) => ({
    at: 'x',
    kind: t.kind === 'cdn' ? 'ok' : 'timeout',
    detail: '',
  });
  const recorder = () => {
    const sent: string[] = [];
    const n: Notifier = {
      async notify(title) {
        sent.push(title);
      },
    };
    return { sent, n };
  };

  it('persist=false：不写状态、不通知', async () => {
    const { dir, hosts } = setupDeployment();
    const { sent, n } = recorder();
    const rep = await inspectOnce({
      dataDir: dir,
      hosts,
      notifier: n,
      probe: blockedProbe,
      config: DEFAULT_CONFIG,
      now: new Date(2026, 5, 1),
    });
    expect(rep.targets).toHaveLength(3);
    expect(sent).toEqual([]);
    expect(readState(dir).lastCheckAt).toBeUndefined();
  });

  it('persist=true：状态变化才通知并写 notifications.jsonl；notify=false 只记录', async () => {
    const { dir, hosts } = setupDeployment();
    const { sent, n } = recorder();
    const base = { dataDir: dir, hosts, notifier: n, probe: blockedProbe, persist: true };
    await inspectOnce({ ...base, config: DEFAULT_CONFIG, now: new Date(2026, 5, 1) });
    // 第一次：到期提醒（明天到期 → 1 天档）；入口只失败一次，不报
    expect(sent).toEqual(['h1 1 天后到期']);
    await inspectOnce({ ...base, config: DEFAULT_CONFIG, now: new Date(2026, 5, 1, 1) });
    expect(sent).toEqual(['h1 1 天后到期', '东京：疑似被墙']);
    await inspectOnce({
      ...base,
      config: { ...DEFAULT_CONFIG, notify: false },
      now: new Date(2026, 5, 1, 2),
    });
    expect(sent).toHaveLength(2);
    const log = readNotifications(10, dir);
    expect(log.map((x) => x.title)).toEqual(['东京：疑似被墙', 'h1 1 天后到期']);
    expect(log[0]?.delivered).toBe(true);
    const status = readDaemonStatus(dir);
    expect(status.groups[0]?.status).toBe('blocked_suspected');
    expect(status.groups[0]?.targets.find((t) => t.kind === 'hysteria2')).toBeUndefined();
  });
});

describe('runDaemon', () => {
  it('持锁循环，abort 后释放锁；已有实例时不启动', async () => {
    const { dir, hosts } = setupDeployment();
    const ac = new AbortController();
    let calls = 0;
    const logs: string[] = [];
    const ok = await runDaemon({
      dataDir: dir,
      hosts,
      notifier: null,
      signal: ac.signal,
      log: (l) => logs.push(l),
      inspect: async () => {
        calls++;
        return { at: '', targets: [], results: {}, groups: [], notifications: [] };
      },
      sleep: async () => {
        if (calls >= 2) ac.abort();
      },
    });
    expect(ok).toBe(true);
    expect(calls).toBe(2);
    // 锁已释放；另一个存活实例持锁时不启动
    const lock = acquireLock(dir, { pid: 7 });
    expect('release' in lock).toBe(true);
    const second = await runDaemon({
      dataDir: dir,
      hosts,
      notifier: null,
      signal: new AbortController().signal,
      pid: 8,
      isAlive: () => true,
      log: (l) => logs.push(l),
    });
    expect(second).toBe(false);
    expect(logs.at(-1)).toContain('已有常驻进程');
  });

  it('本机断网与巡检中途中断：记录断网说明；收到 abort 后及时退出并释放锁', async () => {
    const { dir, hosts } = setupDeployment();
    const ac = new AbortController();
    const logs: string[] = [];
    let step = 0;
    const started = await runDaemon({
      dataDir: dir,
      hosts,
      notifier: null,
      signal: ac.signal,
      log: (l) => logs.push(l),
      inspect: async ({ signal }) => {
        step++;
        if (step === 1) {
          return {
            at: '',
            targets: [],
            results: {},
            groups: [],
            notifications: [],
            networkDown: true,
          };
        }
        ac.abort();
        expect(signal?.aborted).toBe(true);
        return { at: '', targets: [], results: {}, groups: [], notifications: [], aborted: true };
      },
      sleep: async () => {},
    });
    expect(started).toBe(true);
    expect(logs.some((l) => l.includes('本机网络似乎不可用'))).toBe(true);
    expect(existsSync(lockPath(dir))).toBe(false);
  });
});

describe('relay 方案 landing 组疑似被墙文案', () => {
  it('landing 组触发 blocked_suspected 时说明落地机仍在运行、经中转入口与 SSH 不通', () => {
    const landingTargets: ProbeTarget[] = [
      { ...T('r', 'reality'), group: 'planA/landing', groupName: '日本落地' },
      { ...T('s', 'ssh'), group: 'planA/landing', groupName: '日本落地' },
      { ...T('c', 'cdn'), group: 'planA/landing', groupName: '日本落地' },
    ];
    const mkMap = () =>
      new Map<string, TargetResult>([
        ['r', { at: 't', kind: 'timeout', detail: '' }],
        ['s', { at: 't', kind: 'timeout', detail: '' }],
        ['c', { at: 't', kind: 'ok', detail: '' }],
      ]);

    const now = new Date('2026-06-01T00:00:00Z');
    const s1 = applyResults(emptyState(), landingTargets, mkMap(), 2, now).state;
    const r2 = applyResults(s1, landingTargets, mkMap(), 2, now);

    const expectedText = '落地机仍在运行（CDN 可达），经中转的入口与 SSH 不通';
    expect(r2.groups[0]?.judgement.status).toBe('blocked_suspected');
    expect(r2.groups[0]?.judgement.reason).toContain(expectedText);
    expect(r2.notifications[0]?.body).toContain(expectedText);

    const dir = mkdtempSync(join(tmpdir(), 'vp-relay-msg-'));
    writeState(dir, r2.state);
    expect(readDaemonStatus(dir).groups[0]?.reason).toContain(expectedText);

    // 非 landing 组保持原说明
    expect(
      describeJudgement('planA/main', {
        status: 'blocked_suspected',
        reason: '原始说明',
        targets: {},
      }).reason,
    ).toBe('原始说明');
  });
});

describe('本机断网防误报', () => {
  it('allProbesFailed：所有非 skipped 目标都失败（且至少 1 个）才需要用参照点确认', () => {
    const onlySkipped = [T('h', 'hysteria2')];
    expect(
      allProbesFailed(onlySkipped, new Map([['h', { at: 't', kind: 'skipped', detail: '' }]])),
    ).toBe(false);
    expect(allProbesFailed([], new Map())).toBe(false);

    // 单主机无 CDN：Reality + SSH 同属一台主机，全失败只说明“可能断网”，要靠参照点确认
    const singleHost: ProbeTarget[] = [
      { ...T('r', 'reality'), host: '203.0.113.7', port: 23456 },
      { ...T('s', 'ssh'), host: '203.0.113.7', port: 14022 },
      { ...T('h', 'hysteria2'), host: '203.0.113.7', port: 23456 },
    ];
    expect(
      allProbesFailed(
        singleHost,
        new Map<string, TargetResult>([
          ['r', { at: 't', kind: 'timeout', detail: '' }],
          ['s', { at: 't', kind: 'error', detail: 'ENETUNREACH' }],
          ['h', { at: 't', kind: 'skipped', detail: '' }],
        ]),
      ),
    ).toBe(true);

    // 有任一目标（如 CDN）通则不是本机断网
    expect(allProbesFailed(targets, round(1, { r: 'timeout', s: 'timeout', c: 'ok' }))).toBe(false);
  });

  it('全目标探测失败且参照点也全不通：判为本机断网，不写 state.json 历史、不发送通知', async () => {
    const { dir, hosts } = setupDeployment();
    // 先跑一轮全通写入基准状态
    await inspectOnce({
      dataDir: dir,
      hosts,
      notifier: null,
      persist: true,
      config: DEFAULT_CONFIG,
      now: new Date(2026, 4, 1),
      probe: async () => ({ at: 'ok1', kind: 'ok', detail: '' }),
    });
    const before = readState(dir);
    expect(before.targets['h1/single-3xui/main|reality|203.0.113.7:23456']?.history).toHaveLength(
      1,
    );

    const sent: string[] = [];
    const notifier: Notifier = {
      async notify(title) {
        sent.push(title);
      },
    };
    // 第二轮：本机断网（连 CDN 在内所有已探测目标全部失败，且日期到了到期提醒档位）
    const rep = await inspectOnce({
      dataDir: dir,
      hosts,
      notifier,
      persist: true,
      config: DEFAULT_CONFIG,
      now: new Date(2026, 5, 1),
      probe: async (t) => ({
        at: 'down1',
        kind: t.kind === 'hysteria2' ? 'skipped' : 'timeout',
        detail: 'timeout',
      }),
      referenceProbe: async () => false,
    });
    expect(rep.networkDown).toBe(true);
    expect(rep.notifications).toEqual([]);
    expect(sent).toEqual([]);
    // state.json 未被写入新历史或更新 lastCheckAt
    const after = readState(dir);
    expect(after).toEqual(before);
    expect(readNotifications(10, dir)).toEqual([]);
  });
});

describe('单台 VPS 全失败但参照点可达', () => {
  it('参照点通：按真实故障处理，写历史、判 down 并通知；参照点用配置或默认值', async () => {
    const { dir, hosts } = setupDeployment();
    const sent: string[] = [];
    const notifier: Notifier = {
      async notify(title) {
        sent.push(title);
      },
    };
    const refCalls: Array<readonly string[]> = [];
    const run = (n: number, config = DEFAULT_CONFIG) =>
      inspectOnce({
        dataDir: dir,
        hosts,
        notifier,
        persist: true,
        config,
        now: new Date(2026, 4, n),
        probe: async (t) => ({
          at: `d${n}`,
          kind: t.kind === 'hysteria2' ? 'skipped' : 'timeout',
          detail: 'timeout',
        }),
        referenceProbe: async (refs) => {
          refCalls.push(refs);
          return true;
        },
      });
    await run(1);
    const rep = await run(2, { ...DEFAULT_CONFIG, referenceHosts: ['192.0.2.1:443'] });
    expect(rep.networkDown).toBeUndefined();
    expect(rep.groups.some((g) => g.judgement.status !== 'ok')).toBe(true);
    expect(rep.groups.some((g) => g.judgement.status === 'unknown')).toBe(false);
    expect(sent.length).toBeGreaterThan(0);
    expect(readState(dir).lastCheckAt).toBeDefined();
    expect(readNotifications(10, dir).length).toBeGreaterThan(0);
    expect(refCalls[0]).toEqual(DEFAULT_REFERENCE_HOSTS);
    expect(refCalls[1]).toEqual(['192.0.2.1:443']);
  });

  it('有目标通时不探测参照点', async () => {
    const { dir, hosts } = setupDeployment();
    let called = false;
    await inspectOnce({
      dataDir: dir,
      hosts,
      notifier: null,
      config: DEFAULT_CONFIG,
      probe: async (t) => ({
        at: 'x',
        kind: t.kind === 'hysteria2' ? 'skipped' : t.kind === 'ssh' ? 'timeout' : 'ok',
        detail: '',
      }),
      referenceProbe: async () => {
        called = true;
        return false;
      },
    });
    expect(called).toBe(false);
  });

  it('probeReferences：任一参照点 TLS 握手成功即为 true；全部失败为 false；非法端口不抛错', async () => {
    const server = createTlsServer({ key: TEST_KEY_1, cert: TEST_CERT_1 }, (s) => s.end());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    // 只完成 TCP 握手、不回应 TLS（强制门户 / TUN 的行为）：不算通
    const plain = createServer(() => {});
    await new Promise<void>((r) => plain.listen(0, '127.0.0.1', r));
    const plainPort = (plain.address() as AddressInfo).port;
    try {
      expect(await probeReferences(['127.0.0.1:1', `127.0.0.1:${port}`], 1000)).toBe(true);
      expect(await probeReferences(['127.0.0.1:1', 'bad'], 1000)).toBe(false);
      expect(await probeReferences([`127.0.0.1:${plainPort}`], 300)).toBe(false);
      // 端口非法：该参照点算不通，其他参照点照常
      expect(await probeReferences(['x.example:0', 'x.example:70000'], 300)).toBe(false);
      expect(await probeReferences(['x.example:70000', `127.0.0.1:${port}`], 1000)).toBe(true);
    } finally {
      server.close();
      plain.close();
    }
  });
});

describe('锁被接管后原实例退出', () => {
  it('runDaemon：锁被另一个 pid 接管后，原实例正常返回且不再写 state / 通知', async () => {
    const { dir, hosts } = setupDeployment();
    const logs: string[] = [];
    let calls = 0;
    const started = await runDaemon({
      dataDir: dir,
      hosts,
      notifier: null,
      signal: new AbortController().signal,
      pid: 111,
      log: (l) => logs.push(l),
      // 第一轮巡检期间锁被 pid 222 接管；真实 inspectOnce 在写入前检查归属
      inspect: async (o) => {
        calls++;
        writeFileSync(lockPath(dir), JSON.stringify({ pid: 222, startedAt: 'x' }));
        return inspectOnce({
          ...o,
          probe: async () => ({ at: 'x', kind: 'timeout', detail: '' }),
          referenceProbe: async () => true,
        });
      },
      sleep: async () => {},
    });
    expect(started).toBe(true);
    expect(calls).toBe(1);
    expect(logs.some((l) => l.includes('锁已被其他实例接管，本实例退出'))).toBe(true);
    expect(readState(dir).lastCheckAt).toBeUndefined();
    expect(readNotifications(10, dir)).toEqual([]);
    // 不删别人的锁
    expect(JSON.parse(readFileSync(lockPath(dir), 'utf8')).pid).toBe(222);
  });

  it('runDaemon：每轮开始前发现锁已不是自己就不再巡检', async () => {
    const { dir, hosts } = setupDeployment();
    let calls = 0;
    await runDaemon({
      dataDir: dir,
      hosts,
      notifier: null,
      signal: new AbortController().signal,
      pid: 111,
      inspect: async () => {
        calls++;
        return { at: '', targets: [], results: {}, groups: [], notifications: [] };
      },
      sleep: async () => {
        writeFileSync(lockPath(dir), JSON.stringify({ pid: 222 }));
      },
    });
    expect(calls).toBe(1);
  });

  it('心跳发现锁被接管时调用 onLost（只一次）', async () => {
    const { dir } = setupDeployment();
    const lock = acquireLock(dir, { pid: 111 });
    if (!('release' in lock)) throw new Error('应拿到锁');
    let lost = 0;
    lock.startHeartbeat(20, () => lost++);
    await new Promise((r) => setTimeout(r, 60));
    expect(lost).toBe(0);
    writeFileSync(lockPath(dir), JSON.stringify({ pid: 222 }));
    await new Promise((r) => setTimeout(r, 100));
    expect(lost).toBe(1);
    lock.release();
    expect(JSON.parse(readFileSync(lockPath(dir), 'utf8')).pid).toBe(222);
  });
});

describe('AbortSignal 优雅中断巡检', () => {
  it('probeAll：信号触发后不再启动排队目标的探测，并及时结束当前轮次', async () => {
    const many = Array.from({ length: 7 }, (_, i) => T(`t${i}`, 'reality'));
    const ac = new AbortController();
    const started: string[] = [];
    const t0 = Date.now();
    const results = await probeAll(
      many,
      async (t) => {
        started.push(t.id);
        if (started.length === 4) ac.abort();
        // 模拟很慢的探测（若不中断会卡 5 秒）
        await new Promise((r) => setTimeout(r, 5_000));
        return { at: 'x', kind: 'ok', detail: '' };
      },
      5_000,
      ac.signal,
    );
    expect(Date.now() - t0).toBeLessThan(1_000);
    // 并发上限 4：第 4 个启动时 abort，后续 t4 / t5 / t6 绝不再启动探测
    expect(started).toEqual(['t0', 't1', 't2', 't3']);
    for (const r of results.values()) expect(r.kind).toBe('skipped');
  });

  it('inspectOnce：中断时不保存状态、不发送通知，返回 aborted=true', async () => {
    const { dir, hosts } = setupDeployment();
    const ac = new AbortController();
    const sent: string[] = [];
    const rep = await inspectOnce({
      dataDir: dir,
      hosts,
      notifier: {
        async notify(title) {
          sent.push(title);
        },
      },
      persist: true,
      config: DEFAULT_CONFIG,
      now: new Date(2026, 5, 1),
      signal: ac.signal,
      probe: async () => {
        ac.abort();
        return { at: 'x', kind: 'timeout', detail: '' };
      },
    });
    expect(rep.aborted).toBe(true);
    expect(rep.notifications).toEqual([]);
    expect(sent).toEqual([]);
    expect(readState(dir).lastCheckAt).toBeUndefined();
  });
});

describe('probeTarget', () => {
  it('Reality 探测成功时注明仅验证端口 + TLS 可达（未验证 Reality 密钥）', async () => {
    const srv = createTlsServer({ key: TEST_KEY_1, cert: TEST_CERT_1 }, (socket) => socket.end());
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as AddressInfo).port;
    try {
      const r = await probeTarget(
        {
          id: 'r',
          group: 'p/main',
          groupName: '东京',
          kind: 'reality',
          label: 'Reality',
          host: '127.0.0.1',
          port,
          sni: 'example.com',
        },
        3_000,
      );
      expect(r.kind).toBe('ok');
      expect(r.detail).toContain('端口 + TLS 可达');
      expect(r.detail).toContain('未验证 Reality 密钥');
      expect(r.detail).not.toContain('节点可用');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
