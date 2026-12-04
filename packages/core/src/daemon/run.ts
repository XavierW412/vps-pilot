/** 前台常驻循环：单实例锁 + 定时巡检 + 优雅退出（由 AbortSignal 触发）。 */
import { dataDir as defaultDataDir } from '../app.js';
import type { HostStore } from '../store/hosts.js';
import { type InspectOptions, type InspectReport, inspectOnce } from './inspect.js';
import { acquireLock } from './lock.js';
import type { Notifier } from './notify.js';
import { MIN_INTERVAL_MINUTES, readDaemonConfigWithWarning } from './state.js';

export interface RunDaemonOptions {
  dataDir?: string;
  hosts: HostStore;
  notifier: Notifier | null;
  signal: AbortSignal;
  /** 覆盖配置里的间隔（分钟，不小于 5） */
  intervalMinutes?: number;
  log?: (line: string) => void;
  /** 测试注入 */
  inspect?: (opts: InspectOptions) => Promise<InspectReport>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  pid?: number;
  isAlive?: (pid: number) => boolean;
}

export const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

/** 返回 false 表示已有另一个实例在运行（没有启动）。 */
export async function runDaemon(opts: RunDaemonOptions): Promise<boolean> {
  const dir = opts.dataDir ?? defaultDataDir();
  const log = opts.log ?? (() => {});
  const lock = acquireLock(dir, { pid: opts.pid, isAlive: opts.isAlive });
  if ('held' in lock) {
    log(`已有常驻进程在运行${lock.held ? `（pid ${lock.held}）` : ''}，本进程退出`);
    return false;
  }
  // 内部信号：外部退出信号或锁被接管都会触发
  const stopCtl = new AbortController();
  const onExternalAbort = () => stopCtl.abort();
  if (opts.signal.aborted) stopCtl.abort();
  else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  const signal = stopCtl.signal;
  let lostLogged = false;
  const lostLock = () => {
    if (!lostLogged) {
      lostLogged = true;
      log('锁已被其他实例接管，本实例退出');
    }
    stopCtl.abort();
  };
  lock.startHeartbeat(undefined, lostLock);
  const inspect = opts.inspect ?? inspectOnce;
  const sleep = opts.sleep ?? abortableSleep;
  let lastConfigWarning: string | undefined;
  try {
    while (!signal.aborted) {
      if (!lock.owns()) {
        lostLock();
        break;
      }
      const { config, warning } = readDaemonConfigWithWarning(dir);
      if (warning && warning !== lastConfigWarning) log(warning);
      lastConfigWarning = warning;
      try {
        const report = await inspect({
          dataDir: dir,
          hosts: opts.hosts,
          notifier: opts.notifier,
          persist: true,
          config,
          signal,
          canPersist: () => lock.owns(),
        });
        if (report.aborted) {
          if (!lock.owns()) lostLock();
          break;
        }
        if (report.networkDown)
          log('本机网络似乎不可用（所有探测和参照点都失败），本轮不记录、不通知');
        else log(`巡检完成：${report.groups.length} 个出口，${report.notifications.length} 条通知`);
      } catch (err) {
        log(`巡检失败：${err instanceof Error ? err.message : String(err)}`);
      }
      const minutes = Math.max(
        MIN_INTERVAL_MINUTES,
        opts.intervalMinutes ?? config.intervalMinutes,
      );
      await sleep(minutes * 60_000, signal);
    }
  } finally {
    opts.signal.removeEventListener('abort', onExternalAbort);
    lock.release();
  }
  return true;
}
