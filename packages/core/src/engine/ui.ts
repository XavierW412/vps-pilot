import type { AgentEvent } from '../agent/runtime.js';
import type { StepOutcome } from '../playbook/output.js';
import type { ResolvedStep } from '../playbook/types.js';

/** 编排器与界面（CLI、以后的桌面端）之间的接口。所有文本都已脱敏。 */
export interface Ui {
  stepStart(step: ResolvedStep, index: number, total: number): void;
  /** 步骤的普通日志行（可选择只在详细模式下显示） */
  stepLog(step: ResolvedStep, line: string): void;
  stepEnd(step: ResolvedStep, outcome: StepOutcome): void;
  info(message: string): void;
  warn(message: string): void;
  confirm(message: string): Promise<boolean>;
  ask(question: string): Promise<string>;
  agentEvent(event: AgentEvent): void;
}

/** 不交互的 Ui（测试或自动化用）：确认一律拒绝。 */
export class SilentUi implements Ui {
  readonly lines: string[] = [];
  stepStart(step: ResolvedStep): void {
    this.lines.push(`start ${step.key}`);
  }
  stepLog(_step: ResolvedStep, line: string): void {
    this.lines.push(line);
  }
  stepEnd(step: ResolvedStep, outcome: StepOutcome): void {
    this.lines.push(`end ${step.key} ${outcome.status}`);
  }
  info(message: string): void {
    this.lines.push(message);
  }
  warn(message: string): void {
    this.lines.push(`warn ${message}`);
  }
  async confirm(): Promise<boolean> {
    return false;
  }
  async ask(): Promise<string> {
    return '';
  }
  agentEvent(): void {}
}
