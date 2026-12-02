import { APP_NAME, APP_TELEMETRY_ENDPOINT, APP_VERSION } from '../app.js';
import type { IncidentBundle } from './export.js';
import { UPLOAD_LIMITS as L } from './limits.js';
import type { RunSummary } from './run-summary.js';
import { type TelemetryStore, tryNormalizeEndpoint } from './telemetry.js';

/** 运行摘要上报包（POST /v1/telemetry） */
export interface TelemetryUpload {
  schemaVersion: 1;
  installId: string;
  app: { name: string; version: string };
  runs: RunSummary[];
}

/** 将要上传的全部内容（dry-run 直接打印它）。 */
export interface UploadPlan {
  endpoint?: string;
  since?: string;
  incidentBundles: IncidentBundle[];
  telemetry: TelemetryUpload[];
  incidentCount: number;
  runCount: number;
}

export type UploadStatus =
  | 'disabled' // 上报没有开启
  | 'no-endpoint' // 服务端地址没有配置
  | 'nothing' // 没有新内容
  | 'uploaded'
  | 'rejected' // 服务端拒绝（4xx），不重试
  | 'network-error'; // 网络错误或服务端 5xx，下次再试

export interface UploadResult {
  status: UploadStatus;
  message: string;
  incidents: number;
  runs: number;
}

export interface UploaderDeps {
  store: TelemetryStore;
  /** 收集 since 之后更新的错题（已脱敏） */
  buildBundle(since?: string): IncidentBundle;
  /** 收集 since 之后结束的运行摘要 */
  collectRuns(since?: string): RunSummary[];
  installId: string;
  fetch?: typeof fetch;
  now?: () => Date;
  /** 默认用 APP_TELEMETRY_ENDPOINT */
  defaultEndpoint?: string | undefined;
  timeoutMs?: number;
}

/** 一个请求体的字节上限（服务端上限 256 KB，留余量） */
const MAX_BATCH_BYTES = 200 * 1024;
const MAX_INCIDENTS = 200;
const MAX_RUNS = 100;

function chunk<T>(items: T[], max: number, size: (batch: T[]) => number): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  for (const item of items) {
    const next = [...cur, item];
    if (cur.length > 0 && (next.length > max || size(next) > MAX_BATCH_BYTES)) {
      out.push(cur);
      cur = [item];
    } else {
      cur = next;
    }
  }
  if (cur.length) out.push(cur);
  return out;
}

const head = (v: string, max: number) => (v.length > max ? v.slice(0, max) : v);
/** 症状保留末尾（报错通常在最后） */
const tail = (v: string, max: number) => (v.length > max ? v.slice(v.length - max) : v);

/** 按服务端上限截断一条错题，避免一条超限的记录让整批被拒、后台上报永久卡住。 */
export function clampIncident(i: IncidentBundle['incidents'][number]): typeof i {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(i.env ?? {})) {
    if (typeof v === 'string') env[head(k, L.envKey)] = head(v, L.envValue);
  }
  return {
    ...i,
    id: head(i.id, L.id),
    scheme: { id: head(i.scheme.id, L.schemeId), version: head(i.scheme.version, L.schemeVersion) },
    step: { ...i.step, key: head(i.step.key, L.step) },
    errorCode: head(i.errorCode, L.errorCode),
    category: i.category.length > L.category ? 'unknown' : i.category,
    signature: head(i.signature, L.signature),
    symptom: tail(i.symptom, L.symptom),
    rootCause: head(i.rootCause, L.rootCause),
    fix: {
      commands: i.fix.commands.slice(0, L.fixCommands).map((c) => head(c, L.fixCommand)),
      notes: head(i.fix.notes, L.fixNotes),
    },
    env: env as typeof i.env,
  };
}

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

export class TelemetryUploader {
  constructor(private readonly deps: UploaderDeps) {}

  get endpoint(): string | undefined {
    return (
      this.deps.store.get().endpoint ??
      tryNormalizeEndpoint(this.deps.defaultEndpoint) ??
      tryNormalizeEndpoint(APP_TELEMETRY_ENDPOINT)
    );
  }

  /** 收集上次上报之后的内容，分批；不发送任何数据。 */
  plan(): UploadPlan {
    const since = this.deps.store.get().lastUploadAt;
    const built = this.deps.buildBundle(since);
    const base = { ...built, incidents: built.incidents.map(clampIncident) };
    const runs = this.deps.collectRuns(since);
    const incidentBundles = base.incidents.length
      ? chunk(base.incidents, MAX_INCIDENTS, (b) => bytes({ ...base, incidents: b })).map((b) => ({
          ...base,
          incidents: b,
        }))
      : [];
    const header = {
      schemaVersion: 1 as const,
      installId: this.deps.installId,
      app: { name: APP_NAME, version: APP_VERSION },
    };
    const telemetry = runs.length
      ? chunk(runs, MAX_RUNS, (b) => bytes({ ...header, runs: b })).map((b) => ({
          ...header,
          runs: b,
        }))
      : [];
    return {
      ...(this.endpoint ? { endpoint: this.endpoint } : {}),
      ...(since ? { since } : {}),
      incidentBundles,
      telemetry,
      incidentCount: base.incidents.length,
      runCount: runs.length,
    };
  }

  /**
   * 上传。`ignoreEnabled`：用户手动执行 `telemetry upload` 并确认过时使用，不要求已开启。
   * 网络错误静默放弃（返回 network-error，下次再试）；4xx 不重试并带上服务端给的原因。
   */
  async upload(opts: { ignoreEnabled?: boolean } = {}): Promise<UploadResult> {
    const none = { incidents: 0, runs: 0 };
    if (!opts.ignoreEnabled && !this.deps.store.get().enabled) {
      return { status: 'disabled', message: '错题上报没有开启', ...none };
    }
    const endpoint = this.endpoint;
    if (!endpoint) return { status: 'no-endpoint', message: '上报服务尚未配置', ...none };

    const startedAt = (this.deps.now ?? (() => new Date()))().toISOString();
    const plan = this.plan();
    if (!plan.incidentBundles.length && !plan.telemetry.length) {
      return { status: 'nothing', message: '没有新的内容需要上报', ...none };
    }
    const doFetch = this.deps.fetch ?? fetch;
    const send = async (path: string, body: unknown): Promise<UploadResult | undefined> => {
      let res: Response;
      try {
        res = await doFetch(`${endpoint}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.deps.timeoutMs ?? 10_000),
        });
      } catch {
        return { status: 'network-error', message: '网络错误，下次再试', ...none };
      }
      if (res.ok) return undefined;
      if (res.status >= 500) {
        return { status: 'network-error', message: `服务端暂时不可用（${res.status}）`, ...none };
      }
      if (res.status === 429) {
        return { status: 'network-error', message: '今天的上传次数已满，明天再试', ...none };
      }
      let reason = '';
      try {
        const j = (await res.json()) as {
          error?: { code?: string; message?: string; path?: string };
        };
        reason = [j.error?.code, j.error?.message, j.error?.path && `字段 ${j.error.path}`]
          .filter(Boolean)
          .join('：')
          // 服务端文本只用于显示：去掉控制字符并限长
          .replace(/\p{Cc}/gu, ' ')
          .slice(0, 200);
      } catch {
        // 响应不是 JSON
      }
      return {
        status: 'rejected',
        message: `服务端拒绝了上报（${res.status}）${reason ? `：${reason}` : ''}`,
        ...none,
      };
    };

    // 错题批被服务端拒绝（4xx）不影响运行摘要照常发送；网络错误则整体放弃
    let rejected: UploadResult | undefined;
    for (const b of plan.incidentBundles) {
      const failed = await send('/v1/incidents', b);
      if (failed?.status === 'network-error') return failed;
      rejected ??= failed;
    }
    for (const t of plan.telemetry) {
      const failed = await send('/v1/telemetry', t);
      if (failed) return failed;
    }
    if (rejected) return rejected;
    this.deps.store.set({ lastUploadAt: startedAt });
    return {
      status: 'uploaded',
      message: `已上报：错题 ${plan.incidentCount} 条，运行摘要 ${plan.runCount} 条`,
      incidents: plan.incidentCount,
      runs: plan.runCount,
    };
  }
}
