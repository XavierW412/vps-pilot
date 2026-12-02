import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../app.js';
import { SCHEME_BY_TOPOLOGY } from '../plan/types.js';
import { rescrub } from './export.js';

/**
 * 运行摘要：从 <runId>.events.jsonl 生成，可以随错题一起上报（见 docs/incident-spec.md 第 6 节）。
 * 不含主机 / 计划名 / 地址 / 报错文本，只保留错误码、步骤状态和时长。
 */
export interface RunSummary {
  /** 随机化的运行 id（原 runId 的哈希），不含可识别信息 */
  runId: string;
  at: string;
  scheme: { id: string; version: string };
  topology: string;
  features: Record<string, boolean>;
  roles: number;
  ok: boolean;
  durationSec: number;
  steps: Array<{ key: string; status: string; code?: string; durationSec?: number }>;
  failedStep?: string;
  errorCode?: string;
  os?: { id?: string; version?: string; arch?: string; virt?: string };
}

/** 事件里没有的信息（拓扑、可选功能、系统）由调用方从计划和部署状态补充。 */
export interface RunSummaryContext {
  topology?: string;
  features?: Record<string, boolean>;
  os?: { id?: string; version?: string; arch?: string; virt?: string };
}

interface EventRecord {
  ts: string;
  runId?: string;
  type: string;
  [k: string]: unknown;
}

export function parseEvents(text: string): EventRecord[] {
  const out: EventRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as EventRecord;
      if (e && typeof e.type === 'string' && typeof e.ts === 'string') out.push(e);
    } catch {
      // 进程中断时最后一行可能不完整
    }
  }
  return out;
}

const asStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** 二次检查：文本被改写（有敏感内容）就返回 undefined，丢弃该字段。 */
function clean(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const r = rescrub(v);
  return r.count > 0 || r.text !== v ? undefined : v;
}

const seconds = (from: string, to: string): number | undefined => {
  const d = (Date.parse(to) - Date.parse(from)) / 1000;
  return Number.isFinite(d) && d >= 0 ? Math.round(d) : undefined;
};

/** 把原始 runId 换成不可逆的短 id（同一次运行每次得到同样的结果，服务端据此去重）。 */
export function anonymousRunId(runId: string): string {
  return `r-${createHash('sha256').update(runId).digest('hex').slice(0, 20)}`;
}

/** 事件流 → 摘要。没有 run_start / run_end（预检、被中断的运行）时返回 undefined。 */
export function buildRunSummary(
  events: EventRecord[],
  ctx: RunSummaryContext = {},
): RunSummary | undefined {
  const start = events.find((e) => e.type === 'run_start');
  const end = [...events].reverse().find((e) => e.type === 'run_end');
  if (!start || !end) return undefined;
  const rawRunId = asStr(start.runId) ?? asStr(end.runId);
  const schemeId = clean(asStr(start.scheme));
  const schemeVersion = clean(asStr(start.schemeVersion));
  if (!rawRunId || !schemeId || !schemeVersion) return undefined;

  const startedAt = new Map<string, string>();
  const steps: RunSummary['steps'] = [];
  // 按步骤追踪最终状态：重连 / agent 修复后同一步骤再次结束为非 failed，则清掉之前的失败
  const stillFailed = new Map<string, string | undefined>();
  for (const e of events) {
    const step = asStr(e.step);
    if (!step) continue;
    const role = asStr(e.role);
    const key = role ? `${role}:${step}` : step;
    if (e.type === 'step_start') {
      startedAt.set(key, e.ts);
    } else if (e.type === 'step_end') {
      const safeKey = clean(key);
      if (!safeKey) continue;
      const status = asStr(e.status) ?? 'ok';
      const code = clean(asStr(e.code));
      const began = startedAt.get(key);
      const durationSec = began ? seconds(began, e.ts) : undefined;
      steps.push({
        key: safeKey,
        status,
        ...(code ? { code } : {}),
        ...(durationSec !== undefined ? { durationSec } : {}),
      });
      if (status === 'failed') stillFailed.set(safeKey, code);
      else stillFailed.delete(safeKey);
    }
  }
  // 整次运行成功时不记失败归因；失败时取最终仍处于失败状态的第一个步骤
  const firstFailed = end.ok === true ? undefined : [...stillFailed.entries()][0];
  const failedStep = firstFailed?.[0];
  const errorCode = firstFailed?.[1];

  const hosts = start.hosts;
  const roles =
    hosts && typeof hosts === 'object' && !Array.isArray(hosts)
      ? Math.max(1, Object.keys(hosts).length)
      : 1;
  const topology =
    ctx.topology ??
    (Object.entries(SCHEME_BY_TOPOLOGY).find(([, s]) => s === schemeId)?.[0] as
      | string
      | undefined) ??
    'unknown';
  const os: NonNullable<RunSummary['os']> = {};
  for (const k of ['id', 'version', 'arch', 'virt'] as const) {
    const v = clean(ctx.os?.[k]);
    if (v) os[k] = v;
  }
  return {
    runId: anonymousRunId(rawRunId),
    at: start.ts,
    scheme: { id: schemeId, version: schemeVersion },
    topology,
    features: { ...(ctx.features ?? {}) },
    roles,
    ok: end.ok === true,
    durationSec: seconds(start.ts, end.ts) ?? 0,
    steps,
    ...(failedStep ? { failedStep } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(Object.keys(os).length ? { os } : {}),
  };
}

export interface CollectRunsOptions {
  dir?: string;
  /** ISO 时间：只要这之后结束的运行 */
  since?: string;
  /** 按 run_start 的信息补充拓扑 / 功能 / 系统 */
  lookup?: (start: {
    plan?: string;
    scheme: string;
    hosts?: Record<string, string>;
  }) => RunSummaryContext | undefined;
}

/** 扫描 <数据目录>/deployments/<x>/<y>/logs/*.events.jsonl，返回已结束运行的摘要（按时间升序）。 */
export function collectRunSummaries(opts: CollectRunsOptions = {}): RunSummary[] {
  const root = join(opts.dir ?? dataDir(), 'deployments');
  if (!existsSync(root)) return [];
  const out: Array<{ end: string; summary: RunSummary }> = [];
  const subdirs = (d: string) =>
    readdirSync(d, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(d, e.name));
  for (const a of subdirs(root)) {
    for (const b of subdirs(a)) {
      const logs = join(b, 'logs');
      if (!existsSync(logs)) continue;
      for (const name of readdirSync(logs)) {
        if (!name.endsWith('.events.jsonl') || name.startsWith('preflight-')) continue;
        let events: EventRecord[];
        try {
          events = parseEvents(readFileSync(join(logs, name), 'utf8'));
        } catch {
          continue;
        }
        const end = [...events].reverse().find((e) => e.type === 'run_end');
        if (!end || (opts.since && end.ts < opts.since)) continue;
        const start = events.find((e) => e.type === 'run_start');
        const hosts = start?.hosts as Record<string, string> | undefined;
        const ctx = start
          ? opts.lookup?.({
              plan: asStr(start.plan),
              scheme: asStr(start.scheme) ?? '',
              ...(hosts ? { hosts } : {}),
            })
          : undefined;
        const summary = buildRunSummary(events, ctx);
        if (summary) out.push({ end: end.ts, summary });
      }
    }
  }
  return out.sort((x, y) => x.end.localeCompare(y.end)).map((x) => x.summary);
}
