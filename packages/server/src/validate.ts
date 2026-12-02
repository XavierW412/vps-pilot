import { LIMITS } from './limits.js';
import type { Manifest, Notice } from './types.js';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** 额外字段（例如 E_SENSITIVE 的 path） */
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const bad = (message: string) => new ApiError(400, 'E_BAD_REQUEST', message);

type Obj = Record<string, unknown>;

function obj(v: unknown, path: string): Obj {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad(`${path} 必须是对象`);
  return v as Obj;
}

function str(v: unknown, path: string, max = 4000): string {
  if (typeof v !== 'string') throw bad(`${path} 必须是字符串`);
  if (v.length > max) throw bad(`${path} 太长（上限 ${max}）`);
  return v;
}

function optStr(v: unknown, path: string, max = 200): string | undefined {
  return v === undefined || v === null ? undefined : str(v, path, max);
}

function int(v: unknown, path: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw bad(`${path} 必须是 ${min}–${max} 的整数`);
  }
  return v;
}

function bool(v: unknown, path: string): boolean {
  if (typeof v !== 'boolean') throw bad(`${path} 必须是布尔值`);
  return v;
}

function iso(v: unknown, path: string): string {
  const s = str(v, path, 40);
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw bad(`${path} 不是有效的时间`);
  // 统一存成 ISO（UTC），last_seen / since 的字符串比较才正确
  return new Date(t).toISOString();
}

function arr(v: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(v)) throw bad(`${path} 必须是数组`);
  if (v.length > max) throw bad(`${path} 条数超过上限 ${max}`);
  return v;
}

const INSTALL_ID = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_ID = /^[A-Za-z0-9_-]{4,64}$/;

function installId(v: unknown): string {
  const s = str(v, 'installId', 64);
  if (!INSTALL_ID.test(s)) throw bad('installId 格式不对');
  return s;
}

function appInfo(v: unknown): { name: string; version: string } {
  const o = obj(v, 'app');
  return { name: str(o.name, 'app.name', 64), version: str(o.version, 'app.version', 64) };
}

export const MAX_INCIDENTS = 200;
export const MAX_RUNS = 100;

export interface IncidentRow {
  id: string;
  schemeId: string;
  schemeVersion: string;
  step: string;
  errorCode: string;
  category: string;
  signature: string;
  symptom: string;
  resolved: boolean;
  rootCause: string;
  fixNotes: string;
  fixCommands: string[];
  env: Record<string, string>;
  occurrences: number;
  updatedAt: string;
}

export interface IncidentUpload {
  installId: string;
  app: { name: string; version: string };
  incidents: IncidentRow[];
}

export function parseIncidentBundle(body: unknown): IncidentUpload {
  const o = obj(body, '请求体');
  if (o.schemaVersion !== 1) throw bad('不支持的 schemaVersion');
  if (o.kind !== 'vps-pilot-incidents') throw bad('kind 必须是 vps-pilot-incidents');
  const list = arr(o.incidents, 'incidents', MAX_INCIDENTS);
  const incidents = list.map((raw, i): IncidentRow => {
    const p = `incidents[${i}]`;
    const x = obj(raw, p);
    const scheme = obj(x.scheme, `${p}.scheme`);
    const step = obj(x.step, `${p}.step`);
    const fix = obj(x.fix, `${p}.fix`);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj(x.env ?? {}, `${p}.env`))) {
      if (v === undefined || v === null) continue;
      env[k.slice(0, LIMITS.envKey)] = str(v, `${p}.env.${k}`, LIMITS.envValue);
    }
    const id = str(x.id, `${p}.id`, LIMITS.id);
    if (!SAFE_ID.test(id)) throw bad(`${p}.id 格式不对`);
    return {
      id,
      schemeId: str(scheme.id, `${p}.scheme.id`, LIMITS.schemeId),
      schemeVersion: str(scheme.version, `${p}.scheme.version`, LIMITS.schemeVersion),
      step: str(step.key, `${p}.step.key`, LIMITS.step),
      errorCode: str(x.errorCode, `${p}.errorCode`, LIMITS.errorCode),
      category: str(x.category ?? 'unknown', `${p}.category`, LIMITS.category),
      signature: str(x.signature, `${p}.signature`, LIMITS.signature),
      symptom: str(x.symptom, `${p}.symptom`, LIMITS.symptom),
      resolved: bool(x.resolved, `${p}.resolved`),
      rootCause: str(x.rootCause ?? '', `${p}.rootCause`, LIMITS.rootCause),
      fixNotes: str(fix.notes ?? '', `${p}.fix.notes`, LIMITS.fixNotes),
      fixCommands: arr(fix.commands ?? [], `${p}.fix.commands`, LIMITS.fixCommands).map((c, j) =>
        str(c, `${p}.fix.commands[${j}]`, LIMITS.fixCommand),
      ),
      env,
      occurrences: int(x.occurrences, `${p}.occurrences`, 1, 1_000_000),
      updatedAt: iso(x.updatedAt, `${p}.updatedAt`),
    };
  });
  return { installId: installId(o.installId), app: appInfo(o.app), incidents };
}

const STEP_STATUS = new Set(['ok', 'satisfied', 'not_applicable', 'failed', 'skipped']);

export interface RunRow {
  runId: string;
  at: string;
  schemeId: string;
  schemeVersion: string;
  topology: string;
  features: Record<string, boolean>;
  roles: number;
  ok: boolean;
  durationSec: number;
  steps: Array<{ key: string; status: string; code?: string; durationSec?: number }>;
  failedStep?: string;
  errorCode?: string;
  os: { id?: string; version?: string; arch?: string; virt?: string };
}

export interface TelemetryUpload {
  installId: string;
  app: { name: string; version: string };
  runs: RunRow[];
}

export function parseTelemetry(body: unknown): TelemetryUpload {
  const o = obj(body, '请求体');
  if (o.schemaVersion !== 1) throw bad('不支持的 schemaVersion');
  const list = arr(o.runs, 'runs', MAX_RUNS);
  const runs = list.map((raw, i): RunRow => {
    const p = `runs[${i}]`;
    const x = obj(raw, p);
    const scheme = obj(x.scheme, `${p}.scheme`);
    const runId = str(x.runId, `${p}.runId`, 64);
    if (!SAFE_ID.test(runId)) throw bad(`${p}.runId 格式不对`);
    const features: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(obj(x.features ?? {}, `${p}.features`))) {
      if (Object.keys(features).length >= 20) throw bad(`${p}.features 太多`);
      features[k.slice(0, 32)] = bool(v, `${p}.features.${k}`);
    }
    const os = obj(x.os ?? {}, `${p}.os`);
    return {
      runId,
      at: iso(x.at, `${p}.at`),
      schemeId: str(scheme.id, `${p}.scheme.id`, 100),
      schemeVersion: str(scheme.version, `${p}.scheme.version`, 50),
      topology: str(x.topology, `${p}.topology`, 30),
      features,
      roles: int(x.roles, `${p}.roles`, 1, 20),
      ok: bool(x.ok, `${p}.ok`),
      durationSec: int(x.durationSec, `${p}.durationSec`, 0, 10_000_000),
      steps: arr(x.steps ?? [], `${p}.steps`, 200).map((s, j) => {
        const sp = `${p}.steps[${j}]`;
        const so = obj(s, sp);
        const status = str(so.status, `${sp}.status`, 30);
        if (!STEP_STATUS.has(status)) throw bad(`${sp}.status 不认识`);
        const code = optStr(so.code, `${sp}.code`, 100);
        const d = so.durationSec;
        return {
          key: str(so.key, `${sp}.key`, 200),
          status,
          ...(code !== undefined ? { code } : {}),
          ...(d !== undefined ? { durationSec: int(d, `${sp}.durationSec`, 0, 10_000_000) } : {}),
        };
      }),
      failedStep: optStr(x.failedStep, `${p}.failedStep`, 200),
      errorCode: optStr(x.errorCode, `${p}.errorCode`, 100),
      os: {
        id: optStr(os.id, `${p}.os.id`, 50),
        version: optStr(os.version, `${p}.os.version`, 50),
        arch: optStr(os.arch, `${p}.os.arch`, 50),
        virt: optStr(os.virt, `${p}.os.virt`, 50),
      },
    };
  });
  return { installId: installId(o.installId), app: appInfo(o.app), runs };
}

const LEVELS = new Set(['info', 'warn', 'critical']);

export function parseManifest(body: unknown): Manifest {
  const o = obj(body, '请求体');
  const playbooks: Record<string, string> = {};
  const pb = obj(o.playbooks ?? {}, 'playbooks');
  if (Object.keys(pb).length > 200) throw bad('playbooks 太多');
  for (const [k, v] of Object.entries(pb)) playbooks[str(k, 'playbooks 键', 100)] = str(v, k, 50);
  const notices = arr(o.notices ?? [], 'notices', 20).map((raw, i): Notice => {
    const p = `notices[${i}]`;
    const n = obj(raw, p);
    const level = str(n.level, `${p}.level`, 20);
    if (!LEVELS.has(level)) throw bad(`${p}.level 必须是 info / warn / critical`);
    const until = optStr(n.until, `${p}.until`, 40);
    if (until !== undefined && Number.isNaN(Date.parse(until)))
      throw bad(`${p}.until 不是有效的时间`);
    return {
      id: str(n.id, `${p}.id`, 64),
      level: level as Notice['level'],
      text: str(n.text, `${p}.text`, 500),
      ...(until !== undefined ? { until } : {}),
    };
  });
  return {
    latestCli: str(o.latestCli, 'latestCli', 50),
    minCli: str(o.minCli, 'minCli', 50),
    playbooks,
    notices,
  };
}
