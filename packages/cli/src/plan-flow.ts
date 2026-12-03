import { existsSync } from 'node:fs';
import {
  buildOverview,
  type Conflict,
  deployedByUs,
  detectConflicts,
  type LoadedScheme,
  listSchemes,
  loadScheme,
  Orchestrator,
  type Overview,
  otherSchemeConflicts,
  otherSchemesDeployed,
  type Plan,
  type PreflightFailure,
  sshPortFor,
  type Ui,
  validatePlan,
  type WizardContext,
} from '@vps-pilot/core';
import type { Env } from './env.js';

/**
 * CLI 与本地界面共用的“计划流程”：与终端无关的部分（向导上下文、预检 + 冲突检测 + 总览、构造编排器）。
 * 终端输出（clack）与确认交互留在各自的外壳里。
 */

/** reset 完成后清除这台主机的部署记录（凭据保留，重新部署时不变）。CLI 的 reset 与界面共用。 */
export function clearHostDeployments(
  env: Pick<Env, 'deployments'>,
  hostId: string,
  schemeIds: string[] = listSchemes().map((s) => s.id),
): void {
  for (const id of schemeIds) if (id !== 'reset') env.deployments.clear(hostId, id);
  env.deployments.resetHostInPlans(hostId);
}

/** 是否需要先做只读预检：只要有不重装的机器（含 resume / from / only）。 */
export function needsPreflight(plan: Pick<Plan, 'systemState'>): boolean {
  return Object.values(plan.systemState).includes('existing');
}

/** 是否阻塞执行：有 error 级冲突或预检失败。 */
export function isBlocked(
  conflicts: Pick<Conflict, 'severity'>[],
  failures: readonly unknown[],
): boolean {
  return failures.length > 0 || conflicts.some((c) => c.severity === 'error');
}

/** 是否不调用排错 agent：--no-agent 或计划里 options.agent === false。 */
export function resolveNoAgent(opts: { agent?: boolean }, plan: Pick<Plan, 'options'>): boolean {
  return opts.agent === false || plan.options.agent === false;
}

/** 新计划名是否已被占用（按文件是否存在，而不只看能解析的计划）。 */
export function assertPlanNameFree(exists: boolean, name: string): void {
  if (exists) throw new Error(`已存在同名计划文件：${name}（不会覆盖，请换一个名字）`);
}

/** 向导结束后保存计划（不覆盖同名文件）。 */
export function saveWizardPlan(env: Pick<Env, 'plans'>, plan: Plan): void {
  assertPlanNameFree(existsSync(env.plans.path(plan.name)), plan.name);
  env.plans.save(plan);
}

export function loadPlanScheme(
  env: Pick<Env, 'hosts'>,
  plan: Plan,
  playbooksRoot?: string,
): LoadedScheme {
  const scheme = loadScheme(plan.scheme, playbooksRoot);
  const errors = validatePlan(plan, scheme, env.hosts);
  if (errors.length) {
    throw new Error(`部署计划不合法：\n${errors.map((e) => `- ${e}`).join('\n')}`);
  }
  return scheme;
}

export function hostsById(env: Pick<Env, 'hosts'>, plan: Plan) {
  // 计划里的主机：hosts 的键 + 多出口方案里 exits[].host 指向的落地机
  const ids = new Set([...Object.values(plan.hosts), ...(plan.exits ?? []).map((e) => e.host)]);
  return Object.fromEntries([...ids].map((id) => [id, env.hosts.require(id)] as const));
}

export type OrchestratorExtra = Partial<
  Pick<ConstructorParameters<typeof Orchestrator>[0], 'connect' | 'playbooksRoot'>
>;

export function makeOrchestrator(
  env: Env,
  ui: Ui,
  noAgent: boolean,
  extra: OrchestratorExtra = {},
): Orchestrator {
  return new Orchestrator({
    vault: env.vault,
    hosts: env.hosts,
    deployments: env.deployments,
    incidents: env.incidents,
    ui,
    agent: noAgent ? async () => null : () => env.agent(),
    ...extra,
  });
}

/** 向导用的上下文（方案、主机、上次部署的端口等）。 */
export function wizardContextFor(env: Env, playbooksRoot?: string): WizardContext {
  return {
    schemes: listSchemes(playbooksRoot).map((s) => loadScheme(s.id, playbooksRoot)),
    hosts: env.hosts.list(),
    hasProvider: Boolean(env.providers.active()),
    existingPlanNames: env.plans.names(),
    previousInputs: (hostId, schemeId) => env.deployments.load(hostId, schemeId)?.inputs,
    previousPlanInputs: (schemeId, hosts) => env.deployments.findPlanState(schemeId, hosts)?.inputs,
    previousExitPorts: (schemeId, hosts) => {
      const st = env.deployments.findPlanState(schemeId, hosts);
      if (!st) return undefined;
      try {
        const exits = env.plans.load(st.planName)?.exits;
        return exits?.length
          ? Object.fromEntries(exits.map((e) => [e.id, e.relayPort]))
          : undefined;
      } catch {
        return undefined;
      }
    },
    previousSshPort: (hostId, schemeId) => {
      // 单机状态按“主机 + 方案”存放；多主机计划（中转 + 落地）的状态在 _plans/ 下，按包含该主机的计划查
      const state =
        env.deployments.load(hostId, schemeId) ??
        env.deployments
          .listPlanStates(schemeId)
          .find((st) => Object.values(st.hosts).includes(hostId));
      return state ? sshPortFor(state.security, hostId) : undefined;
    },
  };
}

export interface PlanPreparation {
  overview: Overview;
  conflicts: Conflict[];
  failures: PreflightFailure[];
  /** 预检途中被中断 */
  aborted: boolean;
  /** 有必须先解决的问题，不能执行 */
  blocked: boolean;
}

/**
 * 执行前的只读准备：有不重装的机器先预检并检测冲突（续跑时本工具自己的部署不算冲突），
 * 再合并“别的方案已部署”的本地冲突，生成总览。new / plan run 与界面共用。
 */
export async function preparePlanRun(
  env: Env,
  orchestrator: Orchestrator,
  plan: Plan,
  scheme: LoadedScheme,
  signal?: AbortSignal,
  hooks: { onPreflight?: () => void } = {},
): Promise<PlanPreparation> {
  let conflicts: Conflict[] = [];
  let failures: PreflightFailure[] = [];
  if (needsPreflight(plan)) {
    hooks.onPreflight?.();
    const pre = await orchestrator.preflight(plan, { signal });
    if (signal?.aborted) {
      const overview = buildOverview(plan, scheme, hostsById(env, plan));
      return { overview, conflicts, failures, aborted: true, blocked: true };
    }
    failures = pre.failures;
    conflicts = detectConflicts(plan, scheme, pre.facts, {
      deployedByUs: deployedByUs(plan, scheme, env.deployments),
    });
  }
  // 主机上已有别的方案的部署记录：不依赖预检，本地记录就能判断（先 reset 再部署）
  conflicts = [
    ...otherSchemeConflicts(plan, scheme, otherSchemesDeployed(plan, scheme, env.deployments)),
    ...conflicts,
  ];
  const overview = buildOverview(plan, scheme, hostsById(env, plan), conflicts, failures);
  return {
    overview,
    conflicts,
    failures,
    aborted: false,
    blocked: overview.blocking || isBlocked(conflicts, failures),
  };
}
