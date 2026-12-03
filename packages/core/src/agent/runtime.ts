/**
 * agent 运行时的抽象。编排器只依赖这个接口，具体实现（pi、Claude Agent SDK 等）可以替换。
 * 见 docs/design.md 9.2。
 */

export interface AgentToolSpec {
  name: string;
  description: string;
  /** JSON Schema（object） */
  parameters: Record<string, unknown>;
  /** 抛出错误表示工具失败（会作为错误结果返回给模型） */
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<AgentToolOutput>;
}

export interface AgentToolOutput {
  text: string;
  /** 为 true 时，本轮结束后不再请求模型（例如 give_up、修复成功） */
  terminate?: boolean;
}

export type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_start'; name: string; args: unknown }
  | { type: 'tool_end'; name: string; isError: boolean; text: string }
  | { type: 'error'; message: string };

export interface AgentRunOptions {
  systemPrompt: string;
  userPrompt: string;
  tools: AgentToolSpec[];
  /** 最多请求模型的次数（每次请求 = 一轮） */
  maxTurns: number;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
}

export interface AgentRunResult {
  stopReason: 'done' | 'terminated' | 'max_turns' | 'error' | 'aborted';
  error?: string;
  turns: number;
}

export interface AgentRuntime {
  readonly name: string;
  run(opts: AgentRunOptions): Promise<AgentRunResult>;
  /**
   * 这个运行时用到的敏感值（例如模型的 API Key）。
   * 编排器会把它们登记进 Redactor，保证不会出现在日志、错题本或给模型的文本里。
   */
  redactValues?(): string[];
}
