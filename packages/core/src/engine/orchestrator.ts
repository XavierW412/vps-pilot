import { randomBytes } from 'node:crypto';
import { type RecoveryResult, recoverStep } from '../agent/recovery.js';
import type { AgentEvent, AgentRuntime } from '../agent/runtime.js';
import type { IncidentBook } from '../incidents/book.js';
import { resolvePlanInputs } from '../plan/ports.js';
import { defaultSshPort, portInputValues } from '../plan/ssh-port.js';
import {
  featuresTemplateValues,
  type Plan,
  recommendedSecurity,
  type Security,
  SecuritySchema,
  securityTemplateValues,
} from '../plan/types.js';
import { validatePlan } from '../plan/validate.js';
import { resolveInputs } from '../playbook/inputs.js';
import { loadScheme } from '../playbook/loader.js';
import type { StepOutcome } from '../playbook/output.js';
import {
  type LoadedScheme,
  type ResolvedStage,
  type ResolvedStep,
  type SecretDef,
  secretRoles,
} from '../playbook/types.js';
import { cloudflareSecretKeys } from '../secrets/keys.js';
import { addSecretValue, isRevealable, Redactor, scrubForIncident } from '../secrets/redact.js';
import type { Vault } from '../secrets/vault.js';
import { type HostPublicKey, type SshLike, SshSession, type SshTarget } from '../ssh/client.js';
import {
  type DeploymentRef,
  type DeploymentState,
  type DeploymentStore,
  deploySecretKey,
  type RunRecorder,
  refFor,
} from '../store/deployments.js';
import { type HostRecord, type HostStore, hostSecretKeys, sshTargetFor } from '../store/hosts.js';
import { registerSubscriptionTokens } from '../subscription/tokens.js';
import { randomHex, randomPort, randomToken, uuid, x25519KeyPair } from '../util/random.js';
import { type RunContext, roleTag, sleep } from './context.js';
import { layoutFor, type RoleLayout } from './roles.js';
import { evalWhen, runStep, shouldRun } from './runner.js';
import type { Ui } from './ui.js';
import './local-actions.js';
import '../schemes/index.js';

export { resolveInputs };

export interface DeployOptions {
  hostId: string;
  schemeId: string;
  inputs: Record<string, string>;
  /** 跳过上次部署中已经成功的步骤（断点续跑） */
  resume?: boolean;
  /** 从指定步骤开始执行（之前的步骤跳过，沿用上次的事实） */
  from?: string;
  /** 只执行指定步骤（沿用上次的事实） */
  only?: string;
  /** 已不起作用：dangerous 步骤不再逐个确认（design.md D25，无人值守）；保留字段只为兼容旧调用 */
  yes?: boolean;
  /** 失败时不调用排错 agent（开发阶段使用，见 design.md D17） */
  noAgent?: boolean;
  /** 安全选项；默认推荐值 */
  security?: Security;
  /** 用户中断（Ctrl+C） */
  signal?: AbortSignal;
  /** 指定运行 id（见 RunOptions.runId） */
  runId?: string;
  /** 额外的步骤参数（见 RunOptions.stepParams） */
  stepParams?: Record<string, Record<string, string>>;
  /** 额外的脱敏值（见 RunOptions.extraSecrets） */
  extraSecrets?: Record<string, string>;
}

export interface RunOptions {
  resume?: boolean;
  /** `role:key`、`role:短名`，或只有一个角色参与时的 `key` / 短名 */
  from?: string;
  only?: string;
  noAgent?: boolean;
  signal?: AbortSignal;
  /** 指定运行 id（界面用它把事件缓冲与日志文件对应起来）；默认自动生成 */
  runId?: string;
  /**
   * 额外的步骤参数（步骤 key 或步骤短名 → 参数），覆盖方案里 with 的同名参数。
   * 凭据轮换用它给某一步传一次性开关（例如强制重置面板凭据）。
   */
  stepParams?: Record<string, Record<string, string>>;
  /**
   * 额外的脱敏值（名称 → 值）：只登记到脱敏器，不进任何脚本、日志或模型上下文。
   * 凭据轮换用它把旧凭据也登记进去，避免旧值出现在日志里。
   */
  extraSecrets?: Record<string, string>;
}

export interface RunResult {
  ok: boolean;
  state: DeploymentState;
  failedStep?: ResolvedStep;
  failedRole?: string;
  failure?: StepOutcome;
  message?: string;
  userAction?: string;
  /** 失败是剧本缺陷（需要修剧本，而不是在服务器上处理） */
  playbookBug?: boolean;
  aborted?: boolean;
  /** 本次运行中每个角色的排错结果（没有启动过 agent 时为空） */
  recoveries?: RecoveryEntry[];
  outputsDir: string;
  logFile?: string;
}

/** 排错结果：fixed 已修复 / failed 未能修复 / playbook_bug 判定为剧本缺陷 / needs_user 需要用户处理 */
export type RecoveryVerdict = 'fixed' | 'failed' | 'playbook_bug' | 'needs_user';

export interface RecoveryEntry {
  role: string;
  step: string;
  errorCode: string;
  verdict: RecoveryVerdict;
  summary: string;
  /** 沿用本次运行里另一个角色对同一步骤、同一错误的判定（没有再启动 agent） */
  inherited?: boolean;
}

export function recoveryVerdict(res: {
  fixed: boolean;
  category?: 'environment' | 'playbook_bug' | 'needs_user' | 'unknown';
}): RecoveryVerdict {
  if (res.fixed) return 'fixed';
  if (res.category === 'playbook_bug') return 'playbook_bug';
  if (res.category === 'needs_user') return 'needs_user';
  return 'failed';
}

export type DeployResult = RunResult;

/** 需要用户自己处理的错误码 → 给用户的操作提示；这类错误不交给 agent。 */
const NEEDS_USER_CODES: Record<string, string | ((step: ResolvedStep) => string)> = {
  E_SSH_PORT_BLOCKED:
    '到云厂商控制台的安全组 / 防火墙放行新的 SSH 端口（TCP 入站），然后用 --resume 继续',
  // Cloudflare 相关：都要用户到 Cloudflare 或本机处理，agent 无能为力（也不能碰 Token）
  E_CF_AUTH:
    '重新复制完整的 Cloudflare API Token（不带空格、不是 Global API Key）并保存到本机密钥库，然后用 --resume 继续',
  E_CF_API: '查看失败信息里 Cloudflare 返回的原因，到 Cloudflare 处理后用 --resume 继续',
  E_CF_NETWORK: '检查本机网络（能否访问 api.cloudflare.com），然后用 --resume 继续',
  E_CF_RATE_LIMIT: '稍等几分钟（Cloudflare API 速率限制）后用 --resume 继续',
  E_CF_DNS_CONFLICT:
    '该子域名在 Cloudflare 上已有不是本工具创建的记录：换一个子域名（计划里的 cdn.subdomain），或先到 Cloudflare 删除该记录，然后用 --resume 继续',
  E_CDN_NO_IP:
    '确认出口机有公网 IPv4（本工具暂不支持纯 IPv6 出口），重跑 common/probe 后用 --resume 继续',
  E_CDN_DOMAIN: '在计划里填写托管在 Cloudflare 的域名（cdn.domain）',
  E_CDN_PROBE_ORIGIN:
    '检查：Cloudflare 的 SSL/TLS 模式是 Full (strict)、Origin CA 证书与域名一致且未过期、云厂商安全组放行回源端口（对 Cloudflare 网段）、' +
    '以及是否被 Bot Fight Mode / Under Attack 拦截（关闭 Bot Fight Mode）；处理后用 --from cdn-probe 重试',
  E_CDN_PROBE_NET:
    '检查本机网络（能否连到 Cloudflare 的回源端口 / 是否开着全局代理）、DNS 是否已生效、云厂商安全组是否放行回源端口；处理后用 --from cdn-probe 重试',
  E_CF_TOKEN_MISSING:
    '运行 vps-pilot 时按提示保存 Cloudflare API Token（只存本机密钥库），然后用 --resume 继续',
  E_CF_TOKEN_INVALID: '到 Cloudflare 重新创建 API Token 并保存到本机密钥库，然后用 --resume 继续',
  E_CF_PERMISSION: '到 Cloudflare 给 API Token 补上缺少的权限（见失败信息），然后用 --resume 继续',
  E_CF_ZONE_NOT_FOUND:
    '确认域名托管在这个 Cloudflare 账号下，且 Token 的权限范围包含它，然后用 --resume 继续',
  E_CF_SSL_NOT_STRICT:
    '到 Cloudflare 把该域名的 SSL/TLS 加密模式设为 Full (strict)，或在计划里设置 cdn.setSslStrict: true 让工具修改，然后用 --resume 继续',
  // 新连接连不上：VPS 上的自动回滚还在计时，agent 不能碰它（取消回滚会导致永久失联）
  E_SSH_RECHECK: (step) => {
    const raw = step.withRaw.rollbackSec;
    const sec = raw && /^\d+$/.test(raw) ? raw : '300';
    return (
      `VPS 上的自动回滚任务会在约 ${sec} 秒内恢复之前的配置。` +
      '之后检查网络 / 云厂商安全组，再用 --from <上一个危险步骤> 重新执行'
    );
  },
};

export interface OrchestratorDeps {
  vault: Vault;
  hosts: HostStore;
  deployments: DeploymentStore;
  incidents: IncidentBook;
  ui: Ui;
  /** 没有配置模型供应商时返回 null（失败时就不排错，直接报告） */
  agent: () => Promise<AgentRuntime | null>;
  /** SSH 连接工厂（测试注入假实现）；默认 SshSession.connect */
  connect?: (target: SshTarget, readyTimeoutMs?: number) => Promise<SshLike>;
  /** 剧本根目录；默认随包内置的 playbooks */
  playbooksRoot?: string;
}

/**
 * 把界面事件同时写进运行日志和事件流（问题 5：日志要能还原现场）。
 * confirm / ask 用互斥锁串行化：多角色并行时同一时刻只有一个提问。
 */
/** 复制 AgentEvent 并把其中的文本脱敏（不改原对象）。 */
function redactAgentEvent(e: AgentEvent, r: (s: string) => string): AgentEvent {
  switch (e.type) {
    case 'text':
      return { ...e, text: r(e.text) };
    case 'tool_start':
      return { ...e, args: redactDeep(e.args, r) };
    case 'tool_end':
      return { ...e, text: r(e.text) };
    default:
      return { ...e, message: r(e.message) };
  }
}

function redactDeep(v: unknown, r: (s: string) => string): unknown {
  if (typeof v === 'string') return r(v);
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, r));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, r)]));
  }
  return v;
}

function recordingUi(ui: Ui, rec: RunRecorder, redactor: Redactor, multi: boolean): Ui {
  const r = (s: string) => redactor.redact(s);
  const tag = (role?: string) => (multi && role ? `[${role}] ` : '');
  let lock: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn, fn);
    lock = run.catch(() => undefined);
    return run;
  };
  ui.bindRedactor?.(redactor);
  return {
    beginRun(info) {
      ui.beginRun?.(info);
    },
    stepStart(step, index, total, role) {
      rec.text(`${tag(role)}==> [${index + 1}/${total}] ${step.key} ${step.title}`);
      rec.event({ type: 'step_start', step: step.key, role, index, total });
      ui.stepStart(step, index, total, role);
    },
    stepLog(step, line, role) {
      ui.stepLog(step, r(line), role);
    },
    stepEnd(step, o, role) {
      const err = o.error ? ` ${o.error.code}: ${r(o.error.message)}` : '';
      rec.text(`${tag(role)}<== ${step.key} ${o.status}${err}`);
      for (const w of o.warnings) rec.text(`${tag(role)}    warn: ${r(w)}`);
      rec.event({
        type: 'step_end',
        step: step.key,
        role,
        status: o.status,
        code: o.error?.code,
        message: o.error ? r(o.error.message) : undefined,
        warnings: o.warnings.length ? o.warnings.map(r) : undefined,
      });
      // 转发给界面的是脱敏后的副本，不改原对象
      ui.stepEnd(
        step,
        {
          ...o,
          ...(o.error ? { error: { ...o.error, message: r(o.error.message) } } : {}),
          warnings: o.warnings.map(r),
        },
        role,
      );
    },
    info(message) {
      rec.text(`[info] ${r(message)}`);
      rec.event({ type: 'info', message: r(message) });
      ui.info(r(message));
    },
    warn(message) {
      rec.text(`[warn] ${r(message)}`);
      rec.event({ type: 'warn', message: r(message) });
      ui.warn(r(message));
    },
    confirm(message) {
      return exclusive(async () => {
        const ok = await ui.confirm(r(message));
        rec.text(`[confirm] ${r(message)} => ${ok ? 'yes' : 'no'}`);
        return ok;
      });
    },
    ask(question) {
      return exclusive(async () => {
        const answer = await ui.ask(r(question));
        rec.text(`[ask] ${r(question)} => ${r(answer)}`);
        return answer;
      });
    },
    agentEvent(e: AgentEvent, role?: string) {
      const detail =
        e.type === 'text'
          ? e.text
          : e.type === 'tool_start'
            ? `${e.name} ${JSON.stringify(e.args)}`
            : e.type === 'tool_end'
              ? `${e.name} ${e.isError ? 'ERROR ' : ''}${e.text.slice(0, 2000)}`
              : e.message;
      rec.text(`${tag(role)}[agent:${e.type}] ${r(detail)}`);
      rec.event({ type: 'agent', role, kind: e.type, detail: r(detail).slice(0, 4000) });
      ui.agentEvent(redactAgentEvent(e, r), role);
    },
  };
}

/**
 * 根据方案的 secrets 定义生成缺失的密钥，按角色返回。已存在的保持不变（重跑时凭据不变）。
 * 有 on 的密钥只属于该角色（on 是数组时每个角色各一份）；没有 on 的（只可能是单角色方案）属于第一个角色。
 * 存储键：deploy/<该角色的主机 id>/<方案 id>/<名称>。
 */
export async function ensureSchemeSecrets(
  vault: Vault,
  scheme: LoadedScheme,
  layoutOrHosts: RoleLayout | Record<string, string>,
): Promise<Record<string, Record<string, string>>> {
  // 兼容只给“角色 → 主机 id”的老调用（没有角色组展开）
  const isLayout = (x: RoleLayout | Record<string, string>): x is RoleLayout =>
    'roles' in x && Array.isArray((x as RoleLayout).roles);
  const layout: RoleLayout = isLayout(layoutOrHosts)
    ? layoutOrHosts
    : {
        roles: Object.keys(layoutOrHosts),
        groups: {},
        hosts: layoutOrHosts as Record<string, string>,
        exits: [],
      };
  const roleHosts = layout.hosts;
  const result: Record<string, Record<string, string>> = {};
  for (const role of layout.roles) result[role] = {};
  const toSave: Record<string, string> = {};

  for (const [name, def] of Object.entries(scheme.def.secrets) as Array<[string, SecretDef]>) {
    // on 写成数组时每个角色各生成一份（名字相同、值不同、各存各的主机键）；
    // on 里写的是角色组时（多出口方案的 landing），展开成组里的每个具体角色
    const owners = (secretRoles(def.on) ?? [scheme.def.hosts[0] as string]).flatMap(
      (r) => layout.groups[r] ?? [r],
    );
    for (const role of owners) {
      const hostId = roleHosts[role];
      if (!hostId) throw new Error(`密钥 ${name} 所属的角色没有主机：${role}`);
      const out = result[role] as Record<string, string>;
      const key = (n: string) => deploySecretKey(hostId, scheme.def.id, n);

      const existing = await vault.get(key(name));
      if (existing) {
        out[name] = existing;
        if (def.generate === 'x25519') {
          const pub = await vault.get(key(def.pair));
          if (pub) out[def.pair] = pub;
        }
        continue;
      }
      switch (def.generate) {
        case 'external':
          // 由本地动作写入密钥库；还没有就不生成（对应的步骤只会在动作之后运行）
          continue;
        case 'token':
          out[name] = randomToken(def.length);
          break;
        case 'hex':
          out[name] = randomHex(def.length);
          break;
        case 'uuid':
          out[name] = uuid();
          break;
        case 'port':
          out[name] = String(randomPort(def.min, def.max));
          break;
        case 'x25519': {
          const pair = x25519KeyPair();
          out[name] = pair.privateKey;
          out[def.pair] = pair.publicKey;
          toSave[key(def.pair)] = pair.publicKey;
          break;
        }
      }
      toSave[key(name)] = out[name] as string;
    }
  }
  if (Object.keys(toSave).length) await vault.setMany(toSave);
  return result;
}

/** 某个角色在某个阶段里要执行的一个步骤，带全局顺序号。 */
interface Entry {
  /** 全局顺序（stage 顺序，stage 内按角色各自顺序） */
  gi: number;
  role: string;
  stage: ResolvedStage;
  /** stage 在方案里的序号 */
  si: number;
  step: ResolvedStep;
  /** 该角色自己的步骤序号 */
  roleIndex: number;
  /** forEach 阶段里当前迭代的出口角色（多出口方案用） */
  exitRole?: string;
}

type HostFailure = Partial<
  Pick<
    RunResult,
    'failedStep' | 'failedRole' | 'failure' | 'message' | 'userAction' | 'playbookBug' | 'aborted'
  >
>;

/**
 * 阶段涉及的角色：剧本里写的是角色组（relay / landing），展开成具体角色
 * （多出口时 landing 组 = 每个落地机各一个角色）。
 */
const stageRoles = (stage: ResolvedStage, scheme: LoadedScheme, layout: RoleLayout): string[] => {
  if (stage.on === 'local') return [scheme.def.hosts[0] as string];
  const out: string[] = [];
  for (const r of stage.on) {
    const group = layout.groups[r];
    if (group) {
      out.push(...group);
      continue;
    }
    out.push(r);
  }
  return out;
};

/**
 * 步骤的状态键：角色 + 步骤。forEach 阶段（多出口）里同一个步骤要对每个出口各跑一次，
 * 键里带上出口角色，否则后一个出口会覆盖前一个的进度（续跑时会跳过）。
 */
const stateKey = (role: string, step: ResolvedStep) =>
  step.exitRole ? `${role}:${step.exitRole}:${step.key}` : `${role}:${step.key}`;

function sanitizePlanName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * VPS 上是否有本工具安排的自动回滚定时器正在计时。
 * 查询失败（连不上、命令不存在）时返回 false，由后续逻辑照常处理。
 */
export async function rollbackPending(ctx: RunContext): Promise<boolean> {
  try {
    const ssh = await ctx.ensureConnected(15);
    const res = await ssh.exec(
      "systemctl list-units --state=active --no-legend --plain 'vps-pilot-rollback-*.timer' 2>/dev/null || true",
      { timeoutMs: 15_000 },
    );
    return /vps-pilot-rollback-\S+\.timer/.test(res.stdout);
  } catch {
    return false;
  }
}

/** 原因不明确的通用错误码：不在角色之间沿用剧本缺陷判定 */
const GENERIC_ERROR_CODES = new Set(['E_UNKNOWN', 'E_NO_RESULT', 'E_TIMEOUT']);

export class Orchestrator {
  constructor(private readonly deps: OrchestratorDeps) {}

  plan(schemeId: string): LoadedScheme {
    return loadScheme(schemeId, this.deps.playbooksRoot);
  }

  /**
   * 兼容层没传 security 时的默认值：续跑（resume / from / only）且有上次状态 → 上次的 security；
   * 新部署 → 推荐配置，端口按“主机记录端口 ≠ 22 → 上次部署端口 → 随机”取。
   */
  private defaultSecurity(
    opts: DeployOptions,
    scheme: LoadedScheme,
    inputs: Record<string, string>,
  ): Security {
    const previous = this.deps.deployments.load(opts.hostId, opts.schemeId);
    if ((opts.resume || opts.from || opts.only) && previous)
      return SecuritySchema.parse(previous.security);
    const sec = recommendedSecurity();
    sec.sshPort = defaultSshPort({
      hostPorts: [this.deps.hosts.get(opts.hostId)?.sshPort ?? 22],
      previousPort: previous?.security.sshPort,
      taken: portInputValues(scheme, inputs),
      random: sec.sshPort,
    });
    return sec;
  }

  /** 单机部署的兼容入口：组装单机计划后调用 run。 */
  async deploy(opts: DeployOptions): Promise<DeployResult> {
    const scheme = this.plan(opts.schemeId);
    // 兼容层宽松处理：丢掉方案没有的输入并提示（plan 路径由 validatePlan 严格校验）
    const inputs: Record<string, string> = {};
    // 续跑沿用上次的输入（旧状态里的端口等），调用方给的优先
    const prev = this.deps.deployments.load(opts.hostId, opts.schemeId);
    const given =
      (opts.resume || opts.from || opts.only) && prev
        ? { ...prev.inputs, ...opts.inputs }
        : opts.inputs;
    for (const [k, v] of Object.entries(given)) {
      if (k in scheme.def.inputs) inputs[k] = v;
      else this.deps.ui.warn(`方案 ${scheme.def.id} 没有输入 ${k}，已忽略`);
    }
    const plan: Plan = {
      schemaVersion: 2,
      name: sanitizePlanName(`${opts.hostId}-${opts.schemeId}`),
      topology: scheme.def.hosts.length > 1 ? 'relay' : 'single',
      scheme: opts.schemeId,
      hosts: { [scheme.def.hosts[0] as string]: opts.hostId },
      systemState: { [opts.hostId]: 'fresh' },
      security: opts.security ?? this.defaultSecurity(opts, scheme, inputs),
      features: { cdn: false, relayOwnNode: false },
      inputs,
      options: { agent: !opts.noAgent, agentConfirm: true },
    };
    return this.run(plan, {
      resume: opts.resume,
      from: opts.from,
      only: opts.only,
      noAgent: opts.noAgent,
      signal: opts.signal,
      runId: opts.runId,
      stepParams: opts.stepParams,
      extraSecrets: opts.extraSecrets,
    });
  }

  async run(plan: Plan, opts: RunOptions = {}): Promise<RunResult> {
    const { vault, hosts, deployments } = this.deps;
    const connect = this.deps.connect ?? ((t, ms) => SshSession.connect(t, ms));
    const scheme = this.plan(plan.scheme);
    const errors = validatePlan(plan, scheme, hosts);
    if (errors.length)
      throw new Error(`部署计划不合法：\n${errors.map((e) => `- ${e}`).join('\n')}`);

    const runId =
      opts.runId ??
      `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;
    // 角色展开：单机 = main；中转 = relay + 每个落地机（多出口时落地机各有角色）
    const layout = layoutFor(plan);
    const roles = layout.roles;
    const multi = roles.length > 1;
    const ref: DeploymentRef = refFor(plan, scheme);

    const previous = deployments.load(ref);
    const partial = Boolean(opts.from || opts.only);
    if (partial && !previous) {
      throw new Error('没有上次的部署记录，不能使用 --from / --only（需要先完整运行一次）');
    }
    const reuse = (opts.resume || partial) && previous;
    if (reuse && previous.schemeId !== scheme.def.id) {
      throw new Error(
        `上次的部署记录属于方案 ${previous.schemeId}，与当前方案 ${scheme.def.id} 不一致，请用 --fresh 重新开始`,
      );
    }
    const inputs = resolvePlanInputs(plan, scheme, {
      ...(reuse ? previous.inputs : {}),
      ...plan.inputs,
    });
    const now = new Date().toISOString();
    const state: DeploymentState = reuse
      ? { ...previous, inputs }
      : {
          version: 2,
          planName: plan.name,
          schemeId: scheme.def.id,
          schemeVersion: scheme.def.version,
          hosts: { ...layout.hosts },
          inputs,
          security: plan.security,
          facts: {},
          steps: {},
          secretNames: [],
          startedAt: now,
          updatedAt: now,
        };
    // 复用上次状态时，任何角色换了主机都要求重新开始：别的角色的步骤可能用过它的地址或事实
    // （例如中转机转发到落地机地址），只清掉被换角色的进度会让这些步骤被错误地跳过。
    if (reuse) {
      const allRoles = [...new Set([...roles, ...Object.keys(previous.hosts)])];
      const changed = allRoles.filter((role) => previous.hosts[role] !== layout.hosts[role]);
      if (changed.length) {
        const detail = changed
          .map((r) => `${r}：${previous.hosts[r] ?? '（无）'} → ${layout.hosts[r] ?? '（无）'}`)
          .join('；');
        throw new Error(`计划里的主机变了（${detail}），不能续跑，请用 --fresh 重新开始`);
      }
    }
    state.planName = plan.name;
    state.schemeVersion = scheme.def.version;
    state.hosts = { ...layout.hosts };
    state.security = plan.security;
    delete state.completedAt;
    for (const role of roles) {
      state.facts[role] ??= {};
      (state.facts[role] as Record<string, string>).system_state =
        plan.systemState[layout.hosts[role] as string] ?? 'fresh';
    }

    // 展开成（角色，步骤）列表：stage 顺序，stage 内按角色各自顺序
    const entries: Entry[] = [];
    const roleTotals: Record<string, number> = Object.fromEntries(roles.map((r) => [r, 0]));
    for (const [si, stage] of scheme.stages.entries()) {
      for (const role of stageRoles(stage, scheme, layout)) {
        // forEach 阶段：对角色组里的每个出口各跑一次（参数里的 ${exit.*} 取当前出口）
        const iterations: Array<string | undefined> = stage.forEach
          ? (layout.groups[stage.forEach] ?? []).map((r) => r)
          : [undefined];
        for (const exitRole of iterations) {
          for (const step of stage.steps) {
            const roleIndex = roleTotals[role] ?? 0;
            roleTotals[role] = roleIndex + 1;
            // forEach 阶段：步骤带上当前出口角色，参数模板里的 ${exit.*} 取它
            const stepForExit = exitRole ? { ...step, exitRole } : step;
            entries.push({
              gi: entries.length,
              role,
              stage,
              si,
              step: stepForExit,
              roleIndex,
              exitRole,
            });
          }
        }
      }
    }
    const findEntry = (sel: string): number => {
      // 选择器：步骤 或 角色:步骤 或 角色:出口:步骤（多出口方案里同一个步骤对每个出口各跑一次）。
      // 角色名本身可能带 ':'（多出口的 landing:<id>），所以按已知角色名从右往左贪婪匹配。
      const lastColon = sel.lastIndexOf(':');
      const stepSel = lastColon >= 0 ? sel.slice(lastColon + 1) : sel;
      const prefix = lastColon >= 0 ? sel.slice(0, lastColon) : '';
      let roleSel: string | undefined;
      let exitSel: string | undefined;
      if (prefix) {
        const known = roles.filter((r) => prefix === r || prefix.startsWith(`${r}:`));
        const role = known.sort((a, b) => b.length - a.length)[0];
        if (role) {
          roleSel = role;
          const rest = prefix.slice(role.length);
          if (rest.startsWith(':')) exitSel = rest.slice(1);
        } else {
          roleSel = prefix;
        }
      }
      const matches = entries.filter(
        (e) =>
          (roleSel === undefined || e.role === roleSel) &&
          (exitSel === undefined || e.exitRole === exitSel) &&
          (e.step.key === stepSel || e.step.key.endsWith(`/${stepSel}`)),
      );
      if (!matches.length) {
        throw new Error(`方案里没有步骤：${sel}（用 \`vps-pilot schemes\` 查看步骤名）`);
      }
      const matchedRoles = [...new Set(matches.map((e) => e.role))];
      if (matchedRoles.length > 1) {
        throw new Error(
          `步骤 ${sel} 在多个角色上都有（${matchedRoles.join('、')}），请写成 角色:步骤，例如 ${matchedRoles[0]}:${stepSel}`,
        );
      }
      if (matches.length > 1 && exitSel === undefined) {
        // 同一个角色下有多个同名步骤（多出口）：让用户用 角色:出口:步骤 指定
        const exits = [...new Set(matches.map((e) => e.exitRole).filter(Boolean))];
        throw new Error(
          `步骤 ${sel} 在 ${exits.length} 个出口上都有（${exits.join('、')}），` +
            `请写成 角色:出口:步骤，例如 ${matches[0]?.role}:${exits[0]}:${stepSel}`,
        );
      }
      return (matches[0] as Entry).gi;
    };
    const fromEntry = opts.from ? (entries[findEntry(opts.from)] as Entry) : undefined;
    const onlyAt = opts.only ? findEntry(opts.only) : -1;

    // 密钥：按角色分开；日志共享，所以脱敏器登记全部
    const roleSecrets = await ensureSchemeSecrets(vault, scheme, layout);
    state.secretNames = [...new Set(Object.values(roleSecrets).flatMap((m) => Object.keys(m)))];
    const redactor = new Redactor();
    // 运行时的额外脱敏值（例如凭据轮换时的旧凭据）：只脱敏，不进脚本、不进模型
    for (const [name, value] of Object.entries(opts.extraSecrets ?? {})) {
      addSecretValue(redactor, name, value);
    }
    // 不同角色可以有同名密钥（on: [relay, landing]）：同名时脱敏器里带角色前缀（relay.panelPassword），避免互相覆盖
    const nameCount = new Map<string, number>();
    for (const m of Object.values(roleSecrets)) {
      for (const k of Object.keys(m)) nameCount.set(k, (nameCount.get(k) ?? 0) + 1);
    }
    for (const [role, m] of Object.entries(roleSecrets)) {
      for (const [k, v] of Object.entries(m)) {
        // 多行的值（PEM 私钥）逐行也登记：续跑 / --from 时密钥是从密钥库加载的，也要覆盖
        addSecretValue(redactor, (nameCount.get(k) ?? 0) > 1 ? `${role}.${k}` : k, v);
      }
    }
    // Cloudflare Token（开启 CDN 时用户在本机保存）：只登记脱敏，agent 不能使用
    redactor.add('cloudflareApiToken', await vault.get(cloudflareSecretKeys.apiToken));
    redactor.add(
      'cloudflareSubscriptionToken',
      await vault.get(cloudflareSecretKeys.subscriptionToken),
    );
    // 订阅设备 Token（订阅托管）：只登记脱敏，绝不进入给 agent 的 revealer
    await registerSubscriptionTokens(redactor, vault, this.deps.deployments.dataDir);
    for (const role of roles) {
      const hostId = layout.hosts[role] as string;
      redactor.add(
        multi ? `sshPassword.${role}` : 'sshPassword',
        await vault.get(hostSecretKeys.sshPassword(hostId)),
      );
      // 本工具管理的私钥：只注册到共享脱敏器（不进 revealer，agent 不能使用私钥）
      // 逐行登记：PEM 私钥被单独引用某一行时也要能打码
      addSecretValue(
        redactor,
        multi ? `sshPrivateKey.${role}` : 'sshPrivateKey',
        await vault.get(hostSecretKeys.sshPrivateKey(hostId)),
      );
    }

    const recorder = deployments.recorder(ref, runId);
    const ui = recordingUi(this.deps.ui, recorder, redactor, multi);
    recorder.text(
      `# run ${runId} scheme=${scheme.def.id}@${scheme.def.version} plan=${plan.name} hosts=${roles
        .map((r) => `${r}:${layout.hosts[r]}`)
        .join(',')}`,
    );
    recorder.event({
      type: 'run_start',
      scheme: scheme.def.id,
      schemeVersion: scheme.def.version,
      host: Object.values(layout.hosts).join(','),
      plan: plan.name,
      hosts: { ...layout.hosts },
      options: {
        resume: Boolean(opts.resume),
        from: opts.from,
        only: opts.only,
        noAgent: Boolean(opts.noAgent),
        inputs,
      },
    });
    ui.beginRun?.({ roles: [...roles] });

    const roleHosts: Record<string, HostRecord> = {};
    for (const role of roles) roleHosts[role] = hosts.require(layout.hosts[role] as string);
    const roleLog = (role: string, line: string) =>
      recorder.text(`${multi ? `[${role}] ` : ''}${redactor.redact(line)}`);

    // 并行连接所有角色；任何一个失败就关闭已建立的连接并抛出
    const connectRole = async (role: string): Promise<SshLike> => {
      const host = roleHosts[role] as HostRecord;
      ui.info(
        `连接 ${multi ? `[${role}] ` : ''}${host.username}@${host.address}:${host.sshPort} …`,
      );
      const session = await connect(await this.targetFor(host.id));
      this.rememberHostKey(host, session.hostKey, session.hostPublicKey);
      return session;
    };
    const settled = await Promise.allSettled(roles.map(connectRole));
    const failedConn = settled.find((x) => x.status === 'rejected');
    if (failedConn) {
      for (const x of settled) if (x.status === 'fulfilled') x.value.close();
      throw (failedConn as PromiseRejectedResult).reason;
    }
    const sessions = settled.map((x) => (x as PromiseFulfilledResult<SshLike>).value);

    const outputsDir = deployments.outputsDir(ref);
    const ctxs: Record<string, RunContext> = {};
    try {
      for (const [i, role] of roles.entries()) {
        const hostId = layout.hosts[role] as string;
        // 还原器只含本角色的密钥（不含 SSH 密码）：agent 不能用别的角色或主机的凭据
        const revealer = new Redactor();
        for (const [k, v] of Object.entries(roleSecrets[role] ?? {})) {
          // 私钥类密钥（cdnKey）只脱敏、不可还原：agent 不能拿到它
          if (!isRevealable(k)) continue;
          revealer.add(k, v);
          // 同名密钥时日志里的占位符带角色前缀（relay.panelPassword）：只登记本角色的别名，让 agent 从日志复制的占位符能还原
          if ((nameCount.get(k) ?? 0) > 1) revealer.add(`${role}.${k}`, v);
        }
        const roleSecretMap = roleSecrets[role] ?? {};
        // 库里已有本机生成的公钥：预先放进密钥表（resume 跳过 generate 时 install 仍能拿到）
        const knownPub = await vault.get(hostSecretKeys.sshPublicKey(hostId));
        if (knownPub) {
          roleSecretMap.sshPublicKey = knownPub;
          revealer.add('sshPublicKey', knownPub);
        }
        const ctx = await this.buildContext({
          runId,
          role,
          scheme,
          state,
          plan,
          layout,
          roleHosts,
          session: sessions[i] as SshLike,
          secrets: roleSecretMap,
          secretsByRole: roleSecrets,
          revealer,
          redactor,
          ui,
          recorder,
          outputsDir,
          roleLog,
          signal: opts.signal,
          connect,
          stepParams: opts.stepParams,
        });
        ctxs[role] = ctx;
      }
    } catch (err) {
      for (const sess of sessions) sess.close();
      throw err;
    }

    const finish = (res: Omit<RunResult, 'outputsDir' | 'logFile' | 'state'>): RunResult => {
      recorder.event({ type: 'run_end', ok: res.ok, message: res.message });
      recorder.text(`# end ok=${res.ok} ${res.message ?? ''}`);
      deployments.save(state);
      const recoveries = this.takeRecoveries(runId);
      return {
        ...res,
        ...(recoveries.length ? { recoveries } : {}),
        state,
        outputsDir,
        logFile: recorder.paths.log,
      };
    };

    const selected = (e: Entry): boolean => {
      if (onlyAt >= 0 && e.gi !== onlyAt) return false;
      // --from 在并行 stage 里的语义：起点所在 stage 中只执行起点角色、从起点开始的步骤，
      // 同一 stage 的其他角色不执行；起点之后的 stage 全部角色照常执行
      if (fromEntry) {
        if (e.si < fromEntry.si) return false;
        if (e.si === fromEntry.si && (e.role !== fromEntry.role || e.gi < fromEntry.gi)) {
          return false;
        }
      }
      const prev = state.steps[stateKey(e.role, e.step)];
      return !(
        opts.resume &&
        !partial &&
        prev &&
        prev.status !== 'failed' &&
        prev.status !== 'running'
      );
    };

    const runHostSteps = async (ctx: RunContext, list: Entry[]): Promise<HostFailure | null> => {
      const role = ctx.role;
      const total = roleTotals[role] as number;
      try {
        for (const e of list) {
          const { step } = e;
          if (opts.signal?.aborted) return { aborted: true, message: '已中断（进度已保存）' };
          if (!selected(e)) continue;
          const key = stateKey(role, step);

          let enabled: boolean;
          try {
            enabled = shouldRun(ctx, step);
          } catch (err) {
            const failure: StepOutcome = {
              status: 'failed',
              facts: {},
              warnings: [],
              log: [],
              error: {
                code: 'E_TEMPLATE',
                message: err instanceof Error ? err.message : String(err),
              },
            };
            this.markFailed(ctx, step, failure);
            return {
              failedStep: step,
              failedRole: role,
              failure,
              message: failure.error?.message,
            };
          }
          if (!enabled) {
            state.steps[key] = { status: 'skipped', at: new Date().toISOString() };
            deployments.save(state);
            continue;
          }

          // 先记下“正在执行”，进程中断时能看出停在哪一步（问题 7）
          state.steps[key] = { status: 'running', at: new Date().toISOString() };
          deployments.save(state);

          ui.stepStart(step, e.roleIndex, total, role);
          let result = await runStep(ctx, step);
          let recovered = false;

          // 连接断开：步骤是幂等的，先重连并重跑一次，不急着交给 agent（问题 4）
          if (result.status === 'failed' && result.error?.code === 'E_SSH_DISCONNECTED') {
            ui.stepEnd(step, result, role);
            ui.warn(`${multi ? `[${role}] ` : ''}SSH 连接断开，尝试重连后重跑这一步…`);
            try {
              await ctx.ensureConnected(step.risk === 'dangerous' ? 420 : 180);
              ui.stepStart(step, e.roleIndex, total, role);
              result = await runStep(ctx, step);
            } catch (err) {
              result.error = {
                code: 'E_SSH_DISCONNECTED',
                message: `SSH 连接断开且无法重连：${err instanceof Error ? err.message : String(err)}`,
              };
            }
          }

          if (result.status === 'failed') {
            ui.stepEnd(step, result, role);
            // 失败立即落盘：状态 + 错题（问题 7）
            const incidentId = this.markFailed(ctx, step, result);
            if (opts.signal?.aborted) {
              return {
                aborted: true,
                failedStep: step,
                failedRole: role,
                failure: result,
                message: '已中断（进度已保存）',
              };
            }
            const code = result.error?.code ?? '';
            // 需要用户处理的错误（例如云厂商安全组）：在服务器上修不了，直接停下提示
            const needsUserEntry = NEEDS_USER_CODES[code];
            const needsUser =
              typeof needsUserEntry === 'function' ? needsUserEntry(step) : needsUserEntry;
            if (needsUser) {
              return {
                failedStep: step,
                failedRole: role,
                failure: result,
                message: `${code}：${result.error?.message ?? ''}`,
                userAction: needsUser,
              };
            }
            // VPS 上还有自动回滚在计时（危险步骤之后失败）：不交给 agent，等回滚恢复后由用户决定
            const agentAllowed =
              !opts.noAgent &&
              plan.options.agent !== false &&
              result.error?.code !== 'E_SSH_DISCONNECTED';
            if (agentAllowed && (await rollbackPending(ctx))) {
              return {
                failedStep: step,
                failedRole: role,
                failure: result,
                message: `${code}：${result.error?.message ?? ''}`,
                userAction:
                  'VPS 上的自动回滚任务正在计时，为避免干扰它没有启动排错 agent。' +
                  '等待回滚完成（默认约 5 分钟）后检查原因，再用 --from <失败的危险步骤> 重新执行',
              };
            }
            const fix = agentAllowed ? await this.tryRecover(ctx, step, result, incidentId) : null;
            if (!fix?.outcome) {
              return {
                failedStep: step,
                failedRole: role,
                failure: result,
                message:
                  fix?.summary ??
                  (result.error ? `${result.error.code}：${result.error.message}` : '步骤失败'),
                userAction: fix?.userAction,
                playbookBug: fix?.category === 'playbook_bug',
                aborted: opts.signal?.aborted,
              };
            }
            result = fix.outcome;
            recovered = true;
          }

          state.steps[key] = {
            status: result.status,
            at: new Date().toISOString(),
            ...(recovered ? { recovered: true } : {}),
          };
          deployments.save(state);
          ui.stepEnd(step, result, role);
        }
        return null;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ui.warn(`${multi ? `[${role}] ` : ''}部署异常中止：${message}`);
        return { failedRole: role, message };
      }
    };

    try {
      for (const stage of scheme.stages) {
        if (opts.signal?.aborted) {
          return finish({ ok: false, aborted: true, message: '已中断（进度已保存）' });
        }
        const stageRoleList = stageRoles(stage, scheme, layout);
        const stageEntries = entries.filter((e) => e.stage === stage);
        // 没有被选中的步骤（--from / --only / resume）就不求值 stage 的 when
        if (!stageEntries.some(selected)) continue;

        let enabled: boolean;
        try {
          enabled = evalWhen(ctxs[stageRoleList[0] as string] as RunContext, stage.whenRaw);
        } catch (err) {
          const message = `阶段 ${stage.id} 的条件无法求值：${err instanceof Error ? err.message : String(err)}`;
          return finish({ ok: false, failedRole: stageRoleList[0], message });
        }
        if (!enabled) {
          for (const e of stageEntries) {
            if (!selected(e)) continue;
            state.steps[stateKey(e.role, e.step)] = {
              status: 'skipped',
              at: new Date().toISOString(),
            };
          }
          deployments.save(state);
          continue;
        }

        const results = await Promise.all(
          stageRoleList.map((role) =>
            runHostSteps(
              ctxs[role] as RunContext,
              stageEntries.filter((e) => e.role === role),
            ),
          ),
        );
        const fail =
          results.find((x) => x && !(x.aborted && !x.failedStep)) ?? results.find((x) => x);
        if (fail) return finish({ ok: false, ...fail });
      }

      const fullRun =
        onlyAt < 0 &&
        entries.every((e) => {
          const st = state.steps[stateKey(e.role, e.step)]?.status;
          return st && st !== 'failed' && st !== 'running';
        });
      if (fullRun) state.completedAt = new Date().toISOString();
      return finish({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ui.warn(`部署异常中止：${message}`);
      return finish({ ok: false, message });
    } finally {
      for (const ctx of Object.values(ctxs)) ctx.ssh.close();
    }
  }

  /** 建立某个角色的运行上下文（run 与 preflight 共用）。 */
  private async buildContext(p: {
    runId: string;
    role: string;
    scheme: LoadedScheme;
    state: DeploymentState;
    plan: Plan;
    /** 展开后的角色（角色 → 主机 id） */
    layout: RoleLayout;
    /** 当前步骤对应的出口角色（forEach 阶段用） */
    exitRole?: string;
    roleHosts: Record<string, HostRecord>;
    session: SshLike;
    secrets: Record<string, string>;
    secretsByRole?: Record<string, Record<string, string>>;
    revealer: Redactor;
    redactor: Redactor;
    ui: Ui;
    recorder: RunRecorder;
    outputsDir: string;
    roleLog: (role: string, line: string) => void;
    signal?: AbortSignal;
    connect: (target: SshTarget, readyTimeoutMs?: number) => Promise<SshLike>;
    /** 额外的步骤参数（凭据轮换等） */
    stepParams?: Record<string, Record<string, string>>;
  }): Promise<RunContext> {
    const { role, plan, recorder, connect, layout } = p;
    const hostId = layout.hosts[role] as string;
    const who = await p.session.exec('id -u', { timeoutMs: 15_000 });
    const ctx: RunContext = {
      runId: p.runId,
      role,
      host: p.roleHosts[role] as HostRecord,
      scheme: p.scheme,
      state: p.state,
      facts: p.state.facts[role] as Record<string, string>,
      roleHosts: p.roleHosts,
      security: securityTemplateValues(plan.security, hostId),
      features: featuresTemplateValues(plan.features),
      planOptions: { agent: plan.options.agent, agentConfirm: plan.options.agentConfirm },
      cdn: plan.cdn,
      exits: layout.exits,
      relayRole: layout.relayRole,
      // 全部出口的清单（转发步骤按它裁剪历史残留规则）
      explicitExits: (plan.exits?.length ?? 0) > 0,
      planHy2HopRange: plan.hy2HopRange,
      exitList: layout.exits
        .map((e) => {
          const host = p.roleHosts[e.role];
          const landingPort = p.state.inputs.landingPort ?? '';
          const hop = plan.features.hy2PortHopping ? e.spec.hy2HopRange?.trim() || '-' : '-';
          return `${e.spec.relayPort} ${host?.address ?? ''} ${landingPort} ${hop}`;
        })
        .join(';'),
      ssh: p.session,
      isRoot: who.stdout.trim() === '0',
      secrets: p.secrets,
      secretsByRole: p.secretsByRole,
      vault: this.deps.vault,
      hosts: this.deps.hosts,
      redactor: p.redactor,
      revealer: p.revealer,
      ui: p.ui,
      log: (line) => p.roleLog(role, line),
      recorder,
      outputsDir: p.outputsDir,
      signal: p.signal,
      stepParams: p.stepParams,
      // targetFor 每次都重新读主机记录：运行中主机信息可能被修改
      reconnect: async () => connect(await this.targetFor(hostId)),
      connectWith: (target) => connect(target, 15_000),
      ensureConnected: async (maxWaitSec = 60) => {
        if (!ctx.ssh.closed) return ctx.ssh;
        const deadline = Date.now() + maxWaitSec * 1000;
        let delay = 3_000;
        for (;;) {
          try {
            ctx.ssh = await connect(await this.targetFor(hostId), 15_000);
            recorder.event({ type: 'reconnect', role, ok: true });
            p.roleLog(role, '[ssh] 已重新连接');
            return ctx.ssh;
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            if (Date.now() + delay > deadline || p.signal?.aborted) {
              recorder.event({ type: 'reconnect', role, ok: false, detail });
              throw err;
            }
            p.roleLog(role, `[ssh] 重连失败（${detail}），${delay / 1000}s 后重试`);
            await sleep(delay);
            delay = Math.min(delay * 2, 20_000);
          }
        }
      },
    };
    return ctx;
  }

  /**
   * 预检（现状盘点）：只读地执行 common/probe 的步骤，返回每个角色的事实。
   * 不读写部署状态、不生成方案密钥、不记错题、不调用 agent；连接或步骤失败进入 failures。
   * 副作用（不是零痕迹）：远端 runtime 会创建空目录 /var/lib/vps-pilot（VP_STATE_DIR）；
   * 本地会在主机库里记录首次连接的主机指纹（rememberHostKey）。
   */
  async preflight(
    plan: Plan,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{
    facts: Record<string, Record<string, string>>;
    failures: Array<{ role: string; step: string; message: string }>;
  }> {
    const { vault, hosts, deployments } = this.deps;
    const connect = this.deps.connect ?? ((t, ms) => SshSession.connect(t, ms));
    const scheme = this.plan(plan.scheme);
    const errors = validatePlan(plan, scheme, hosts);
    if (errors.length)
      throw new Error(`部署计划不合法：\n${errors.map((e) => `- ${e}`).join('\n')}`);

    const runId = `preflight-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;
    const layout = layoutFor(plan);
    const roles = layout.roles;
    const multi = roles.length > 1;
    const ref = refFor(plan, scheme);
    const now = new Date().toISOString();
    // 状态只在内存里，不落盘
    const state: DeploymentState = {
      version: 2,
      planName: plan.name,
      schemeId: scheme.def.id,
      schemeVersion: scheme.def.version,
      hosts: { ...layout.hosts },
      inputs: resolvePlanInputs(plan, scheme, plan.inputs),
      security: plan.security,
      facts: {},
      steps: {},
      secretNames: [],
      startedAt: now,
      updatedAt: now,
    };
    for (const role of roles) {
      state.facts[role] = {
        system_state: plan.systemState[layout.hosts[role] as string] ?? 'fresh',
      };
    }

    const redactor = new Redactor();
    // 该计划已有的方案密钥（续跑 / 重新预检时密钥库里已经有）：只读取，没有就跳过，绝不在预检里生成
    try {
      const found: Array<{ role: string; name: string; value: string }> = [];
      for (const [name, def] of Object.entries(scheme.def.secrets) as Array<[string, SecretDef]>) {
        for (const role of (secretRoles(def.on) ?? [scheme.def.hosts[0] as string]).flatMap(
          (r) => layout.groups[r] ?? [r],
        )) {
          const hostId = layout.hosts[role];
          if (!hostId) continue;
          const v = await vault.get(deploySecretKey(hostId, scheme.def.id, name));
          if (v) found.push({ role, name, value: v });
        }
      }
      for (const f of found) {
        const dup = found.filter((x) => x.name === f.name).length > 1;
        addSecretValue(redactor, dup ? `${f.role}.${f.name}` : f.name, f.value);
      }
    } catch {
      // 密钥库读取失败不能让预检失败
    }
    redactor.add('cloudflareApiToken', await vault.get(cloudflareSecretKeys.apiToken));
    redactor.add(
      'cloudflareSubscriptionToken',
      await vault.get(cloudflareSecretKeys.subscriptionToken),
    );
    // 订阅设备 Token（订阅托管）：只登记脱敏，绝不进入给 agent 的 revealer
    await registerSubscriptionTokens(redactor, vault, this.deps.deployments.dataDir);
    for (const role of roles) {
      const hostId = layout.hosts[role] as string;
      redactor.add(
        multi ? `sshPassword.${role}` : 'sshPassword',
        await vault.get(hostSecretKeys.sshPassword(hostId)),
      );
      // 私钥逐行登记
      addSecretValue(
        redactor,
        multi ? `sshPrivateKey.${role}` : 'sshPrivateKey',
        await vault.get(hostSecretKeys.sshPrivateKey(hostId)),
      );
    }
    const recorder = deployments.recorder(ref, runId);
    const ui = recordingUi(this.deps.ui, recorder, redactor, multi);
    recorder.text(`# preflight ${runId} scheme=${scheme.def.id} plan=${plan.name}`);
    const roleLog = (role: string, line: string) =>
      recorder.text(`${multi ? `[${role}] ` : ''}${redactor.redact(line)}`);
    const roleHosts: Record<string, HostRecord> = {};
    for (const role of roles) roleHosts[role] = hosts.require(layout.hosts[role] as string);

    const failures: Array<{ role: string; step: string; message: string }> = [];
    const outputsDir = deployments.outputsDir(ref);

    const probeRole = async (role: string): Promise<void> => {
      const host = roleHosts[role] as HostRecord;
      let ctx: RunContext | undefined;
      try {
        ui.info(
          `预检 ${multi ? `[${role}] ` : ''}${host.username}@${host.address}:${host.sshPort} …`,
        );
        const session = await connect(await this.targetFor(host.id));
        this.rememberHostKey(host, session.hostKey, session.hostPublicKey);
        try {
          ctx = await this.buildContext({
            runId,
            role,
            scheme,
            state,
            plan,
            layout,
            roleHosts,
            session,
            secrets: {},
            revealer: new Redactor(),
            redactor,
            ui,
            recorder,
            outputsDir,
            roleLog,
            signal: opts.signal,
            connect,
          });
        } catch (err) {
          session.close();
          throw err;
        }
      } catch (err) {
        failures.push({
          role,
          step: 'connect',
          message: redactor.redact(err instanceof Error ? err.message : String(err)),
        });
        return;
      }
      const c = ctx;
      try {
        const list: Array<{ step: ResolvedStep; si: number }> = [];
        for (const [si, stage] of scheme.stages.entries()) {
          if (!stageRoles(stage, scheme, layout).includes(role)) continue;
          for (const step of stage.steps) {
            if (step.origin.id === 'common/probe') list.push({ step, si });
          }
        }
        const total = list.length;
        for (const [idx, { step, si }] of list.entries()) {
          if (opts.signal?.aborted) {
            failures.push({ role, step: step.key, message: '已中断' });
            return;
          }
          const stage = scheme.stages[si] as ResolvedStage;
          try {
            if (!evalWhen(c, stage.whenRaw) || !shouldRun(c, step)) continue;
          } catch (err) {
            failures.push({
              role,
              step: step.key,
              message: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          ui.stepStart(step, idx, total, role);
          const result = await runStep(c, step);
          ui.stepEnd(step, result, role);
          if (result.status === 'failed') {
            failures.push({
              role,
              step: step.key,
              message: result.error ? `${result.error.code}：${result.error.message}` : '步骤失败',
            });
            return;
          }
        }
      } catch (err) {
        failures.push({
          role,
          step: 'preflight',
          message: redactor.redact(err instanceof Error ? err.message : String(err)),
        });
      } finally {
        c.ssh.close();
      }
    };

    await Promise.all(roles.map(probeRole));
    recorder.text(`# end preflight failures=${failures.length}`);
    return { facts: state.facts, failures };
  }

  /** 每次都从主机库重新读取（运行中主机记录可能被改）。 */
  private async targetFor(hostId: string): Promise<SshTarget> {
    return sshTargetFor(this.deps.hosts.require(hostId), this.deps.vault);
  }

  private rememberHostKey(host: HostRecord, key: string, publicKey?: HostPublicKey): void {
    const patch: Partial<HostRecord> = {};
    if (!host.hostKey && key) patch.hostKey = key;
    // 主机公钥（写 known_hosts 用）：有就记下来
    if (publicKey?.base64 && !host.hostKeyBase64) {
      patch.hostKeyType = publicKey.type;
      patch.hostKeyBase64 = publicKey.base64;
    }
    if (Object.keys(patch).length) this.deps.hosts.upsert({ ...host, ...patch });
  }

  /** 失败立即写入状态和一条未解决的错题，返回错题 id。 */
  private markFailed(
    ctx: RunContext,
    step: ResolvedStep,
    failure: StepOutcome,
  ): string | undefined {
    ctx.state.steps[stateKey(ctx.role, step)] = {
      status: 'failed',
      at: new Date().toISOString(),
      errorCode: failure.error?.code,
    };
    this.deps.deployments.save(ctx.state);
    return this.recordIncident(ctx, step, failure);
  }

  /** 每次运行一把 agent 互斥锁 + 排错结果表（多角色同时失败时排错串行，后一个能复用前一个的错题） */
  private readonly agentLocks = new Map<string, Promise<unknown>>();
  private readonly recoveryLog = new Map<string, RecoveryEntry[]>();
  /** 本次运行里已判定为剧本缺陷的 (步骤, 错误码)：其他角色遇到同样的失败不再启动 agent */
  private readonly playbookBugs = new Map<string, RecoveryResult>();

  private takeRecoveries(runId: string): RecoveryEntry[] {
    const list = this.recoveryLog.get(runId) ?? [];
    this.recoveryLog.delete(runId);
    this.agentLocks.delete(runId);
    for (const k of this.playbookBugs.keys())
      if (k.startsWith(`${runId}|`)) this.playbookBugs.delete(k);
    return list;
  }

  private tryRecover(
    ctx: RunContext,
    step: ResolvedStep,
    failure: StepOutcome,
    incidentId: string | undefined,
  ) {
    const prev = this.agentLocks.get(ctx.runId) ?? Promise.resolve();
    const run = prev.then(async () => {
      // 排队等锁期间用户中断了：不再启动 agent
      if (ctx.signal?.aborted) return null;
      const code = failure.error?.code ?? 'E_UNKNOWN';
      // 通用错误码（未知 / 没有结果行 / 超时）可能是不同原因，不沿用
      const bugKey = GENERIC_ERROR_CODES.has(code) ? undefined : `${ctx.runId}|${step.key}|${code}`;
      const inheritedFrom = bugKey ? this.playbookBugs.get(bugKey) : undefined;
      const res = inheritedFrom ?? (await this.tryRecoverLocked(ctx, step, failure, incidentId));
      if (res) {
        if (bugKey && !inheritedFrom && res.category === 'playbook_bug' && !res.fixed) {
          this.playbookBugs.set(bugKey, res);
        }
        if (inheritedFrom) {
          ctx.ui.warn(
            `${roleTag(ctx)}同一步骤同样的失败已被判定为剧本缺陷，沿用该判定，不再启动排错 agent`,
          );
          // 签名不同时本角色是另一条错题：同样标成剧本缺陷
          if (incidentId) {
            const scrub = (s: string) => scrubForIncident(s, ctx.redactor);
            const updated = this.deps.incidents.update(incidentId, {
              resolved: false,
              category: 'playbook_bug',
              rootCause: scrub(inheritedFrom.rootCause ?? inheritedFrom.summary),
              ...(inheritedFrom.notes || inheritedFrom.userAction
                ? { notes: scrub((inheritedFrom.notes || inheritedFrom.userAction) as string) }
                : {}),
            });
            if (updated) {
              ctx.recorder.event({
                type: 'incident',
                role: ctx.role,
                id: updated.id,
                resolved: updated.resolved,
                category: updated.category,
              });
            }
          }
        }
        const list = this.recoveryLog.get(ctx.runId) ?? [];
        list.push({
          role: ctx.role,
          step: step.key,
          errorCode: code,
          verdict: recoveryVerdict(res),
          summary: scrubForIncident(res.rootCause ?? res.summary, ctx.redactor),
          ...(inheritedFrom ? { inherited: true } : {}),
        });
        this.recoveryLog.set(ctx.runId, list);
      }
      return res;
    });
    this.agentLocks.set(
      ctx.runId,
      run.catch(() => undefined),
    );
    return run;
  }

  private async tryRecoverLocked(
    ctx: RunContext,
    step: ResolvedStep,
    failure: StepOutcome,
    incidentId: string | undefined,
  ) {
    const runtime = await this.deps.agent();
    if (!runtime) {
      ctx.ui.warn(`${roleTag(ctx)}没有配置模型供应商，跳过自动排错（可用 \`provider add\` 配置）`);
      return null;
    }
    // 排错模型的 API Key 也要打码：agent 的输出会进日志和错题本
    for (const v of runtime.redactValues?.() ?? []) {
      addSecretValue(ctx.redactor, 'agentApiKey', v);
    }
    ctx.ui.info(`${roleTag(ctx)}步骤失败，启动排错 agent（${runtime.name}）…`);
    const known = this.deps.incidents.match(step.key, failure.error?.code ?? 'E_UNKNOWN');
    const res = await recoverStep(runtime, ctx, step, failure, known, { signal: ctx.signal });
    if (incidentId) {
      const scrub = (s: string) => scrubForIncident(s, ctx.redactor);
      const updated = this.deps.incidents.update(incidentId, {
        resolved: res.fixed,
        category: res.category,
        rootCause: res.rootCause
          ? scrub(res.rootCause)
          : res.fixed
            ? undefined
            : scrub(res.summary),
        fixCommands: res.fixed ? res.commands.map(scrub) : undefined,
        notes: res.notes ? scrub(res.notes) : res.userAction ? scrub(res.userAction) : undefined,
      });
      if (updated) {
        ctx.recorder.event({
          type: 'incident',
          role: ctx.role,
          id: updated.id,
          resolved: updated.resolved,
          category: updated.category,
        });
      }
    }
    if (res.fixed) ctx.ui.info(`${roleTag(ctx)}排错成功：${res.rootCause ?? res.summary}`);
    else if (res.category === 'playbook_bug') {
      ctx.ui.warn(`${roleTag(ctx)}agent 判断这是剧本缺陷，没有在服务器上做变通：${res.summary}`);
    }
    return res;
  }

  private recordIncident(
    ctx: RunContext,
    step: ResolvedStep,
    failure: StepOutcome,
  ): string | undefined {
    const scrub = (s: string) => scrubForIncident(s, ctx.redactor);
    const code = failure.error?.code ?? 'E_UNKNOWN';
    const message = failure.error?.message ?? '';
    // 失败前没有任何输出时，至少记录错误本身（问题 6）
    const symptom = failure.log.length ? failure.log.slice(-40).join('\n') : `${code}: ${message}`;
    try {
      const incident = this.deps.incidents.record({
        scheme: { id: ctx.scheme.def.id, version: ctx.scheme.def.version },
        step: { key: step.key, originVersion: step.origin.version },
        env: {
          osId: ctx.facts.os_id,
          osVersion: ctx.facts.os_version,
          arch: ctx.facts.arch,
          virt: ctx.facts.virt,
          provider: ctx.host.provider,
        },
        errorCode: code,
        errorMessage: scrub(message),
        symptom: scrub(symptom),
        resolved: false,
      });
      ctx.recorder.event({
        type: 'incident',
        role: ctx.role,
        id: incident.id,
        resolved: false,
      });
      return incident.id;
    } catch (err) {
      ctx.ui.warn(
        `${roleTag(ctx)}写入错题本失败：${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }
}
