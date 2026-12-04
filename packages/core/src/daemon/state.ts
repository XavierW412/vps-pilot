/**
 * 常驻服务的本地数据（都在 <dataDir>/daemon/ 下，0600）：
 * - state.json：每个目标最近 10 次结果、每组上次通知的状态、到期提醒档位
 * - notifications.jsonl：每条通知一行（最多保留 500 行），给界面展示
 * - config.json：{ intervalMinutes, notify, failThreshold }
 */
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { dataDir as defaultDataDir } from '../app.js';
import { readJson, writeJson } from '../store/json-file.js';
import {
  DEFAULT_FAIL_THRESHOLD,
  type GroupStatus,
  type TargetKind,
  type TargetResult,
} from './judge.js';
import { parseHostPort } from './probe.js';

export const HISTORY_LIMIT = 10;
export const NOTIFICATION_LIMIT = 500;
export const MIN_INTERVAL_MINUTES = 5;
export const MAX_FAIL_THRESHOLD = 10;
export const DEFAULT_INTERVAL_MINUTES = 30;

export const daemonDir = (dataDir: string) => join(dataDir, 'daemon');

export interface TargetState {
  group: string;
  groupName: string;
  kind: TargetKind;
  label: string;
  host: string;
  port: number;
  history: TargetResult[];
}

export interface GroupState {
  name: string;
  status: GroupStatus;
  reason: string;
  /** 上次发过通知时的状态（初始视为 ok；状态与它不同才通知） */
  notifiedStatus: GroupStatus;
}

export interface ExpiryState {
  expiresAt: string;
  /** 已提醒过的档位（天）：7 / 3 / 1 / 0 */
  notified: number[];
}

export interface DaemonState {
  version: 1;
  lastCheckAt?: string;
  targets: Record<string, TargetState>;
  groups: Record<string, GroupState>;
  expiry: Record<string, ExpiryState>;
}

export const emptyState = (): DaemonState => ({
  version: 1,
  targets: {},
  groups: {},
  expiry: {},
});

const statePath = (dataDir: string) => join(daemonDir(dataDir), 'state.json');

export function readState(dataDir: string): DaemonState {
  try {
    const raw = readJson<DaemonState | null>(statePath(dataDir), null);
    if (raw && raw.version === 1 && raw.targets && raw.groups && raw.expiry) return raw;
  } catch {
    // 损坏的状态文件：当作没有，下次巡检会重写
  }
  return emptyState();
}

export function writeState(dataDir: string, state: DaemonState): void {
  writeJson(statePath(dataDir), state);
}

/** 追加一次结果，只保留最近 HISTORY_LIMIT 次。 */
export function pushResult(history: readonly TargetResult[], r: TargetResult): TargetResult[] {
  return [...history, r].slice(-HISTORY_LIMIT);
}

// ---- 通知记录 ----

export interface NotificationRecord {
  at: string;
  /** 'status'：入口状态变化；'recovered'：恢复；'expiry'：到期提醒 */
  type: 'status' | 'recovered' | 'expiry';
  title: string;
  body: string;
  /** 桌面通知是否发出（没有通知程序或失败时为 false，只留记录） */
  delivered?: boolean;
}

const notificationsPath = (dataDir: string) => join(daemonDir(dataDir), 'notifications.jsonl');

export function appendNotification(dataDir: string, rec: NotificationRecord): void {
  const path = notificationsPath(dataDir);
  mkdirSync(daemonDir(dataDir), { recursive: true });
  appendFileSync(path, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  if (lines.length > NOTIFICATION_LIMIT) {
    writeFileSync(path, `${lines.slice(-NOTIFICATION_LIMIT).join('\n')}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
}

/** 最近 limit 条通知，新的在前。 */
export function readNotifications(limit = 50, dataDir?: string): NotificationRecord[] {
  const dir = dataDir ?? defaultDataDir();
  const path = notificationsPath(dir);
  if (!existsSync(path)) return [];
  const out: NotificationRecord[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as NotificationRecord);
    } catch {
      // 跳过坏行
    }
  }
  return out.slice(-Math.max(0, limit)).reverse();
}

// ---- 配置 ----

export interface DaemonConfig {
  intervalMinutes: number;
  notify: boolean;
  failThreshold: number;
  /** 本机断网判定用的参照点（`主机:端口` 或 `[IPv6]:端口`，做一次 TLS 握手）；不设置则用内置默认值 */
  referenceHosts?: string[];
}

export const DEFAULT_CONFIG: DaemonConfig = {
  intervalMinutes: DEFAULT_INTERVAL_MINUTES,
  notify: true,
  failThreshold: DEFAULT_FAIL_THRESHOLD,
};

const configPath = (dataDir: string) => join(daemonDir(dataDir), 'config.json');

export function normalizeConfig(raw: Partial<DaemonConfig> | null | undefined): DaemonConfig {
  const interval = typeof raw?.intervalMinutes === 'number' ? raw.intervalMinutes : Number.NaN;
  const threshold = typeof raw?.failThreshold === 'number' ? raw.failThreshold : Number.NaN;
  const refs = Array.isArray(raw?.referenceHosts)
    ? raw.referenceHosts.filter((h) => typeof h === 'string' && parseHostPort(h) !== undefined)
    : [];
  return {
    intervalMinutes:
      Number.isFinite(interval) && interval >= MIN_INTERVAL_MINUTES
        ? Math.floor(interval)
        : DEFAULT_CONFIG.intervalMinutes,
    notify: typeof raw?.notify === 'boolean' ? raw.notify : DEFAULT_CONFIG.notify,
    failThreshold: Number.isFinite(threshold)
      ? Math.min(MAX_FAIL_THRESHOLD, Math.max(1, Math.floor(threshold)))
      : DEFAULT_CONFIG.failThreshold,
    ...(refs.length ? { referenceHosts: refs } : {}),
  };
}

export interface ReadConfigResult {
  config: DaemonConfig;
  warning?: string;
}

export function readDaemonConfigWithWarning(dataDir: string): ReadConfigResult {
  const path = configPath(dataDir);
  if (!existsSync(path)) return { config: { ...DEFAULT_CONFIG } };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        config: { ...DEFAULT_CONFIG },
        warning: `常驻巡检配置文件格式不正确（${path}），已回退默认配置`,
      };
    }
    return { config: normalizeConfig(parsed as Partial<DaemonConfig>) };
  } catch {
    return {
      config: { ...DEFAULT_CONFIG },
      warning: `常驻巡检配置文件已损坏，无法读取（${path}），已回退默认配置`,
    };
  }
}

export function readDaemonConfig(dataDir: string): DaemonConfig {
  return readDaemonConfigWithWarning(dataDir).config;
}

export function writeDaemonConfig(dataDir: string, config: DaemonConfig): void {
  writeJson(configPath(dataDir), config);
}
