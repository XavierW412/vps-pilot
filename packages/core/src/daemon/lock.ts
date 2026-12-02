/**
 * 单实例锁：<dataDir>/daemon/lock 记录 pid 和启动时间。
 * 心跳：持有者每 60 秒更新锁文件的 mtime；超过 3 分钟没更新视为陈旧。
 * 陈旧锁可接管：持有进程已不存在，或心跳已过期（即使该 pid 现在存活，它也可能是被别的进程复用的）。
 * 不依赖开机时间 / uptime（Windows 快速启动、时钟偏差都会让它不可靠）。
 */
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { daemonDir } from './state.js';

export const lockPath = (dataDir: string) => join(daemonDir(dataDir), 'lock');

/** 无法解析的锁文件，mtime 在这个时间内视为“有人刚写、还没写完”，当作被持有 */
export const FRESH_LOCK_MS = 10_000;

/** 心跳间隔 */
export const HEARTBEAT_INTERVAL_MS = 60_000;

/** 锁文件 mtime 超过这个时间没更新，视为持有者已失联，可接管 */
export const LOCK_STALE_MS = 180_000;

/** 进程是否存活（EPERM 表示存在但无权限发信号，也算存活）。 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface LockContent {
  pid?: number;
  startedAt?: string;
}

function readLock(dataDir: string): LockContent | undefined {
  try {
    const raw = JSON.parse(readFileSync(lockPath(dataDir), 'utf8')) as LockContent;
    return typeof raw === 'object' && raw ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function readLockPid(dataDir: string): number | undefined {
  const pid = readLock(dataDir)?.pid;
  return typeof pid === 'number' ? pid : undefined;
}

/** 锁文件的心跳是否新鲜（读不到文件为 false）。pid 被回收时用它避免误伤无关进程。 */
export function lockHeartbeatFresh(dataDir: string, now = Date.now()): boolean {
  try {
    return now - statSync(lockPath(dataDir)).mtimeMs < LOCK_STALE_MS;
  } catch {
    return false;
  }
}

export interface LockHandle {
  release(): void;
  /** 更新锁文件 mtime（仅当锁仍是自己的） */
  heartbeat(): void;
  /** 锁文件里现在是否还是自己 */
  owns(): boolean;
  /**
   * 启动定时心跳（timer 已 unref，不阻止进程退出）；release 时自动停止。
   * 发现锁已被别的 pid 接管（或被删）时停止心跳并调用 onLost（只一次）。
   */
  startHeartbeat(intervalMs?: number, onLost?: () => void): void;
}

export interface LockOptions {
  pid?: number;
  isAlive?: (pid: number) => boolean;
  /** 当前时间（毫秒时间戳），测试注入 */
  now?: number;
}

/** 拿到锁返回句柄；已有存活实例时返回 { held: pid }（无法确定持有者时 pid 为 0）。 */
export function acquireLock(
  dataDir: string,
  opts: LockOptions = {},
): LockHandle | { held: number } {
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? pidAlive;
  const now = opts.now ?? Date.now();
  const path = lockPath(dataDir);
  mkdirSync(daemonDir(dataDir), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(path, JSON.stringify({ pid, startedAt: new Date(now).toISOString() }), {
        flag: 'wx',
        mode: 0o600,
      });
      // 写完重读：确认锁里是自己（并发接管时只有一个赢家）
      const actual = readLockPid(dataDir);
      if (actual !== pid) return { held: actual ?? 0 };
      let timer: NodeJS.Timeout | undefined;
      const stop = () => {
        if (timer) clearInterval(timer);
        timer = undefined;
      };
      const owns = () => readLockPid(dataDir) === pid;
      let onLost: (() => void) | undefined;
      const heartbeat = () => {
        if (!owns()) {
          stop();
          const cb = onLost;
          onLost = undefined;
          cb?.();
          return;
        }
        try {
          const t = new Date();
          utimesSync(path, t, t);
        } catch {
          // 锁文件暂时不可写：下次心跳再试
        }
      };
      return {
        heartbeat,
        owns,
        startHeartbeat(intervalMs = HEARTBEAT_INTERVAL_MS, lost) {
          stop();
          onLost = lost;
          timer = setInterval(heartbeat, intervalMs);
          timer.unref();
        },
        release() {
          stop();
          if (readLockPid(dataDir) === pid) rmSync(path, { force: true });
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const lock = readLock(dataDir);
      const holder = lock?.pid;
      if (typeof holder !== 'number') {
        // 无法解析：可能是别人刚创建还没写完；mtime 很新就当作有人持有
        try {
          if (now - statSync(path).mtimeMs < FRESH_LOCK_MS) return { held: 0 };
        } catch {
          continue; // 文件刚被删：重试
        }
        rmSync(path, { force: true });
        continue;
      }
      let heartbeatFresh = false;
      try {
        heartbeatFresh = now - statSync(path).mtimeMs < LOCK_STALE_MS;
      } catch {
        continue; // 文件刚被删：重试
      }
      if (holder !== pid && heartbeatFresh && isAlive(holder)) return { held: holder };
      rmSync(path, { force: true }); // 陈旧锁（持有者已死或心跳过期）：接管
    }
  }
  throw new Error('无法获取单实例锁');
}
