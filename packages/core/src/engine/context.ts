import type { CdnConfig, PlanOptions } from '../plan/types.js';
import type { StepOutcome } from '../playbook/output.js';
import type { LoadedScheme, ResolvedStep } from '../playbook/types.js';
import type { Redactor } from '../secrets/redact.js';
import type { Vault } from '../secrets/vault.js';
import type { SshLike, SshTarget } from '../ssh/client.js';
import type { DeploymentState, RunRecorder } from '../store/deployments.js';
import type { HostRecord, HostStore } from '../store/hosts.js';
import type { ExitRole } from './roles.js';
import type { Ui } from './ui.js';

/** 一次部署运行中某个角色的上下文。 */
export interface RunContext {
  runId: string;
  /** 当前角色（单机方案为 main） */
  role: string;
  /** 当前角色的主机 */
  host: HostRecord;
  /** 当前角色的事实（就是 state.facts[role] 这个对象的引用） */
  facts: Record<string, string>;
  /** 计划里所有角色 → 主机记录 */
  roleHosts: Record<string, HostRecord>;
  /** 部署计划的安全选项（securityTemplateValues 的结果） */
  security: Record<string, string>;
  /** 部署计划的可选配置（featuresTemplateValues 的结果） */
  features: Record<string, string>;
  planOptions: Pick<PlanOptions, 'agent' | 'agentConfirm'>;
  /** 计划里的 CDN 配置（features.cdn 开启时才有意义；cdn-prepare 等本地动作用） */
  cdn?: CdnConfig;
  /**
   * 计划里的出口（落地机）列表：角色名 + 出口定义。
   * 单机方案为空；中转方案每个落地机一项（多出口时多于一个）。
   */
  exits?: ExitRole[];
  /** 中转机角色（多出口方案用；单机方案没有） */
  relayRole?: string;
  /** 全部出口的清单："对外端口 落地机IP 落地机端口 [跳跃端口段]"（分号分隔），用于按计划裁剪转发规则 */
  exitList?: string;
  /** 计划级别的 Hysteria2 端口跳跃区间（单机 / 兼容中转 / 中转自有节点用） */
  planHy2HopRange?: string;
  /** 计划里是否显式写了 exits（老格式的计划没有，导出走老路径） */
  explicitExits?: boolean;
  scheme: LoadedScheme;
  state: DeploymentState;
  /** 当前 SSH 连接。断线重连后会被替换，所以每次使用都要从 ctx 上取 */
  ssh: SshLike;
  isRoot: boolean;
  /** 当前角色的密钥（名称 → 值）。只在本进程内存里，不进日志、不给模型。 */
  secrets: Record<string, string>;
  /**
   * 所有角色的密钥（角色 → 名称 → 值），只读，**只给本地动作用**
   * （例如 on: local 的 finish 阶段要用落地机的 Reality 公钥生成客户端配置）。
   * 远程脚本的 SECRET_* 只来自 ctx.secrets（本角色），其他角色的密钥永远不会进入远程脚本。
   */
  secretsByRole?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** 共享脱敏器：含所有角色的密钥和所有主机的 SSH 密码，只用于脱敏（日志、给模型的文本） */
  redactor: Redactor;
  /** 还原器：只含本角色的密钥（不含任何 SSH 密码）。agent 的占位符列表和还原都用它 */
  revealer: Redactor;
  ui: Ui;
  /** 密钥库（本地动作保存 / 读取本机生成的 SSH 密钥） */
  vault: Vault;
  /** 主机库（本地动作切换认证方式 / 端口） */
  hosts: HostStore;
  /** 写运行日志（自动脱敏、带时间） */
  log(line: string): void;
  recorder: RunRecorder;
  outputsDir: string;
  /** 用同样的凭据新建一个独立的 SSH 连接（防失联检查用，调用方负责关闭） */
  reconnect(): Promise<SshLike>;
  /** 用指定的凭据新建 SSH 连接（调用方负责关闭）；本地动作不要直接调用 SshSession.connect */
  connectWith(target: SshTarget): Promise<SshLike>;
  /** 当前连接断开时自动重连（带退避），最多等待 maxWaitSec 秒；成功后替换 ctx.ssh */
  ensureConnected(maxWaitSec?: number): Promise<SshLike>;
  /** 用户按 Ctrl+C 时触发 */
  signal?: AbortSignal;
  /**
   * 额外的步骤参数（步骤 key → 参数），在解析方案里的 with 之后覆盖同名参数。
   * 只有凭据轮换这类“一次性改变某一步行为”的场景才用（例如强制重置面板凭据）。
   */
  stepParams?: Record<string, Record<string, string>>;
}

/** 本地动作：在用户电脑上执行的步骤（例如从本机探测连通性、导出配置）。 */
export type LocalAction = (
  ctx: RunContext,
  step: ResolvedStep,
  withParams: Record<string, string>,
) => Promise<StepOutcome>;

/**
 * 方案专属的钩子：用 TypeScript 生成脚本需要的额外密钥参数。
 * 按“步骤来源方案”（step.origin.id）查找：`use: single-3xui/...` 的步骤在其他方案里也用 single-3xui 的钩子。
 */
export interface SchemeHooks {
  /**
   * 额外注入为 SECRET_* 的值（例如由密钥拼出的入站 JSON）。
   * withParams 是当前步骤解析后的 with 参数（例如入站端口 inboundPort）。
   */
  extraSecrets?(
    ctx: RunContext,
    withParams: Record<string, string>,
    /** 当前步骤（用 key 区分同一方案里需要不同额外密钥的步骤） */
    step: Pick<ResolvedStep, 'key'>,
  ): Record<string, string>;
}

/**
 * 取某个角色的密钥：本角色直接取 ctx.secrets，其他角色取 ctx.secretsByRole（只给本地动作用）。
 * 找不到该角色时抛错，不会悄悄退回本角色的密钥。
 */
export function secretsOfRole(ctx: RunContext, role: string): Readonly<Record<string, string>> {
  if (role === ctx.role) return ctx.secrets;
  const m = ctx.secretsByRole?.[role];
  if (!m) throw new Error(`取不到角色 ${role} 的密钥`);
  return m;
}

/** 多角色时的日志 / 提示前缀，例如 `[relay] `；单角色为空串。 */
export function roleTag(ctx: Pick<RunContext, 'role' | 'scheme'>): string {
  return ctx.scheme.def.hosts.length > 1 ? `[${ctx.role}] ` : '';
}

/** 多角色时的提问前缀：`[relay] user@address `；单角色为空串。 */
export function askTag(ctx: Pick<RunContext, 'role' | 'scheme' | 'host'>): string {
  return ctx.scheme.def.hosts.length > 1
    ? `[${ctx.role}] ${ctx.host.username}@${ctx.host.address} `
    : '';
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
