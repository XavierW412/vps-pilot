import * as p from '@clack/prompts';
import type { AgentEvent, ResolvedStep, StepOutcome, Ui } from '@vps-pilot/core';
import pc from 'picocolors';
import { askConfirm, askText } from './prompts.js';

const STATUS_TEXT: Record<StepOutcome['status'], string> = {
  ok: pc.green('完成'),
  satisfied: pc.green('已满足，跳过'),
  not_applicable: pc.yellow('不适用，跳过'),
  skipped: pc.dim('未启用'),
  failed: pc.red('失败'),
};

function short(text: string, max = 300): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** 命令行界面实现。verbose 时显示步骤的全部日志。 */
const ROLE_COLORS = [pc.cyan, pc.magenta, pc.yellow, pc.blue, pc.green, pc.red];

export class CliUi implements Ui {
  private spin: ReturnType<typeof p.spinner> | null = null;
  private recent: string[] = [];
  /** 多角色模式：不用 spinner，每行带 [角色] 前缀 */
  private multi = false;
  private readonly roleColor = new Map<string, (s: string) => string>();

  constructor(
    private readonly verbose: boolean,
    private readonly assumeYes: boolean,
  ) {}

  private stopSpinner(message?: string): void {
    if (this.spin) {
      this.spin.stop(message);
      this.spin = null;
    }
  }

  beginRun(info: { roles: string[] }): void {
    this.multi = info.roles.length > 1;
    this.roleColor.clear();
    for (const [i, r] of info.roles.entries()) {
      this.roleColor.set(r, ROLE_COLORS[i % ROLE_COLORS.length] as (s: string) => string);
    }
  }

  private tag(role?: string): string {
    if (!role) return '';
    const color = this.roleColor.get(role) ?? ((s: string) => s);
    return `${color(`[${role}]`)} `;
  }

  stepStart(step: ResolvedStep, index: number, total: number, role?: string): void {
    const label = `[${index + 1}/${total}] ${step.title} ${pc.dim(step.key)}`;
    if (this.multi) {
      p.log.step(`${this.tag(role)}${label}`);
      return;
    }
    this.recent = [];
    if (this.verbose) {
      p.log.step(label);
    } else {
      this.spin = p.spinner();
      this.spin.start(label);
    }
  }

  stepLog(_step: ResolvedStep, line: string, role?: string): void {
    if (line.startsWith('::')) return;
    if (this.multi) {
      if (this.verbose) process.stdout.write(`${pc.dim(`│  ${this.tag(role)}${line}`)}\n`);
      return;
    }
    this.recent.push(line);
    if (this.recent.length > 15) this.recent.shift();
    if (this.verbose) process.stdout.write(`${pc.dim(`│  ${line}`)}\n`);
    else if (this.spin && line.trim()) this.spin.message(short(line, 80));
  }

  stepEnd(step: ResolvedStep, outcome: StepOutcome, role?: string): void {
    if (this.multi) {
      p.log.message(`${this.tag(role)}${step.title}：${STATUS_TEXT[outcome.status]}`);
      for (const w of outcome.warnings) p.log.warn(`${this.tag(role)}${w}`);
      if (outcome.status === 'failed' && outcome.error) {
        p.log.error(`${this.tag(role)}${outcome.error.code}：${outcome.error.message}`);
      }
      return;
    }
    const text = `${step.title}：${STATUS_TEXT[outcome.status]}`;
    this.stopSpinner(text);
    if (this.verbose) p.log.message(text);
    for (const w of outcome.warnings) p.log.warn(w);
    if (outcome.status === 'failed') {
      if (outcome.error) p.log.error(`${outcome.error.code}：${outcome.error.message}`);
      if (!this.verbose && this.recent.length) {
        p.log.message(pc.dim(this.recent.join('\n')));
      }
    }
  }

  info(message: string): void {
    this.stopSpinner();
    p.log.info(message);
  }

  warn(message: string): void {
    this.stopSpinner();
    p.log.warn(message);
  }

  async confirm(message: string): Promise<boolean> {
    this.stopSpinner();
    if (this.assumeYes) {
      p.log.info(`${message} ${pc.dim('（--yes 自动同意）')}`);
      return true;
    }
    return askConfirm(message, false);
  }

  async ask(question: string): Promise<string> {
    this.stopSpinner();
    return askText(question, { placeholder: '输入回答后回车' });
  }

  agentEvent(event: AgentEvent, role?: string): void {
    this.stopSpinner();
    const who = this.multi ? `${this.tag(role)}` : '';
    switch (event.type) {
      case 'text':
        p.log.message(`${who}${pc.magenta('agent')} ${event.text}`);
        break;
      case 'tool_start': {
        const args = event.args as Record<string, unknown> | undefined;
        if (event.name === 'remote_exec') {
          p.log.message(
            `${who}${pc.magenta('agent')} ${pc.dim(String(args?.reason ?? ''))}\n$ ${String(args?.command ?? '')}`,
          );
        } else {
          p.log.message(`${who}${pc.magenta('agent')} 调用 ${event.name}`);
        }
        break;
      }
      case 'tool_end':
        if (this.verbose || event.isError) {
          p.log.message(`${who}${pc.dim(short(event.text, event.isError ? 600 : 400))}`);
        }
        break;
      case 'error':
        p.log.error(`${who}agent 出错：${event.message}`);
        break;
    }
  }
}
