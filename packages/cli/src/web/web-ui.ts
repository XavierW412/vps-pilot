import {
  type AgentEvent,
  Redactor,
  type ResolvedStep,
  type StepOutcome,
  type Ui,
} from '@vps-pilot/core';
import type { RunMode, RunSession } from './runs.js';

/**
 * Web 事件用的步骤键：forEach 阶段（多出口）同一角色会对多个出口执行同名步骤，
 * 带上 exitRole（与编排器 stateKey 口径一致），避免前端按 step 键查重时互相覆盖。
 */
export function webStepKey(step: Pick<ResolvedStep, 'key' | 'exitRole'>): string {
  return step.exitRole ? `${step.exitRole}:${step.key}` : step.key;
}

/** 展示标题：forEach 步骤在标题里标明出口 id（landing:racknerd → racknerd），避免重复括号。 */
export function webStepTitle(step: Pick<ResolvedStep, 'title' | 'exitRole'>): string {
  if (!step.exitRole) return step.title;
  const colon = step.exitRole.indexOf(':');
  const exitId = colon >= 0 ? step.exitRole.slice(colon + 1) : step.exitRole;
  if (!exitId) return step.title;
  return step.title.endsWith('）') || step.title.endsWith(')')
    ? `${step.title} · ${exitId}`
    : `${step.title}（${exitId}）`;
}

/**
 * 实现 core 的 Ui 接口：把进度转成 UiEvent 推入运行的事件缓冲。
 * 编排器通过 bindRedactor 交来本次运行的脱敏器，推给前端的所有文本都再过一遍（含步骤日志）；
 * confirm / ask 等前端通过 /reply 回答。
 */
export class WebUi implements Ui {
  private redactor = new Redactor();

  constructor(
    private readonly session: RunSession,
    private readonly mode?: RunMode,
  ) {}

  bindRedactor(redactor: Redactor): void {
    this.redactor = redactor;
  }

  redact(text: string): string {
    return this.redactor.redact(text);
  }

  beginRun(info: { roles: string[] }): void {
    this.session.push({
      t: 'begin',
      roles: info.roles,
      plan: this.session.plan,
      ...(this.mode ? { mode: this.mode } : {}),
    });
  }

  stepStart(step: ResolvedStep, index: number, total: number, role?: string): void {
    this.session.push({
      t: 'step_start',
      ...(role ? { role } : {}),
      step: webStepKey(step),
      title: webStepTitle(step),
      index,
      total,
    });
  }

  stepLog(step: ResolvedStep, line: string, role?: string): void {
    // 协议行（::result:: 等）不是给人看的
    if (line.startsWith('::')) return;
    this.session.push({
      t: 'step_log',
      ...(role ? { role } : {}),
      step: webStepKey(step),
      line: this.redact(line),
    });
  }

  stepEnd(step: ResolvedStep, outcome: StepOutcome, role?: string): void {
    this.session.push({
      t: 'step_end',
      ...(role ? { role } : {}),
      step: webStepKey(step),
      status: outcome.status,
      ...(outcome.error
        ? { code: outcome.error.code, message: this.redact(outcome.error.message) }
        : {}),
      ...(outcome.warnings.length ? { warnings: outcome.warnings.map((w) => this.redact(w)) } : {}),
    });
  }

  info(message: string): void {
    this.session.push({ t: 'info', message: this.redact(message) });
  }

  warn(message: string): void {
    this.session.push({ t: 'warn', message: this.redact(message) });
  }

  confirm(message: string): Promise<boolean> {
    return this.session.confirm(this.redact(message));
  }

  ask(question: string): Promise<string> {
    return this.session.ask(this.redact(question));
  }

  agentEvent(event: AgentEvent, role?: string): void {
    const detail =
      event.type === 'text'
        ? event.text
        : event.type === 'tool_start'
          ? `${event.name} ${JSON.stringify(event.args)}`
          : event.type === 'tool_end'
            ? `${event.name} ${event.isError ? 'ERROR ' : ''}${event.text}`
            : event.message;
    this.session.push({
      t: 'agent',
      ...(role ? { role } : {}),
      kind: event.type,
      detail: this.redact(detail).slice(0, 4000),
    });
  }
}
