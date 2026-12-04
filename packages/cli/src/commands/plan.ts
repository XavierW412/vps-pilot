import { readFileSync } from 'node:fs';
import * as p from '@clack/prompts';
import {
  allocatePorts,
  buildOverview,
  buildTree,
  type DeploymentState,
  type LoadedScheme,
  loadScheme,
  type Plan,
  type PlanStore,
  planHostIds,
  type RunResult,
  refFor,
  runWizard,
  selectableSchemes,
  targetKeyForOutputs,
} from '@vps-pilot/core';
import type { Command } from 'commander';
import pc from 'picocolors';
import { ensureCloudflareToken } from '../cloudflare.js';
import type { Env } from '../env.js';
import { renderOverview } from '../overview-render.js';
import {
  assertPlanNameFree,
  hostsById,
  isBlocked,
  loadPlanScheme,
  makeOrchestrator,
  needsPreflight,
  preparePlanRun,
  resolveNoAgent,
  saveWizardPlan,
  wizardContextFor,
} from '../plan-flow.js';
import { askConfirm } from '../prompts.js';
import { CliUi } from '../ui.js';
import { createWizardIO } from '../wizard.js';
import { abortOnSigint, hasOutputs, printOutputs, printRunResult } from './deploy.js';
import { autoSyncSubscription } from './sub.js';

export { assertPlanNameFree, isBlocked, needsPreflight, resolveNoAgent };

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
    const prep = await preparePlanRun(env, orchestrator, plan, scheme, abort.signal, {
      onPreflight: () => p.log.info('这台机器不是刚重装的：先做只读的现状预检（不会改动机器）…'),
    });
    if (prep.aborted) {
      p.log.warn('已中断');
      process.exitCode = 130;
      return;
    }
    const { overview } = prep;
    const range = opts.only
      ? `只执行 ${opts.only}`
      : opts.from
        ? `从 ${opts.from} 开始`
        : resume
          ? '从中断处继续'
          : '完整执行';
    p.note(renderOverview(overview), `部署总览：${plan.name}（${scheme.def.title}）· ${range}`);
    if (prep.blocked) {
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
    // 部署成功后自动把最新配置推送到 Cloudflare 订阅（没初始化过订阅时静默跳过；失败只告警）
    if (result.ok) {
      const targetKey = targetKeyForOutputs(env.dir, result.outputsDir) ?? `plan:${plan.name}`;
      await autoSyncSubscription(env, targetKey, {
        outputsDir: result.outputsDir,
        hostIds: planHostIds(plan),
        kind: 'plan',
      });
    }
  } finally {
    abort.dispose();
  }
}

/** 向导 → 保存计划 → 总览 → 执行。 */
export async function newInteractive(env: Env, opts: PlanRunCliOptions = {}): Promise<void> {
  const ctx = wizardContextFor(env);
  if (!selectableSchemes(ctx).length) throw new Error('没有可用的方案');
  const plan = await runWizard(buildTree(ctx), createWizardIO(env), ctx);
  saveWizardPlan(env, plan);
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
          `${pc.bold(pl.name)}  ${pl.scheme}  ${planHostIds(pl).join(', ')}  ${pc.dim(status)}`,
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
      if (hasOutputs(outputs)) await printOutputs(outputs);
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
