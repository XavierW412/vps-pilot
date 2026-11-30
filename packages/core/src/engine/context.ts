import type { StepOutcome } from '../playbook/output.js';
import type { LoadedScheme, ResolvedStep } from '../playbook/types.js';
import type { Redactor } from '../secrets/redact.js';
import type { SshSession } from '../ssh/client.js';
import type { DeploymentState, RunRecorder } from '../store/deployments.js';
import type { HostRecord } from '../store/hosts.js';
import type { Ui } from './ui.js';

/** 一次部署运行的上下文。 */
export interface RunContext {
  runId: string;
  host: HostRecord;
  scheme: LoadedScheme;
  state: DeploymentState;
  /** 当前 SSH 连接。断线重连后会被替换，所以每次使用都要从 ctx 上取 */
  ssh: SshSession;
  isRoot: boolean;
  /** 本次部署的密钥（名称 → 值）。只在本进程内存里，不进日志、不给模型。 */
  secrets: Record<string, string>;
  redactor: Redactor;
  ui: Ui;
  /** 写运行日志（自动脱敏、带时间） */
  log(line: string): void;
  recorder: RunRecorder;
  outputsDir: string;
  /** 用同样的凭据新建一个独立的 SSH 连接（防失联检查用，调用方负责关闭） */
  reconnect(): Promise<SshSession>;
  /** 当前连接断开时自动重连（带退避），最多等待 maxWaitSec 秒；成功后替换 ctx.ssh */
  ensureConnected(maxWaitSec?: number): Promise<SshSession>;
  /** 用户按 Ctrl+C 时触发 */
  signal?: AbortSignal;
}

/** 本地动作：在用户电脑上执行的步骤（例如从本机探测连通性、导出配置）。 */
export type LocalAction = (
  ctx: RunContext,
  step: ResolvedStep,
  withParams: Record<string, string>,
) => Promise<StepOutcome>;

/** 方案专属的钩子：用 TypeScript 生成脚本需要的额外密钥参数。 */
export interface SchemeHooks {
  /** 额外注入为 SECRET_* 的值（例如由密钥拼出的入站 JSON） */
  extraSecrets?(ctx: RunContext): Record<string, string>;
}

export function outcome(
  status: StepOutcome['status'],
  extra: Partial<StepOutcome> = {},
): StepOutcome {
  return { status, facts: {}, warnings: [], log: [], ...extra };
}

export function failed(code: string, message: string, log: string[] = []): StepOutcome {
  return outcome('failed', { error: { code, message }, log });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
