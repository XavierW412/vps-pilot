import { composeScript } from '../playbook/compose.js';
import { OutputParser, type StepOutcome } from '../playbook/output.js';
import { isTruthy, resolveTemplate, type TemplateContext } from '../playbook/template.js';
import type { ResolvedStep } from '../playbook/types.js';
import { type ExecResult, SshDisconnectedError } from '../ssh/client.js';
import type { HostRecord } from '../store/hosts.js';
import { failed, type LocalAction, type RunContext, type SchemeHooks } from './context.js';

const localActions = new Map<string, LocalAction>();
const schemeHooks = new Map<string, SchemeHooks>();

export function registerLocalAction(name: string, action: LocalAction): void {
  localActions.set(name, action);
}

export function registerSchemeHooks(schemeId: string, hooks: SchemeHooks): void {
  schemeHooks.set(schemeId, hooks);
}

function hostFields(h: HostRecord): Record<string, string> {
  return { id: h.id, address: h.address, sshPort: String(h.sshPort), username: h.username };
}

/**
 * 当前出口（落地机）的模板属性：id、host、address、relayPort、direct、cdn。
 * 步骤自己带 exitRole（forEach 阶段）就用它，否则用当前角色的出口。
 */
function exitFields(ctx: RunContext, exitRole?: string): Record<string, string> | undefined {
  const exits = ctx.exits ?? [];
  if (!exits.length) return undefined;
  const role = exitRole ?? ctx.role;
  const found = exits.find((e) => e.role === role);
  if (!found) return undefined;
  const host = ctx.roleHosts[found.role];
  return {
    id: found.spec.id,
    role: found.role,
    host: found.spec.host,
    address: host?.address ?? '',
    relayPort: found.spec.relayPort,
    direct: found.spec.direct,
    cdn: found.spec.cdn,
    hy2HopRange: found.spec.hy2HopRange ?? '',
  };
}

function templateCtx(ctx: RunContext, step?: ResolvedStep): TemplateContext {
  return {
    inputs: ctx.state.inputs,
    facts: ctx.facts,
    lock: ctx.scheme.lock,
    host: hostFields(ctx.host),
    hosts: Object.fromEntries(Object.entries(ctx.roleHosts).map(([r, h]) => [r, hostFields(h)])),
    roles: Object.keys(ctx.roleHosts),
    roleFacts: ctx.state.facts,
    security: ctx.security,
    features: ctx.features,
    exit: exitFields(ctx, step?.exitRole),
    plan: { exits: ctx.exitList ?? '', hy2HopRange: ctx.planHy2HopRange ?? '' },
  };
}

/** 求值 when 条件（步骤或阶段的）；undefined 视为真。 */
export function evalWhen(
  ctx: RunContext,
  whenRaw: string | undefined,
  step?: ResolvedStep,
): boolean {
  return whenRaw === undefined || isTruthy(resolveTemplate(whenRaw, templateCtx(ctx, step)));
}

export function resolveWith(ctx: RunContext, step: ResolvedStep): Record<string, string> {
  const tctx = templateCtx(ctx, step);
  const out = Object.fromEntries(
    Object.entries(step.withRaw).map(([k, v]) => [k, resolveTemplate(v, tctx)]),
  );
  // 运行时的额外参数（凭据轮换等）：按步骤 key 精确匹配，或按 “/步骤名” 后缀匹配
  for (const [key, params] of Object.entries(ctx.stepParams ?? {})) {
    if (key !== step.key && !step.key.endsWith(`/${key}`)) continue;
    Object.assign(out, params);
  }
  return out;
}

export function shouldRun(ctx: RunContext, step: ResolvedStep): boolean {
  return evalWhen(ctx, step.whenRaw, step);
}

function remoteShell(ctx: RunContext): string {
  return ctx.isRoot ? 'bash -s' : 'sudo -n bash -s';
}

/** 执行一个步骤（远程或本地），返回结果并把事实合并进部署状态。 */
export async function runStep(
  ctx: RunContext,
  step: ResolvedStep,
  mode: 'run' | 'verify' = 'run',
): Promise<StepOutcome> {
  let withParams: Record<string, string>;
  try {
    withParams = resolveWith(ctx, step);
  } catch (err) {
    return failed('E_TEMPLATE', err instanceof Error ? err.message : String(err));
  }

  let result: StepOutcome;
  if (step.kind === 'local') {
    const action = step.localAction ? localActions.get(step.localAction) : undefined;
    if (!action) return failed('E_LOCAL_ACTION_MISSING', `未注册的本地动作：${step.localAction}`);
    try {
      result = await action(ctx, step, withParams);
    } catch (err) {
      result = failed('E_LOCAL_ACTION', err instanceof Error ? err.message : String(err));
    }
  } else {
    // 钩子按步骤来源方案查找（复用其他方案的步骤时用它自己的钩子）。
    // 传给钩子的上下文去掉 secretsByRole：远程脚本的密钥只可能来自本角色
    const hooks = schemeHooks.get(step.origin.id);
    const secrets = {
      ...ctx.secrets,
      ...(hooks?.extraSecrets?.({ ...ctx, secretsByRole: undefined }, withParams, step) ?? {}),
    };
    const script = composeScript(
      step,
      {
        stepKey: step.key,
        runId: ctx.runId,
        mode,
        inputs: ctx.state.inputs,
        facts: ctx.facts,
        withParams,
        secrets,
      },
      ctx.facts.os_family,
    );
    const parser = new OutputParser((line) => {
      const safe = ctx.redactor.redact(line);
      ctx.log(`[${step.key}] ${safe}`);
      ctx.ui.stepLog(step, safe, ctx.role);
    });
    let res: ExecResult;
    try {
      const ssh = await ctx.ensureConnected(60);
      res = await ssh.exec(remoteShell(ctx), {
        stdin: script,
        timeoutMs: step.timeoutSec * 1000,
        onStdout: (s) => parser.push(s),
        onStderr: (s) => parser.push(s),
      });
    } catch (err) {
      if (!(err instanceof SshDisconnectedError)) throw err;
      res = { code: null, stdout: '', stderr: '', disconnected: true };
    }
    result = parser.finish(res.code);
    if (res.disconnected) {
      result.error = {
        code: 'E_SSH_DISCONNECTED',
        message: '执行过程中 SSH 连接断开（步骤可能已部分执行）',
      };
    } else if (res.code !== 0 && /sudo: a password is required/.test(res.stderr)) {
      result.error = {
        code: 'E_SUDO_PASSWORD',
        message: '该用户执行 sudo 需要密码。目前只支持 root 或免密 sudo 的用户',
      };
    }
  }

  // 脱敏：结果里的文本也可能回显密钥
  result.log = result.log.map((l) => ctx.redactor.redact(l));
  result.warnings = result.warnings.map((w) => ctx.redactor.redact(w));
  if (result.error) result.error.message = ctx.redactor.redact(result.error.message);
  Object.assign(ctx.facts, result.facts);
  return result;
}

/**
 * 在 VPS 上执行一条临时命令（排错 agent 用）。stdout 和 stderr 合并，stdin 关闭。
 * 调用方负责：安全检查、还原占位符、脱敏输出。
 */
export async function execAdhoc(
  ctx: RunContext,
  command: string,
  timeoutSec: number,
): Promise<{ code: number | null; output: string }> {
  const script = [
    'export LC_ALL=C DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a',
    '{',
    command,
    '} </dev/null 2>&1',
    '',
  ].join('\n');
  const ssh = await ctx.ensureConnected(30);
  const res = await ssh.exec(remoteShell(ctx), { stdin: script, timeoutMs: timeoutSec * 1000 });
  if (res.disconnected) throw new SshDisconnectedError('命令执行过程中断开');
  return { code: res.code, output: res.stdout + res.stderr };
}
