import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import {
  allocatePorts,
  buildOverview,
  buildTree,
  type Conflict,
  type DeploymentState,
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
  type PlanStore,
  type PreflightFailure,
  type RunResult,
  refFor,
  runWizard,
  selectableSchemes,
  sshPortFor,
  validatePlan,
  type WizardContext,
} from '@vps-pilot/core';
import type { Command } from 'commander';
import pc from 'picocolors';
import { ensureCloudflareToken } from '../cloudflare.js';
import type { Env } from '../env.js';
import { renderOverview } from '../overview-render.js';
import { askConfirm } from '../prompts.js';
import { CliUi } from '../ui.js';
import { createWizardIO } from '../wizard.js';
import { abortOnSigint, printOutputs, printRunResult } from './deploy.js';

export interface PlanRunCliOptions {
  yes?: boolean;
  verbose?: boolean;
  /** --no-agent 时为 false */
  agent?: boolean;
  resume?: boolean;
  fresh?: boolean;
  from?: string;
  only?: string;
}

/** 部署计划的上次运行状态（纯函数）。 */
export function planStatusLabel(state: DeploymentState | null): string {
  if (!state) return '未运行';
  // 单机计划与 deploy 共用同一份状态，所以说明是“这台主机上”哪个方案的部署
  const where = `这台主机上（方案 ${state.planName}）`;
  if (state.completedAt) {
    return `${where}已完成（${state.completedAt.slice(0, 16).replace('T', ' ')}）`;
  }
  const failed = Object.values(state.steps).some((s) => s.status === 'failed');
  return `${where}${failed ? '失败，可续跑' : '未完成，可续跑'}`;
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
export function resolveNoAgent(
  opts: Pick<PlanRunCliOptions, 'agent'>,
  plan: Pick<Plan, 'options'>,
): boolean {
  return opts.agent === false || plan.options.agent === false;
}

/** 新计划名是否已被占用（按文件是否存在，而不只看能解析的计划）。 */
export function assertPlanNameFree(exists: boolean, name: string): void {
  if (exists) throw new Error(`已存在同名计划文件：${name}（不会覆盖，请换一个名字）`);
}

/**
 * 计划里缺失的随机端口：自动分配并写回计划文件（打印一行提示），返回补齐后的计划。
 * 用户已填的端口保留；没有缺失时不写文件。
 */
export function completePlanPorts(
  plans: Pick<PlanStore, 'save'>,
  plan: Plan,
  scheme: LoadedScheme,
  log: (message: string) => void = (m) => p.log.info(m),
  random?: (min: number, max: number) => number,
  /** 同主机同方案上次部署的 inputs：缺的端口先沿用它（已部署的机器不换端口） */
  previous?: Record<string, string>,
): Plan {
  const { plan: completed, allocated } = allocatePorts(plan, scheme, { random, previous });
  const names = Object.keys(allocated);
  if (!names.length) return plan;
  plans.save(completed);
  log(
    `计划里缺少端口，已补齐并写回计划文件（沿用上次部署的端口，没有则随机）：${names.map((n) => `${n}=${allocated[n]}`).join('、')}`,
  );
  return completed;
}

function loadPlanScheme(env: Env, plan: Plan) {
  const scheme = loadScheme(plan.scheme);
  const errors = validatePlan(plan, scheme, env.hosts);
  if (errors.length) {
    throw new Error(`部署计划不合法：\n${errors.map((e) => `- ${e}`).join('\n')}`);
  }
  return scheme;
}

function hostsById(env: Env, plan: Plan) {
  return Object.fromEntries(
    Object.values(plan.hosts).map((id) => [id, env.hosts.require(id)] as const),
  );
}

function makeOrchestrator(env: Env, ui: CliUi, noAgent: boolean): Orchestrator {
  return new Orchestrator({
    vault: env.vault,
    hosts: env.hosts,
    deployments: env.deployments,
    incidents: env.incidents,
    ui,
    agent: noAgent ? async () => null : () => env.agent(),
  });
}

/** 总览 → 确认 → 无人值守执行（new 与 plan run 共用）。 */
export async function executePlan(
  env: Env,
  plan: Plan,
  opts: PlanRunCliOptions,
  rerunCommand: string,
): Promise<void> {
  const scheme = loadPlanScheme(env, plan);
  // 开启 CDN 备用入口：执行前确认本机密钥库里有 Cloudflare API Token（没有就让用户输入）
  if (plan.features.cdn) await ensureCloudflareToken(env.vault);
  const previous = env.deployments.load(refFor(plan, scheme));
  const partial = Boolean(opts.from || opts.only);
  let resume = Boolean(opts.resume);
  if (!partial && !opts.resume && !opts.fresh && previous && !previous.completedAt) {
    resume =
      opts.yes ||
      (await askConfirm(
        `这台主机上（方案 ${previous.planName}）有一次未完成的部署（${previous.updatedAt}），从中断处继续？`,
        true,
      ));
  }

  const noAgent = resolveNoAgent(opts, plan);
  if (!noAgent && !env.providers.active()) {
    p.log.warn('没有配置模型供应商：步骤失败时不会自动排错。可以先用 `provider add` 配置。');
  }

  const ui = new CliUi(Boolean(opts.verbose), false);
  const orchestrator = makeOrchestrator(env, ui, noAgent);
  const abort = abortOnSigint();
  try {
    // 有不重装的机器：执行前先只读预检并检测冲突（续跑时本工具自己的部署不算冲突，见 deployedByUs）
    let conflicts: Conflict[] = [];
    let failures: PreflightFailure[] = [];
    if (needsPreflight(plan)) {
      p.log.info('这台机器不是刚重装的：先做只读的现状预检（不会改动机器）…');
      const pre = await orchestrator.preflight(plan, { signal: abort.signal });
      if (abort.signal.aborted) {
        p.log.warn('已中断');
        process.exitCode = 130;
        return;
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
    const overview: Overview = buildOverview(
      plan,
      scheme,
      hostsById(env, plan),
      conflicts,
      failures,
    );
    const range = opts.only
      ? `只执行 ${opts.only}`
      : opts.from
        ? `从 ${opts.from} 开始`
        : resume
          ? '从中断处继续'
          : '完整执行';
    p.note(renderOverview(overview), `部署总览：${plan.name}（${scheme.def.title}）· ${range}`);
    if (overview.blocking || isBlocked(conflicts, failures)) {
      process.exitCode = 1;
      return;
    }
    if (!opts.yes && !(await askConfirm('开始执行？执行期间不再逐步确认', true))) return;

    const result: RunResult = await orchestrator.run(plan, {
      resume,
      from: opts.from,
      only: opts.only,
      noAgent,
      signal: abort.signal,
    });
    await printRunResult(env, result, rerunCommand);
  } finally {
    abort.dispose();
  }
}

/** 向导 → 保存计划 → 总览 → 执行。 */
export async function newInteractive(env: Env, opts: PlanRunCliOptions = {}): Promise<void> {
  const ctx: WizardContext = {
    schemes: listSchemes().map((s) => loadScheme(s.id)),
    hosts: env.hosts.list(),
    hasProvider: Boolean(env.providers.active()),
    existingPlanNames: env.plans.names(),
    previousInputs: (hostId, schemeId) => env.deployments.load(hostId, schemeId)?.inputs,
    previousPlanInputs: (schemeId, hosts) => env.deployments.findPlanState(schemeId, hosts)?.inputs,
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
  if (!selectableSchemes(ctx).length) throw new Error('没有可用的方案');
  const plan = await runWizard(buildTree(ctx), createWizardIO(env), ctx);
  assertPlanNameFree(existsSync(env.plans.path(plan.name)), plan.name);
  env.plans.save(plan);
  p.log.success(`已保存部署计划：${pc.cyan(env.plans.path(plan.name))}`);
  await executePlan(env, plan, opts, `vps-pilot plan run ${plan.name}`);
}

export function registerPlanCommands(program: Command, getEnv: () => Promise<Env>): void {
  program
    .command('new')
    .description('新建部署（向导）：一步步选择 → 总览 → 确认一次 → 无人值守执行')
    .option(
      '-y, --yes',
      '只跳过总览确认“开始执行？”；agent 想执行需确认的命令时仍会询问（计划里 options.agentConfirm: false 可改为一律拒绝）',
    )
    .option('-v, --verbose', '显示步骤的完整输出')
    .action(async (o: PlanRunCliOptions) => {
      await newInteractive(await getEnv(), o);
    });

  const plan = program.command('plan').description('管理部署计划');

  plan
    .command('list')
    .description('列出部署计划')
    .action(async () => {
      const env = await getEnv();
      const plans = env.plans.list();
      if (!plans.length) {
        p.log.info('还没有部署计划。运行 `vps-pilot new` 新建。');
        return;
      }
      for (const pl of plans) {
        let status = '未知';
        try {
          status = planStatusLabel(env.deployments.load(refFor(pl, loadScheme(pl.scheme))));
        } catch {
          // 方案不存在等：显示未知
        }
        console.log(
          `${pc.bold(pl.name)}  ${pl.scheme}  ${Object.values(pl.hosts).join(', ')}  ${pc.dim(status)}`,
        );
      }
    });

  plan
    .command('show <name>')
    .description('显示计划内容与总览（不做预检）')
    .action(async (name: string) => {
      const env = await getEnv();
      const pl = env.plans.require(name);
      console.log(readFileSync(env.plans.path(name), 'utf8'));
      const scheme = loadPlanScheme(env, pl);
      p.note(renderOverview(buildOverview(pl, scheme, hostsById(env, pl))), `部署总览：${pl.name}`);
      // 已部署过：显示客户端配置（多节点逐条列出）
      const outputs = env.deployments.outputsDir(refFor(pl, scheme));
      if (existsSync(join(outputs, 'share-link.txt'))) await printOutputs(outputs);
    });

  plan
    .command('run <name>')
    .description('执行部署计划')
    .option(
      '-y, --yes',
      '只跳过总览确认“开始执行？”；agent 想执行需确认的命令时仍会询问（计划里 options.agentConfirm: false 可改为一律拒绝）',
    )
    .option('-v, --verbose', '显示步骤的完整输出')
    .option('--no-agent', '失败时不调用排错 agent（开发模式）')
    .option('--resume', '从中断处继续（不询问）')
    .option('--fresh', '重新开始（不询问）')
    .option('--from <step>', '从指定步骤开始（多主机用 角色:步骤）')
    .option('--only <step>', '只执行指定步骤（多主机用 角色:步骤）')
    .action(async (name: string, o: PlanRunCliOptions) => {
      const env = await getEnv();
      let pl = env.plans.require(name);
      const scheme = loadScheme(pl.scheme);
      pl = completePlanPorts(
        env.plans,
        pl,
        scheme,
        undefined,
        undefined,
        env.deployments.load(refFor(pl, scheme))?.inputs,
      );
      await executePlan(env, pl, o, `vps-pilot plan run ${name}`);
    });

  plan
    .command('remove <name>')
    .description('删除计划文件（不删除部署状态）')
    .option('-y, --yes', '不再确认')
    .action(async (name: string, o: { yes?: boolean }) => {
      const env = await getEnv();
      env.plans.require(name);
      if (!o.yes && !(await askConfirm(`删除部署计划 ${name}？（不会删除部署状态）`, false)))
        return;
      env.plans.remove(name);
      p.log.success(`已删除计划：${name}`);
    });
}
