import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  buildOverview,
  buildTree,
  type Draft,
  type Overview,
  type Plan,
  runWizard,
  selectableSchemes,
  type WizardContext,
  type WizardIO,
  type WizardNode,
  type WizardOption,
} from '@vps-pilot/core';
import type { Env } from '../env.js';
import { hostsById, loadPlanScheme, saveWizardPlan, wizardContextFor } from '../plan-flow.js';
import { HttpError } from './types.js';

export type NodeView =
  | {
      id: string;
      kind: 'select';
      question: string;
      options: { value: string; label: string; hint?: string; disabled?: string }[];
      initial?: string;
      canBack: boolean;
    }
  | {
      id: string;
      kind: 'text';
      question: string;
      initial?: string;
      secret?: boolean;
      canBack: boolean;
    }
  | { id: string; kind: 'confirm'; question: string; initial?: boolean; canBack: boolean }
  | {
      id: string;
      kind: 'hostPick';
      question: string;
      hosts: { id: string; address: string; hint?: string }[];
      canBack: boolean;
    };

export type WizardStep =
  | { wid: string; done: false; node: NodeView; notice?: string; progress: { asked: number } }
  | { wid: string; done: true; planName: string; overview: Overview };

/** nodeId：前端回答的是哪个问题；与当前问题不一致（过期的重复提交）返回 409。 */
export type WizardAnswer =
  | { value: string | boolean; nodeId?: string }
  | { back: true; nodeId?: string };

/** 选项的显示文字：推荐项加“（推荐）”，禁用原因放进 disabled（与 CLI 的 optionView 一致）。 */
export function optionToView(o: WizardOption) {
  return {
    value: o.value,
    label: o.recommended ? `${o.label}（推荐）` : o.label,
    ...(o.hint ? { hint: o.hint } : {}),
    ...(o.disabled !== undefined ? { disabled: o.disabled } : {}),
  };
}

class CancelledWizard extends Error {}

type Deferred = {
  promise: Promise<WizardStep>;
  resolve: (s: WizardStep) => void;
  reject: (e: unknown) => void;
};

function deferred(): Deferred {
  let resolve!: (s: WizardStep) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<WizardStep>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // 没人在等时不要触发 unhandledRejection
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/** 一个向导会话：在后台跑一次 runWizard，WizardIO.ask 挂起等前端回答。 */
export class WizardSession {
  readonly wid = randomUUID();
  lastActive: number;
  private pending: {
    resolve: (a: WizardAnswer) => void;
    reject: (e: unknown) => void;
    node: WizardNode;
  } | null = null;
  private waiter: Deferred = deferred();
  private notice: string | undefined;
  private asked = 0;
  private firstId: string | undefined;
  private finished = false;

  constructor(
    private readonly env: Env,
    private readonly now: () => number,
    private readonly playbooksRoot?: string,
  ) {
    this.lastActive = now();
  }

  /** 启动向导，返回第一个问题。 */
  start(): Promise<WizardStep> {
    const ctx: WizardContext = wizardContextFor(this.env, this.playbooksRoot);
    if (!selectableSchemes(ctx).length) {
      throw new HttpError(409, 'E_NO_SCHEME', '没有可用的方案，无法创建部署计划');
    }
    const tree = buildTree(ctx);
    runWizard(tree, this.io(), ctx).then(
      (plan) => this.complete(plan),
      (err) => {
        if (!(err instanceof CancelledWizard)) this.waiter.reject(err);
      },
    );
    return this.waiter.promise;
  }

  private complete(plan: Plan): void {
    try {
      if (existsSync(this.env.plans.path(plan.name))) {
        throw new HttpError(
          409,
          'E_PLAN_EXISTS',
          `已存在同名计划：${plan.name}（不会覆盖），请重新开始并换一个名字`,
        );
      }
      saveWizardPlan(this.env, plan);
      const scheme = loadPlanScheme(this.env, plan, this.playbooksRoot);
      const overview = buildOverview(plan, scheme, hostsById(this.env, plan));
      this.finished = true;
      this.waiter.resolve({ wid: this.wid, done: true, planName: plan.name, overview });
    } catch (err) {
      this.finished = true;
      this.waiter.reject(err);
    }
  }

  get isFinished(): boolean {
    return this.finished;
  }

  /** 回答当前问题，返回下一步。 */
  answer(a: WizardAnswer): Promise<WizardStep> {
    this.lastActive = this.now();
    const p = this.pending;
    if (!p) throw new HttpError(409, 'E_WIZARD_BUSY', '向导当前没有等待回答的问题');
    if ('back' in a && !this.canBack(p.node)) {
      throw new HttpError(400, 'E_BAD_REQUEST', '第一步不能返回上一步');
    }
    if (a.nodeId && a.nodeId !== p.node.id) {
      throw new HttpError(
        409,
        'E_WIZARD_STALE',
        '这个回答对应的问题已经过期，请按当前问题重新回答',
      );
    }
    this.pending = null;
    this.waiter = deferred();
    const next = this.waiter.promise;
    p.resolve(a);
    return next;
  }

  /** 取消：让挂起的 ask 以取消结束，runWizard 随之退出。 */
  cancel(): void {
    const p = this.pending;
    this.pending = null;
    p?.reject(new CancelledWizard());
  }

  private canBack(node: WizardNode): boolean {
    return node.id !== this.firstId;
  }

  private view(node: WizardNode, draft: Draft, ctx: WizardContext): NodeView {
    const base = { id: node.id, question: node.question, canBack: this.canBack(node) };
    switch (node.kind) {
      case 'select': {
        const opts = node.options(draft, ctx);
        const initial = opts.find((o) => o.recommended && !o.disabled)?.value;
        return {
          ...base,
          kind: 'select',
          options: opts.map(optionToView),
          ...(initial !== undefined ? { initial } : {}),
        };
      }
      case 'text': {
        const initial = node.initial?.(draft, ctx);
        const secret = (node as { secret?: boolean }).secret;
        return {
          ...base,
          kind: 'text',
          ...(initial !== undefined ? { initial } : {}),
          ...(secret ? { secret: true } : {}),
        };
      }
      case 'confirm': {
        const initial = node.initial?.(draft, ctx);
        return { ...base, kind: 'confirm', ...(initial !== undefined ? { initial } : {}) };
      }
      case 'hostPick': {
        // 每次都重新读主机列表：前端可能刚刚现场添加了主机
        const used = new Set(Object.values(draft.hosts));
        const hosts = this.env.hosts
          .list()
          .filter((h) => !used.has(h.id))
          .map((h) => ({ id: h.id, address: h.address, hint: `${h.username}@${h.address}` }));
        return { ...base, kind: 'hostPick', hosts };
      }
    }
  }

  private io(): WizardIO {
    return {
      notify: (m) => {
        this.notice = m;
      },
      ask: async (node, draft, ctx) => {
        this.firstId ??= node.id;
        for (;;) {
          // 主机列表可能在向导期间变化（现场添加）：就地刷新，后续节点（端口建议等）按最新列表计算
          ctx.hosts.splice(0, ctx.hosts.length, ...this.env.hosts.list());
          ctx.existingPlanNames.splice(0, ctx.existingPlanNames.length, ...this.env.plans.names());
          this.asked++;
          const answer = await new Promise<WizardAnswer>((resolve, reject) => {
            this.pending = { resolve, reject, node };
            const notice = this.notice;
            this.notice = undefined;
            this.waiter.resolve({
              wid: this.wid,
              done: false,
              node: this.view(node, draft, ctx),
              ...(notice ? { notice } : {}),
              progress: { asked: this.asked },
            });
          });
          // 回答期间计划名可能被占用：校验前用最新列表
          ctx.existingPlanNames.splice(0, ctx.existingPlanNames.length, ...this.env.plans.names());
          if ('back' in answer || node.kind !== 'hostPick') return answer;
          // hostPick：回答时重新读主机列表校验
          if (typeof answer.value !== 'string' || !this.env.hosts.get(answer.value)) {
            this.notice = '找不到这台主机，请重新选择（或先添加）';
            continue;
          }
          if (Object.values(draft.hosts).includes(answer.value)) {
            this.notice = '这台主机已经被本计划的其他角色使用，请选择另一台';
            continue;
          }
          return answer;
        }
      },
    };
  }
}

/** 管理所有向导会话；30 分钟无操作自动丢弃。 */
export class WizardManager {
  private readonly sessions = new Map<string, WizardSession>();

  constructor(
    private readonly env: Env,
    private readonly opts: { idleMs?: number; now?: () => number; playbooksRoot?: string } = {},
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** 丢弃超时会话（每次访问时顺带清理）。 */
  sweep(): void {
    const idle = this.opts.idleMs ?? 30 * 60_000;
    for (const [wid, s] of this.sessions) {
      if (this.now() - s.lastActive > idle) {
        s.cancel();
        this.sessions.delete(wid);
      }
    }
  }

  get size(): number {
    this.sweep();
    return this.sessions.size;
  }

  async create(): Promise<WizardStep> {
    this.sweep();
    const s = new WizardSession(this.env, () => this.now(), this.opts.playbooksRoot);
    this.sessions.set(s.wid, s);
    try {
      return await s.start();
    } catch (err) {
      this.sessions.delete(s.wid);
      throw err;
    }
  }

  async answer(wid: string, a: WizardAnswer): Promise<WizardStep> {
    this.sweep();
    const s = this.sessions.get(wid);
    if (!s) throw new HttpError(404, 'E_WIZARD_NOT_FOUND', '向导会话不存在或已过期');
    try {
      const step = await s.answer(a);
      if (step.done) this.sessions.delete(wid);
      return step;
    } catch (err) {
      if (!(err instanceof HttpError) || s.isFinished) this.sessions.delete(wid);
      throw err;
    }
  }

  cancel(wid: string): void {
    const s = this.sessions.get(wid);
    if (!s) throw new HttpError(404, 'E_WIZARD_NOT_FOUND', '向导会话不存在或已过期');
    s.cancel();
    this.sessions.delete(wid);
  }

  /** 退出时清理全部会话。 */
  closeAll(): void {
    for (const s of this.sessions.values()) s.cancel();
    this.sessions.clear();
  }
}
