export type StepStatus = 'ok' | 'satisfied' | 'not_applicable' | 'failed' | 'skipped';

export interface StepOutcome {
  status: StepStatus;
  facts: Record<string, string>;
  warnings: string[];
  error?: { code: string; message: string };
  /** 普通日志行（不含协议行） */
  log: string[];
  exitCode?: number | null;
}

/** 增量解析步骤输出（按行）。协议见 playbooks/lib/common.sh。 */
export class OutputParser {
  private buffer = '';
  readonly outcome: StepOutcome = { status: 'failed', facts: {}, warnings: [], log: [] };
  private sawResult = false;

  constructor(private readonly onLine?: (line: string, kind: 'log' | 'protocol') => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf('\n');
    while (idx >= 0) {
      this.line(this.buffer.slice(0, idx).replace(/\r$/, ''));
      this.buffer = this.buffer.slice(idx + 1);
      idx = this.buffer.indexOf('\n');
    }
  }

  private line(line: string): void {
    if (line.startsWith('::fact::')) {
      const body = line.slice('::fact::'.length);
      const eq = body.indexOf('=');
      if (eq > 0) this.outcome.facts[body.slice(0, eq)] = body.slice(eq + 1);
      this.onLine?.(line, 'protocol');
      return;
    }
    if (line.startsWith('::warn::')) {
      this.outcome.warnings.push(line.slice('::warn::'.length));
      this.onLine?.(line, 'protocol');
      return;
    }
    if (line.startsWith('::error::')) {
      const body = line.slice('::error::'.length);
      const sep = body.indexOf('::');
      this.outcome.error =
        sep > 0
          ? { code: body.slice(0, sep), message: body.slice(sep + 2) }
          : { code: 'E_UNKNOWN', message: body };
      this.onLine?.(line, 'protocol');
      return;
    }
    if (line.startsWith('::result::')) {
      const status = line.slice('::result::'.length).trim();
      if (status === 'ok' || status === 'satisfied' || status === 'not_applicable') {
        this.outcome.status = status;
        this.sawResult = true;
      }
      this.onLine?.(line, 'protocol');
      return;
    }
    this.outcome.log.push(line);
    if (this.outcome.log.length > 2000) this.outcome.log.splice(0, this.outcome.log.length - 2000);
    this.onLine?.(line, 'log');
  }

  /** 结束：根据退出码和是否收到 result 行确定最终状态。 */
  finish(exitCode: number | null): StepOutcome {
    if (this.buffer) this.line(this.buffer);
    this.buffer = '';
    this.outcome.exitCode = exitCode;
    if (exitCode !== 0 || !this.sawResult) {
      this.outcome.status = 'failed';
      if (!this.outcome.error) {
        this.outcome.error =
          exitCode === null
            ? { code: 'E_TIMEOUT', message: '步骤执行超时或连接中断' }
            : { code: 'E_NO_RESULT', message: `脚本退出码 ${exitCode}，没有输出结果行` };
      }
    }
    return this.outcome;
  }
}
