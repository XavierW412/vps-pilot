import type { Conflict } from '../plan/conflicts.js';
import { type Plan, securityTemplateValues } from '../plan/types.js';
import { resolveInputs } from '../playbook/inputs.js';
import { isTruthy, resolveTemplate, type TemplateContext } from '../playbook/template.js';
import type { LoadedScheme, ResolvedStage, ResolvedStep, Risk } from '../playbook/types.js';
import type { HostRecord } from '../store/hosts.js';

export const DEFAULT_STEP_SEC = 30;

export interface OverviewStep {
  key: string;
  title: string;
  risk: Risk;
  /** dangerous 步骤：有自动回滚保护 */
  protected: boolean;
  /** 条件引用了运行时才知道的事实，这里无法确定是否执行（按“可能执行”保留） */
  maybe: boolean;
}

export interface PreflightFailure {
  role: string;
  step: string;
  message: string;
}

export interface Overview {
  hosts: Array<{
    role: string;
    hostId: string;
    address: string;
    systemState: 'fresh' | 'existing';
    steps: OverviewStep[];
    estimateSec: number;
  }>;
  /** 需要用户自己做的事 */
  userActions: string[];
  conflicts: Conflict[];
  /** 预检（现状盘点）失败的主机：无法确认现状 */
  preflightFailures: PreflightFailure[];
  /** 总计：stage 之间相加，同一 stage 内各角色取最大 */
  estimateSec: number;
  /** 有 error 级冲突或预检失败 */
  blocking: boolean;
}

/** 与引擎一致：on: local 的 stage 在第一个角色的主机上执行。 */
function stageRoles(stage: ResolvedStage, scheme: LoadedScheme): string[] {
  return stage.on === 'local' ? [scheme.def.hosts[0] as string] : stage.on;
}

type Verdict = 'yes' | 'no' | 'maybe';

function evalStatic(whenRaw: string | undefined, ctx: TemplateContext): Verdict {
  if (whenRaw === undefined) return 'yes';
  try {
    return isTruthy(resolveTemplate(whenRaw, ctx)) ? 'yes' : 'no';
  } catch {
    // 引用了 facts 等运行时才有的值：视为可能执行
    return 'maybe';
  }
}

function both(a: Verdict, b: Verdict): Verdict {
  if (a === 'no' || b === 'no') return 'no';
  return a === 'maybe' || b === 'maybe' ? 'maybe' : 'yes';
}

/** 总览页数据：每台主机要做什么、有风险的步骤、需要你自己做的事、预计时间。 */
export function buildOverview(
  plan: Plan,
  scheme: LoadedScheme,
  /** 主机 id → 主机记录 */
  hosts: Record<string, HostRecord>,
  conflicts: Conflict[] = [],
  preflightFailures: PreflightFailure[] = [],
): Overview {
  const roles = scheme.def.hosts;
  let inputs: Record<string, string>;
  try {
    inputs = resolveInputs(scheme, plan.inputs);
  } catch {
    inputs = { ...plan.inputs };
  }
  const hostInfo = (role: string): Record<string, string> => {
    const h = hosts[plan.hosts[role] as string];
    return h
      ? { id: h.id, address: h.address, sshPort: String(h.sshPort), username: h.username }
      : {};
  };
  const tctx = (role: string): TemplateContext => ({
    inputs,
    facts: {},
    lock: scheme.lock,
    host: hostInfo(role),
    hosts: Object.fromEntries(roles.map((r) => [r, hostInfo(r)])),
    roles,
    roleFacts: {},
    security: securityTemplateValues(plan.security),
  });

  const perRole: Record<string, { steps: OverviewStep[]; estimateSec: number }> =
    Object.fromEntries(roles.map((r) => [r, { steps: [], estimateSec: 0 }]));
  let total = 0;
  for (const stage of scheme.stages) {
    let stageMax = 0;
    for (const role of stageRoles(stage, scheme)) {
      const ctx = tctx(role);
      const stageVerdict = evalStatic(stage.whenRaw, ctx);
      if (stageVerdict === 'no') continue;
      let roleSec = 0;
      for (const step of stage.steps) {
        const v = both(stageVerdict, evalStatic(step.whenRaw, ctx));
        if (v === 'no') continue;
        const entry = perRole[role] as { steps: OverviewStep[]; estimateSec: number };
        entry.steps.push(toOverviewStep(step, v === 'maybe'));
        const sec = step.estimateSec ?? DEFAULT_STEP_SEC;
        entry.estimateSec += sec;
        roleSec += sec;
      }
      stageMax = Math.max(stageMax, roleSec);
    }
    total += stageMax;
  }

  const userActions: string[] = [];
  if (plan.security.sshPort !== 22) {
    userActions.push(
      `在云厂商安全组放行 TCP ${plan.security.sshPort}（部署到改端口这一步时会检查）`,
    );
    userActions.push(
      `部署完成后 SSH 登录请使用新端口 ${plan.security.sshPort}（ssh -p ${plan.security.sshPort} ...）`,
    );
  }
  const hostIds = roles.map((r) => plan.hosts[r] as string);
  if (plan.security.disablePassword) {
    for (const id of hostIds) {
      userActions.push(`部署后密码登录会关闭；自己登录请先运行 vps-pilot host export-key ${id}`);
    }
  }
  if (hostIds.some((id) => plan.systemState[id] === 'existing')) {
    userActions.push('已做加强备份；reset 只撤销本工具的改动');
  }

  return {
    hosts: roles.map((role) => {
      const hostId = plan.hosts[role] as string;
      const entry = perRole[role] as { steps: OverviewStep[]; estimateSec: number };
      return {
        role,
        hostId,
        address: hosts[hostId]?.address ?? '',
        systemState: plan.systemState[hostId] ?? 'fresh',
        steps: entry.steps,
        estimateSec: entry.estimateSec,
      };
    }),
    userActions,
    conflicts,
    preflightFailures,
    estimateSec: total,
    blocking: conflicts.some((c) => c.severity === 'error') || preflightFailures.length > 0,
  };
}

function toOverviewStep(step: ResolvedStep, maybe: boolean): OverviewStep {
  return {
    key: step.key,
    title: step.title,
    risk: step.risk,
    protected: step.risk === 'dangerous',
    maybe,
  };
}
