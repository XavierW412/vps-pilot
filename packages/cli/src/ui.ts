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
export class CliUi implements Ui {
  private spin: ReturnType<typeof p.spinner> | null = null;
  private recent: string[] = [];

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

  stepStart(step: ResolvedStep, index: number, total: number): void {
    this.recent = [];
    const label = `[${index + 1}/${total}] ${step.title} ${pc.dim(step.key)}`;
    if (this.verbose) {
      p.log.step(label);
    } else {
      this.spin = p.spinner();
      this.spin.start(label);
    }
  }

  stepLog(_step: ResolvedStep, line: string): void {
    if (line.startsWith('::')) return;
    this.recent.push(line);
    if (this.recent.length > 15) this.recent.shift();
    if (this.verbose) process.stdout.write(`${pc.dim(`│  ${line}`)}\n`);
    else if (this.spin && line.trim()) this.spin.message(short(line, 80));
  }

  stepEnd(step: ResolvedStep, outcome: StepOutcome): void {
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

  agentEvent(event: AgentEvent): void {
    this.stopSpinner();
    switch (event.type) {
      case 'text':
        p.log.message(`${pc.magenta('agent')} ${event.text}`);
        break;
      case 'tool_start': {
        const args = event.args as Record<string, unknown> | undefined;
        if (event.name === 'remote_exec') {
          p.log.message(
            `${pc.magenta('agent')} ${pc.dim(String(args?.reason ?? ''))}\n$ ${String(args?.command ?? '')}`,
          );
        } else {
          p.log.message(`${pc.magenta('agent')} 调用 ${event.name}`);
        }
        break;
      }
      case 'tool_end':
        if (this.verbose || event.isError) {
          p.log.message(pc.dim(short(event.text, event.isError ? 600 : 400)));
        }
        break;
      case 'error':
        p.log.error(`agent 出错：${event.message}`);
        break;
    }
  }
}
