import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acquireLock, LOCK_STALE_MS, lockPath } from './lock.js';
import {
  appendNotification,
  DEFAULT_CONFIG,
  HISTORY_LIMIT,
  NOTIFICATION_LIMIT,
  normalizeConfig,
  pushResult,
  readDaemonConfig,
  readDaemonConfigWithWarning,
  readNotifications,
  readState,
  writeDaemonConfig,
  writeState,
} from './state.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'vp-daemon-'));

describe('state', () => {
  it('每个目标只保留最近 10 次结果', () => {
    let h: ReturnType<typeof pushResult> = [];
    for (let i = 0; i < 15; i++) h = pushResult(h, { at: String(i), kind: 'ok', detail: '' });
    expect(h).toHaveLength(HISTORY_LIMIT);
    expect(h[0]?.at).toBe('5');
    expect(h.at(-1)?.at).toBe('14');
  });

  it('读写 state.json，权限 0600；损坏文件当作空', () => {
    const dir = tmp();
    expect(readState(dir).targets).toEqual({});
    const s = readState(dir);
    s.lastCheckAt = 'x';
    writeState(dir, s);
    expect(readState(dir).lastCheckAt).toBe('x');
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'daemon', 'state.json')).mode & 0o777).toBe(0o600);
    }
  });
});

describe('notifications.jsonl', () => {
  it('最多保留 500 行，新的在前读出', () => {
    const dir = tmp();
    for (let i = 0; i < NOTIFICATION_LIMIT + 20; i++) {
      appendNotification(dir, { at: String(i), type: 'status', title: `t${i}`, body: 'b' });
    }
    const lines = readFileSync(join(dir, 'daemon', 'notifications.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean);
    expect(lines).toHaveLength(NOTIFICATION_LIMIT);
    const recent = readNotifications(3, dir);
    expect(recent.map((n) => n.title)).toEqual([
      `t${NOTIFICATION_LIMIT + 19}`,
      `t${NOTIFICATION_LIMIT + 18}`,
      `t${NOTIFICATION_LIMIT + 17}`,
    ]);
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'daemon', 'notifications.jsonl')).mode & 0o777).toBe(0o600);
    }
  });

  it('没有文件 → 空列表', () => {
    expect(readNotifications(10, tmp())).toEqual([]);
  });
});

describe('config', () => {
  it('默认值与规范化（间隔不小于 5 分钟，failThreshold 限制在 1–10 整数）', () => {
    const dir = tmp();
    expect(readDaemonConfig(dir)).toEqual(DEFAULT_CONFIG);
    expect(normalizeConfig({ intervalMinutes: 1 }).intervalMinutes).toBe(30);
    expect(normalizeConfig({ failThreshold: 99 }).failThreshold).toBe(10);
    expect(
      normalizeConfig({ referenceHosts: ['1.1.1.1:443', 'bad', 5 as never] }).referenceHosts,
    ).toEqual(['1.1.1.1:443']);
    expect(normalizeConfig({ referenceHosts: ['bad'] }).referenceHosts).toBeUndefined();
    // 端口须为 1–65535；支持带方括号的 IPv6 字面量
    expect(
      normalizeConfig({
        referenceHosts: [
          'a.test:0',
          'a.test:65536',
          'a.test:65535',
          '[2400:3200::1]:443',
          '2400::1:443',
          '[::1]',
        ],
      }).referenceHosts,
    ).toEqual(['a.test:65535', '[2400:3200::1]:443']);
    expect(normalizeConfig({ failThreshold: 0 }).failThreshold).toBe(1);
    expect(normalizeConfig({ failThreshold: -3 }).failThreshold).toBe(1);
    expect(normalizeConfig({ failThreshold: 3.9 }).failThreshold).toBe(3);
    expect(normalizeConfig({ failThreshold: null as never }).failThreshold).toBe(
      DEFAULT_CONFIG.failThreshold,
    );
    expect(normalizeConfig({ intervalMinutes: 5, failThreshold: 3, notify: false })).toEqual({
      intervalMinutes: 5,
      failThreshold: 3,
      notify: false,
    });
    writeDaemonConfig(dir, { intervalMinutes: 10, notify: false, failThreshold: 4 });
    expect(readDaemonConfig(dir).intervalMinutes).toBe(10);
  });

  it('readDaemonConfigWithWarning：不存在无警告；损坏或非对象 JSON 返回默认配置并带警告', () => {
    const dir = tmp();
    expect(readDaemonConfigWithWarning(dir)).toEqual({ config: DEFAULT_CONFIG });

    mkdirSync(join(dir, 'daemon'), { recursive: true });
    writeFileSync(join(dir, 'daemon', 'config.json'), '{"intervalMinutes": 15}');
    const ok = readDaemonConfigWithWarning(dir);
    expect(ok.warning).toBeUndefined();
    expect(ok.config.intervalMinutes).toBe(15);

    writeFileSync(join(dir, 'daemon', 'config.json'), '{ broken json');
    const broken = readDaemonConfigWithWarning(dir);
    expect(broken.config).toEqual(DEFAULT_CONFIG);
    expect(broken.warning).toContain('config.json');
    expect(broken.warning).toContain('已损坏');

    writeFileSync(join(dir, 'daemon', 'config.json'), '["not","object"]');
    const arr = readDaemonConfigWithWarning(dir);
    expect(arr.config).toEqual(DEFAULT_CONFIG);
    expect(arr.warning).toContain('格式不正确');
  });
});

describe('单实例锁', () => {
  it('第二个实例拿不到锁；释放后可再拿', () => {
    const dir = tmp();
    const a = acquireLock(dir, { pid: 100, isAlive: () => true });
    expect('release' in a).toBe(true);
    const b = acquireLock(dir, { pid: 200, isAlive: () => true });
    expect(b).toEqual({ held: 100 });
    if ('release' in a) a.release();
    const c = acquireLock(dir, { pid: 200, isAlive: () => true });
    expect('release' in c).toBe(true);
  });

  it('陈旧锁（持有进程已不存在）可接管', () => {
    const dir = tmp();
    acquireLock(dir, { pid: 100 });
    const b = acquireLock(dir, { pid: 200, isAlive: () => false });
    expect('release' in b).toBe(true);
    expect(JSON.parse(readFileSync(lockPath(dir), 'utf8')).pid).toBe(200);
  });

  it('心跳新鲜且进程存活 → 不能接管（即使 startedAt 很早）', () => {
    const dir = tmp();
    acquireLock(dir, { pid: 100, now: Date.now() - 86_400_000 });
    expect(acquireLock(dir, { pid: 200, isAlive: () => true })).toEqual({ held: 100 });
  });

  it('PID 复用：pid 活着但心跳已过期 → 接管', () => {
    const dir = tmp();
    acquireLock(dir, { pid: 100 });
    const old = new Date(Date.now() - LOCK_STALE_MS - 1_000);
    utimesSync(lockPath(dir), old, old);
    const b = acquireLock(dir, { pid: 200, isAlive: () => true });
    expect('release' in b).toBe(true);
    expect(JSON.parse(readFileSync(lockPath(dir), 'utf8')).pid).toBe(200);
  });

  it('心跳过期的边界：3 分钟内仍被持有', () => {
    const dir = tmp();
    acquireLock(dir, { pid: 100 });
    const t = new Date(Date.now() - LOCK_STALE_MS + 30_000);
    utimesSync(lockPath(dir), t, t);
    expect(acquireLock(dir, { pid: 200, isAlive: () => true })).toEqual({ held: 100 });
  });

  it('heartbeat 刷新 mtime，使过期的锁重新变新鲜；别人的锁不会被刷新', () => {
    const dir = tmp();
    const a = acquireLock(dir, { pid: 100 });
    if (!('release' in a)) throw new Error('应拿到锁');
    const old = new Date(Date.now() - LOCK_STALE_MS - 1_000);
    utimesSync(lockPath(dir), old, old);
    a.heartbeat();
    expect(Date.now() - statSync(lockPath(dir)).mtimeMs).toBeLessThan(5_000);
    expect(acquireLock(dir, { pid: 200, isAlive: () => true })).toEqual({ held: 100 });

    // 被别人接管后，旧持有者的心跳不动新锁
    utimesSync(lockPath(dir), old, old);
    acquireLock(dir, { pid: 300, isAlive: () => false });
    utimesSync(lockPath(dir), old, old);
    a.heartbeat();
    expect(statSync(lockPath(dir)).mtimeMs).toBeLessThan(Date.now() - LOCK_STALE_MS);
  });

  it('startHeartbeat 定时刷新，release 后停止', async () => {
    const dir = tmp();
    const a = acquireLock(dir, { pid: 100 });
    if (!('release' in a)) throw new Error('应拿到锁');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath(dir), old, old);
    a.startHeartbeat(20);
    await new Promise((r) => setTimeout(r, 100));
    expect(Date.now() - statSync(lockPath(dir)).mtimeMs).toBeLessThan(5_000);
    a.release();
    expect(() => statSync(lockPath(dir))).toThrow();
    await new Promise((r) => setTimeout(r, 60)); // 已停止：不会重新创建或报错
    expect(() => statSync(lockPath(dir))).toThrow();
  });

  it('无法解析的锁：mtime 10 秒内视为被持有，超过 10 秒则接管', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'daemon'), { recursive: true });
    writeFileSync(lockPath(dir), '{corrupt');
    expect(acquireLock(dir, { pid: 5 })).toEqual({ held: 0 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath(dir), old, old);
    expect('release' in acquireLock(dir, { pid: 5 })).toBe(true);
  });

  it('release 只删自己的锁', () => {
    const dir = tmp();
    const a = acquireLock(dir, { pid: 1 });
    // 用别人的 pid 覆盖后，a.release 不应删除
    acquireLock(dir, { pid: 2, isAlive: () => false });
    if ('release' in a) a.release();
    expect(JSON.parse(readFileSync(lockPath(dir), 'utf8')).pid).toBe(2);
  });
});
