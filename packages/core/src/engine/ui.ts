import type { AgentEvent } from '../agent/runtime.js';
import type { StepOutcome } from '../playbook/output.js';
import type { ResolvedStep } from '../playbook/types.js';
import type { Redactor } from '../secrets/redact.js';

/** 编排器与界面（CLI、以后的桌面端）之间的接口。所有文本都已脱敏。 */
export interface Ui {
  /** 编排器把本次运行的脱敏器交给界面：不经过编排器日志的界面（如网页）用它给所有文本再脱敏 */
  bindRedactor?(redactor: Redactor): void;
  /** 运行开始时调用一次；界面据此决定单角色 / 多角色的显示方式 */
  beginRun?(info: { roles: string[] }): void;
  stepStart(step: ResolvedStep, index: number, total: number, role?: string): void;
  /** 步骤的普通日志行（可选择只在详细模式下显示） */
  stepLog(step: ResolvedStep, line: string, role?: string): void;
  stepEnd(step: ResolvedStep, outcome: StepOutcome, role?: string): void;
  info(message: string): void;
  warn(message: string): void;
  confirm(message: string): Promise<boolean>;
  ask(question: string): Promise<string>;
  agentEvent(event: AgentEvent, role?: string): void;
}

/** 不交互的 Ui（测试或自动化用）：确认一律拒绝。 */
export class SilentUi implements Ui {
  readonly lines: string[] = [];
  stepStart(step: ResolvedStep, _index?: number, _total?: number, role?: string): void {
    this.lines.push(`start ${role ? `${role}:` : ''}${step.key}`);
  }
  stepLog(_step: ResolvedStep, line: string): void {
    this.lines.push(line);
  }
  stepEnd(step: ResolvedStep, outcome: StepOutcome, role?: string): void {
    this.lines.push(`end ${role ? `${role}:` : ''}${step.key} ${outcome.status}`);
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
