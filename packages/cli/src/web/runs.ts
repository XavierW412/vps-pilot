import { randomBytes, randomUUID } from 'node:crypto';

export type RunMode = 'deploy' | 'resume' | 'reset';

/** 推给前端的事件（契约见 docs/specs/ui-api.md 第 6 节）。 */
export type UiEventBody =
  | { t: 'begin'; roles: string[]; plan: string; mode?: RunMode }
  | {
      t: 'step_start';
      role?: string;
      step: string;
      title: string;
      index: number;
      total: number;
    }
  | { t: 'step_log'; role?: string; step: string; line: string }
  | {
      t: 'step_end';
      role?: string;
      step: string;
      status: string;
      code?: string;
      message?: string;
      warnings?: string[];
    }
  | { t: 'info' | 'warn'; message: string; role?: string }
  | { t: 'agent'; role?: string; kind: string; detail: string }
  | { t: 'confirm'; requestId: string; message: string }
  | { t: 'ask'; requestId: string; question: string; secret?: boolean }
  | { t: 'answered'; requestId: string }
  | { t: 'incident'; role?: string; id: string; resolved: boolean; category?: string }
  | {
      t: 'run_end';
      mode?: RunMode;
      ok: boolean;
      message?: string;
      failedRole?: string;
      failedStep?: string;
      userAction?: string;
      recoveries?: {
        role: string;
        step: string;
        verdict: string;
        summary: string;
        inherited?: boolean;
      }[];
      outputsReady: boolean;
    };

export type UiEvent = UiEventBody & { seq: number };

type Pending = { kind: 'confirm' | 'ask'; resolve: (value: boolean | string) => void };

/** 生成运行 id：与编排器自己生成的格式相同，也是日志文件名（`<runId>.events.jsonl`）的一部分。 */
export function newRunId(now: Date = new Date()): string {
  return `${now.toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;
}

/** 一次运行：事件缓冲（运行期间不裁剪）、订阅者、待回答的请求、中止。 */
export class RunSession {
  readonly events: UiEvent[] = [];
  readonly controller = new AbortController();
  /** 运行结束（调用 end）时 resolve。 */
  readonly done: Promise<void>;
  private resolveDone!: () => void;
  private readonly subscribers = new Set<(e: UiEvent) => void>();
  private readonly pending = new Map<string, Pending>();
  private _ended = false;
  /** 结束时间（毫秒时间戳），未结束为 undefined */
  endedAt?: number;

  constructor(
    readonly runId: string,
    readonly plan: string,
    private readonly now: () => number = Date.now,
  ) {
    this.done = new Promise<void>((r) => {
      this.resolveDone = r;
    });
  }

  get ended(): boolean {
    return this._ended;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  push(body: UiEventBody): UiEvent {
    const e = { ...body, seq: this.events.length + 1 } as UiEvent;
    this.events.push(e);
    for (const s of [...this.subscribers]) s(e);
    return e;
  }

  /** 订阅新事件；返回取消函数。调用方先读 events 再订阅，用 seq 去重。 */
  subscribe(fn: (e: UiEvent) => void): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  /** 弹窗确认；中止时按“拒绝”返回。 */
  confirm(message: string): Promise<boolean> {
    return this.request<boolean>('confirm', { t: 'confirm', message }, false);
  }

  /** 要求用户输入一段文本；中止时返回空串。secret 表示前端应使用密码框（回答不会进入事件缓冲）。 */
  ask(question: string, secret = false): Promise<string> {
    return this.request<string>('ask', { t: 'ask', question, ...(secret ? { secret } : {}) }, '');
  }

  private request<T extends boolean | string>(
    kind: 'confirm' | 'ask',
    body: { t: 'confirm'; message: string } | { t: 'ask'; question: string; secret?: boolean },
    refusal: T,
  ): Promise<T> {
    if (this.controller.signal.aborted) return Promise.resolve(refusal);
    const requestId = randomUUID();
    return new Promise<T>((resolve) => {
      this.pending.set(requestId, { kind, resolve: resolve as Pending['resolve'] });
      this.push({ ...body, requestId } as UiEventBody);
    });
  }

  /** 回答一个请求；请求不存在或已回答返回 false（HTTP 409 E_REQUEST_GONE）。 */
  reply(requestId: string, value: unknown): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    p.resolve(p.kind === 'confirm' ? value === true : typeof value === 'string' ? value : '');
    this.push({ t: 'answered', requestId });
    return true;
  }

  /** 中止：通知编排器停下，所有待回答的请求作废（confirm 拒绝、ask 空串）。 */
  abort(): void {
    this.controller.abort();
    for (const [requestId, p] of [...this.pending]) {
      this.pending.delete(requestId);
      p.resolve(p.kind === 'confirm' ? false : '');
      this.push({ t: 'answered', requestId });
    }
  }

  /** 结束：推入 run_end（只会推一次）。 */
  end(body: Extract<UiEventBody, { t: 'run_end' }>): void {
    if (this._ended) return;
    this.push(body);
    this._ended = true;
    this.endedAt = this.now();
    this.resolveDone();
  }
}

/** 同一时间只有一个运行；运行结束后缓冲保留到下一次运行开始或 30 分钟（之后 SSE 返回 404，前端改读历史日志）。 */
export class RunManager {
  private readonly sessions = new Map<string, RunSession>();
  private active: RunSession | undefined;

  constructor(
    private readonly retainMs = 30 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  activeRun(): RunSession | undefined {
    if (this.active?.ended) this.active = undefined;
    return this.active;
  }

  get(runId: string): RunSession | undefined {
    const s = this.sessions.get(runId);
    if (s?.ended && s.endedAt !== undefined && this.now() - s.endedAt > this.retainMs) {
      this.sessions.delete(runId);
      return undefined;
    }
    return s;
  }

  /** 开始一个运行；已有运行返回 undefined。上一次已结束运行的缓冲在这里丢弃。 */
  create(plan: string, runId: string = newRunId()): RunSession | undefined {
    if (this.activeRun()) return undefined;
    for (const [id, s] of this.sessions) if (s.ended) this.sessions.delete(id);
    const session = new RunSession(runId, plan, this.now);
    this.sessions.set(runId, session);
    this.active = session;
    return session;
  }

  /** 退出时中止正在进行的运行，并返回该运行收尾完成的 Promise。 */
  abortActive(): Promise<void> {
    const active = this.activeRun();
    if (!active) return Promise.resolve();
    active.abort();
    return active.done;
  }
}
