import type { Recovery, RunMode, UiEvent } from '../types.js';

/** 无 role 的事件（单角色或全局）所在栏的键。 */
export const GLOBAL_LANE = '';

export type StepStatus =
  | 'running'
  | 'ok'
  | 'satisfied'
  | 'not_applicable'
  | 'skipped'
  | 'failed'
  | string;

export interface StepState {
  key: string;
  title: string;
  index: number;
  total: number;
  status: StepStatus;
  log: string[];
  code?: string;
  message?: string;
  warnings: string[];
  /** 该步骤被重试（再次 step_start）的次数 */
  attempts: number;
}

export interface AgentRecord {
  kind: string;
  detail: string;
}

export interface Notice {
  level: 'info' | 'warn';
  message: string;
}

export interface Lane {
  role: string;
  steps: StepState[];
  agent: AgentRecord[];
  notices: Notice[];
}

export type PendingRequest =
  | { kind: 'confirm'; requestId: string; message: string }
  | { kind: 'ask'; requestId: string; question: string; secret?: boolean };

export interface RunResult {
  mode?: RunMode;
  ok: boolean;
  message?: string;
  failedRole?: string;
  failedStep?: string;
  userAction?: string;
  recoveries: Recovery[];
  outputsReady: boolean;
}

export interface RunState {
  plan?: string;
  mode?: RunMode;
  roles: string[];
  lanes: Record<string, Lane>;
  /** 步骤之外的全局提示（无 role 的 info / warn） */
  notices: Notice[];
  pending: PendingRequest[];
  incidents: { id: string; role?: string; resolved: boolean; category?: string }[];
  result?: RunResult;
  /** 已处理的事件数 */
  eventCount: number;
  /** 已处理的最大事件序号；seq 不大于它的事件视为重复并丢弃 */
  lastSeq: number;
}

export function initialRunState(): RunState {
  return {
    roles: [],
    lanes: {},
    notices: [],
    pending: [],
    incidents: [],
    eventCount: 0,
    lastSeq: 0,
  };
}

function laneOf(state: RunState, role: string | undefined): Lane {
  const key = role ?? GLOBAL_LANE;
  let lane = state.lanes[key];
  if (!lane) {
    lane = { role: key, steps: [], agent: [], notices: [] };
    state.lanes[key] = lane;
    if (!state.roles.includes(key)) state.roles.push(key);
  }
  return lane;
}

function findStep(lane: Lane, key: string): StepState | undefined {
  return lane.steps.find((s) => s.key === key);
}

function cloneState(s: RunState): RunState {
  const lanes: Record<string, Lane> = {};
  for (const [k, l] of Object.entries(s.lanes)) {
    lanes[k] = {
      role: l.role,
      agent: [...l.agent],
      notices: [...l.notices],
      steps: l.steps.map((st) => ({ ...st, log: [...st.log], warnings: [...st.warnings] })),
    };
  }
  return {
    ...s,
    roles: [...s.roles],
    lanes,
    notices: [...s.notices],
    pending: [...s.pending],
    incidents: [...s.incidents],
  };
}

/** 应用一个事件，返回新状态（不修改入参）。 */
export function applyEvent(prev: RunState, ev: UiEvent): RunState {
  // 重连后服务端可能整体重放，也可能按 Last-Event-ID 增量补发：按 seq 丢弃重复
  if (ev.seq <= prev.lastSeq) return prev;
  const s = cloneState(prev);
  s.eventCount += 1;
  s.lastSeq = ev.seq;
  switch (ev.t) {
    case 'begin': {
      s.plan = ev.plan;
      s.mode = ev.mode;
      s.roles = [];
      s.lanes = {};
      for (const r of ev.roles) laneOf(s, r);
      if (ev.roles.length === 0) laneOf(s, undefined);
      break;
    }
    case 'step_start': {
      const lane = laneOf(s, ev.role);
      const existing = findStep(lane, ev.step);
      if (existing) {
        existing.status = 'running';
        existing.title = ev.title;
        existing.attempts += 1;
        existing.code = undefined;
        existing.message = undefined;
        existing.log.push('—— 重新执行 ——');
      } else {
        lane.steps.push({
          key: ev.step,
          title: ev.title,
          index: ev.index,
          total: ev.total,
          status: 'running',
          log: [],
          warnings: [],
          attempts: 1,
        });
      }
      break;
    }
    case 'step_log': {
      const lane = laneOf(s, ev.role);
      let step = findStep(lane, ev.step);
      if (!step) {
        // 日志先于 step_start 到达（不应发生）：先建一个占位步骤
        step = {
          key: ev.step,
          title: ev.step,
          index: lane.steps.length + 1,
          total: 0,
          status: 'running',
          log: [],
          warnings: [],
          attempts: 1,
        };
        lane.steps.push(step);
      }
      step.log.push(ev.line);
      break;
    }
    case 'step_end': {
      const lane = laneOf(s, ev.role);
      let step = findStep(lane, ev.step);
      if (!step) {
        step = {
          key: ev.step,
          title: ev.step,
          index: lane.steps.length + 1,
          total: 0,
          status: ev.status,
          log: [],
          warnings: [],
          attempts: 1,
        };
        lane.steps.push(step);
      }
      step.status = ev.status;
      step.code = ev.code;
      step.message = ev.message;
      step.warnings = ev.warnings ?? [];
      break;
    }
    case 'info':
    case 'warn': {
      const n: Notice = { level: ev.t, message: ev.message };
      if (ev.role === undefined) s.notices.push(n);
      else laneOf(s, ev.role).notices.push(n);
      break;
    }
    case 'agent': {
      laneOf(s, ev.role).agent.push({ kind: ev.kind, detail: ev.detail });
      break;
    }
    case 'confirm': {
      if (!s.pending.some((p) => p.requestId === ev.requestId)) {
        s.pending.push({ kind: 'confirm', requestId: ev.requestId, message: ev.message });
      }
      break;
    }
    case 'ask': {
      if (!s.pending.some((p) => p.requestId === ev.requestId)) {
        s.pending.push({
          kind: 'ask',
          requestId: ev.requestId,
          question: ev.question,
          ...(ev.secret ? { secret: true } : {}),
        });
      }
      break;
    }
    case 'answered': {
      s.pending = s.pending.filter((p) => p.requestId !== ev.requestId);
      break;
    }
    case 'incident': {
      s.incidents.push({
        id: ev.id,
        role: ev.role,
        resolved: ev.resolved,
        category: ev.category,
      });
      break;
    }
    case 'run_end': {
      s.result = {
        mode: ev.mode ?? s.mode,
        ok: ev.ok,
        message: ev.message,
        failedRole: ev.failedRole,
        failedStep: ev.failedStep,
        userAction: ev.userAction,
        recoveries: ev.recoveries ?? [],
        outputsReady: ev.outputsReady,
      };
      // 运行已结束，不会再有人等待回答
      s.pending = [];
      break;
    }
  }
  return s;
}

/** 从头重放事件序列得到状态。 */
export function reduceEvents(events: readonly UiEvent[]): RunState {
  return events.reduce(applyEvent, initialRunState());
}

/** 本地已回答某个请求后，把它从待回答列表移除。 */
export function answerPending(state: RunState, requestId: string): RunState {
  if (!state.pending.some((p) => p.requestId === requestId)) return state;
  return { ...state, pending: state.pending.filter((p) => p.requestId !== requestId) };
}

/**
 * 运行状态仓库：事件带递增 seq，重连后重复的事件被 applyEvent 丢弃，无需清空状态。
 * 已在本页回答过的 requestId 会被记住，即使事件之后才到也不再弹窗。
 */
export class RunStore {
  state: RunState = initialRunState();
  private answered = new Set<string>();
  private listeners = new Set<(s: RunState) => void>();

  subscribe(fn: (s: RunState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.state);
  }

  reset(): void {
    this.state = initialRunState();
    this.emit();
  }

  push(ev: UiEvent): void {
    let next = applyEvent(this.state, ev);
    if ((ev.t === 'confirm' || ev.t === 'ask') && this.answered.has(ev.requestId)) {
      next = answerPending(next, ev.requestId);
    }
    this.state = next;
    this.emit();
  }

  markAnswered(requestId: string): void {
    this.answered.add(requestId);
    this.state = answerPending(this.state, requestId);
    this.emit();
  }
}

/** 步骤状态的中文名（与 CLI 的 STATUS_TEXT 一致）。 */
export function statusLabel(status: StepStatus): string {
  switch (status) {
    case 'running':
      return '进行中';
    case 'ok':
      return '完成';
    case 'satisfied':
      return '已满足，跳过';
    case 'not_applicable':
      return '不适用，跳过';
    case 'skipped':
      return '未启用';
    case 'failed':
      return '失败';
    default:
      return status;
  }
}

/** 运行结束卡片的标题：还原显示“还原完成 / 还原失败”，其余“部署成功 / 部署失败”。 */
export function resultTitle(mode: RunMode | undefined, ok: boolean): string {
  if (mode === 'reset') return ok ? '还原完成' : '还原失败';
  return ok ? '部署成功' : '部署失败';
}

/**
 * 回答 confirm / ask：成功或服务端说请求已不存在（E_REQUEST_GONE）才从待回答列表移除；
 * 其他错误保留弹窗，返回错误文案供界面显示并重试。
 */
export async function answerRequest(
  store: RunStore,
  send: () => Promise<unknown>,
  requestId: string,
  toError: (e: unknown) => { code: string; message: string },
): Promise<string | undefined> {
  try {
    await send();
  } catch (e) {
    const err = toError(e);
    if (err.code !== 'E_REQUEST_GONE') return err.message;
  }
  store.markAnswered(requestId);
  return undefined;
}
