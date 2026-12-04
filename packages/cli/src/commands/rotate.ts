/**
 * `vps-pilot rotate`：原地轮换已部署节点的凭据（怀疑泄露时用）。
 *
 * 流程：算清楚要轮换什么 → 生成新凭据写进本地密钥库 → 重跑受影响的远端步骤 →
 * 重新导出客户端配置 → 重建交付包并同步订阅。任一步失败就回滚对应的本地凭据。
 */
import * as p from '@clack/prompts';
import {
  applyRotation,
  type DeploymentRef,
  type DeploymentState,
  type LoadedScheme,
  layoutFor,
  loadScheme,
  type Orchestrator,
  type Plan,
  parseRotateKinds,
  planRotation,
  ROTATE_KINDS,
  type RotateKind,
  type RotationAction,
  refFor,
} from '@vps-pilot/core';
import { type Command, InvalidArgumentError } from 'commander';
import pc from 'picocolors';
import { buildBundleForState } from '../delivery.js';
import type { Env } from '../env.js';
import { makeOrchestrator } from '../plan-flow.js';
import { askConfirm } from '../prompts.js';
import { CliUi } from '../ui.js';
import { autoSyncSubscription } from './sub.js';

/** 轮换的目标：计划（多主机）或单机部署。 */
export interface RotateTarget {
  /** 找到计划时是计划本身；单机部署时是从部署状态还原出来的等价计划 */
  plan: Plan;
  scheme: LoadedScheme;
  ref: DeploymentRef;
  state: DeploymentState;
  /** 单机部署时的主机 id（计划路径为 undefined） */
  hostId?: string;
}

export interface RotateCliOptions {
  /** --only reality,hy2,cdn,panel */
  only?: string;
  /** --include-panel：连面板凭据一起轮换 */
  includePanel?: boolean;
  yes?: boolean;
  verbose?: boolean;
}

/** 单机部署：从部署状态还原一个等价的计划（只有部署时才用得上）。 */
export function planFromState(state: DeploymentState, hostId: string): Plan {
  return {
    schemaVersion: 2,
    name: state.planName,
    topology: 'single',
    scheme: state.schemeId,
    hosts: { main: hostId },
    systemState: { [hostId]: 'fresh' },
    security: state.security,
    features: { cdn: false, relayOwnNode: false },
    inputs: state.inputs,
    options: { agent: false, agentConfirm: true },
  };
}

/**
 * 找轮换目标：先按计划名，再按主机名（与 `vps-pilot show` 的查找顺序一致）。
 */
export function resolveRotateTarget(env: Env, name: string): RotateTarget {
  let plan: Plan | undefined;
  try {
    plan = env.plans.load(name) ?? undefined;
  } catch {
    plan = undefined;
  }
  if (plan) {
    const scheme = loadScheme(plan.scheme);
    const ref = refFor(plan, scheme);
    const state = env.deployments.load(ref);
    if (!state) {
      throw new Error(`计划 ${name} 还没有部署记录，先运行：vps-pilot plan run ${name}`);
    }
    return { plan, scheme, ref, state };
  }
  const host = env.hosts.get(name);
  if (!host) {
    throw new Error(`找不到名为 ${name} 的计划或主机（用 vps-pilot plan list / host list 查看）`);
  }
  const state = env.deployments.load(host.id, 'single-3xui');
  if (!state) {
    throw new Error(`主机 ${host.id} 上没有 single-3xui 的部署记录，先部署再用 rotate`);
  }
  const scheme = loadScheme(state.schemeId);
  // 单主机计划的状态也按主机存：找到那个计划才能拿到准确的 features（例如 CDN 备用入口）
  const owner = env.plans.list().find((pl) => {
    try {
      const s = loadScheme(pl.scheme);
      if (s.def.id !== state.schemeId) return false;
      const ref = refFor(pl, s);
      return 'hostId' in ref && ref.hostId === host.id;
    } catch {
      return false;
    }
  });
  if (owner) {
    const ownerScheme = loadScheme(owner.scheme);
    const ref = refFor(owner, ownerScheme);
    const ownerState = env.deployments.load(ref);
    if (ownerState) {
      return { plan: owner, scheme: ownerScheme, ref, state: ownerState };
    }
  }
  // 没有计划文件：只能用部署状态还原一个计划（features 只能按状态推断）
  if (hasCdnStep(state)) {
    throw new Error(
      `主机 ${host.id} 的部署开了 CDN 备用入口，但没找到对应的计划文件（域名等配置在计划里）：` +
        '请用计划名调用 rotate，或先恢复计划文件',
    );
  }
  return {
    plan: planFromState(state, host.id),
    scheme,
    ref: { hostId: host.id, schemeId: state.schemeId },
    state,
    hostId: host.id,
  };
}

/** 部署状态里有没有跑过 CDN 入站（说明这台机器开了 CDN 备用入口）。 */
export function hasCdnStep(state: DeploymentState): boolean {
  return Object.entries(state.steps).some(
    ([key, s]) => key.endsWith('/add-cdn-inbound') && s.status === 'ok',
  );
}

/** 要轮换哪些凭据：--only 指定的就是凭据种类；没指定时轮换节点凭据（面板要显式要求）。 */
export function rotateKinds(opts: RotateCliOptions): RotateKind[] {
  if (opts.only) {
    const kinds = parseRotateKinds(opts.only);
    if (opts.includePanel && !kinds.includes('panel')) kinds.push('panel');
    return kinds;
  }
  const kinds: RotateKind[] = ['reality', 'hy2', 'cdn'];
  if (opts.includePanel) kinds.push('panel');
  return kinds;
}

/** 导出步骤所在的角色（导出是本地步骤，角色由剧本决定）。 */
export function exportRoleOf(scheme: LoadedScheme): string | undefined {
  for (const stage of scheme.stages) {
    if (!stage.steps.some((s) => s.localAction === 'export-reality')) continue;
    return stage.on === 'local' ? scheme.def.hosts[0] : (stage.on[0] as string);
  }
  return undefined;
}

const KIND_LABEL: Record<RotateKind, string> = {
  reality: 'Reality（UUID / 密钥对 / short id）',
  hy2: 'Hysteria2 密码',
  cdn: 'CDN 入口（UUID / 路径）',
  panel: '面板密码',
};

/** 一条动作的中文描述（给用户看的清单）。 */
export function describeAction(a: RotationAction): string {
  return `${a.role}（${a.hostId}）：${KIND_LABEL[a.kind]}`;
}

/** 凭据名字的中文说明（回滚提示里用）。 */
const SECRET_LABEL: Record<string, string> = {
  clientUuid: '客户端 UUID',
  realityPrivateKey: 'Reality 私钥',
  realityPublicKey: 'Reality 公钥',
  realityShortId: 'Reality short id',
  hy2Password: 'Hysteria2 密码',
  cdnClientUuid: 'CDN 入口 UUID',
  cdnPath: 'CDN 入口路径',
  panelPassword: '面板密码',
};

export function describeSecrets(names: readonly string[]): string {
  return names.map((n) => SECRET_LABEL[n] ?? n).join('、');
}

export async function rotateInteractive(
  env: Env,
  name: string,
  opts: RotateCliOptions,
  /** 测试注入用：默认用真实的编排器 */
  deps: { orchestrator?: Orchestrator } = {},
): Promise<void> {
  const target = resolveRotateTarget(env, name);
  const kinds = rotateKinds(opts);
  const layout = layoutFor(target.plan);
  const actions = planRotation({
    roles: layout.roles,
    hosts: layout.hosts,
    steps: target.state.steps,
    kinds,
  });
  if (!actions.length) {
    throw new Error(`这个目标没有可轮换的凭据（已启用的凭据里没有 ${kinds.join('、')}）`);
  }
  p.note(
    [
      ...actions.map((a) => `  ${describeAction(a)}`),
      '',
      pc.dim('轮换后旧凭据立即失效，客户端需要重新导入新的配置。'),
    ].join('\n'),
    `将要轮换：${name}`,
  );
  if (!opts.yes && !(await askConfirm('确认轮换这些凭据？', false))) return;

  const ui = new CliUi(Boolean(opts.verbose), true);
  // 凭据轮换不调用排错 agent：失败时明确告诉用户哪一步没切换成功，由用户决定重试哪一类
  const orchestrator = deps.orchestrator ?? makeOrchestrator(env, ui, true);

  const runStep = async (selector: string, extra?: { extraSecrets?: Record<string, string> }) => {
    const stepParams = { 'panel-lockdown': { forceCredentialReset: 'true' } };
    if (target.hostId) {
      const r = await orchestrator.deploy({
        hostId: target.hostId,
        schemeId: target.scheme.def.id,
        inputs: target.state.inputs,
        security: target.state.security,
        only: selector,
        stepParams,
        extraSecrets: extra?.extraSecrets,
        noAgent: true,
      });
      return { ok: r.ok, message: r.message ?? r.failure?.error?.message };
    }
    const r = await orchestrator.run(target.plan, {
      only: selector,
      stepParams,
      extraSecrets: extra?.extraSecrets,
      noAgent: true,
    });
    return { ok: r.ok, message: r.message ?? r.failure?.error?.message };
  };

  const result = await applyRotation({
    vault: env.vault,
    scheme: target.scheme,
    actions,
    stepParams: { 'panel-lockdown': { forceCredentialReset: 'true' } },
    runner: {
      run: async (selector, opts) => {
        p.log.info(
          `轮换 ${describeAction(actions.find((a) => `${a.role}:${a.stepId}` === selector) as RotationAction)}`,
        );
        return runStep(selector, { extraSecrets: opts.extraSecrets });
      },
    },
  });

  if (!result.ok) {
    const failed = result.failed as RotationAction;
    p.log.error(`轮换失败：${result.message ?? '步骤失败'}`);
    if (result.done.length) {
      p.log.warn(
        `已切换成功（远端与本地密钥库都是新凭据）：${result.done.map(describeAction).join('；')}`,
      );
      p.log.info('重新导出客户端配置：vps-pilot show --export <目录>');
    }
    p.log.info(
      `修好后可以只重试这一类：${pc.cyan(`vps-pilot rotate ${name} --only ${failed.kind}`)}`,
    );
    process.exitCode = 1;
    return;
  }

  // 部署状态恢复成“已完成”（只跑部分步骤不会自动补 completedAt）
  const restoreCompleted = () => {
    const s = env.deployments.load(target.ref);
    if (!s) return;
    s.completedAt = target.state.completedAt ?? new Date().toISOString();
    env.deployments.save(s);
  };

  // 重新导出客户端配置（新的凭据要进客户端配置）
  const exportRole = exportRoleOf(target.scheme);
  if (exportRole) {
    p.log.info('重新导出客户端配置');
    const exported = await runStep(`${exportRole}:export`);
    restoreCompleted();
    if (!exported.ok) {
      p.log.error(`导出失败：${exported.message ?? '未知原因'}`);
      p.log.warn('远端凭据已经切换，但本地客户端配置还是旧的');
      process.exitCode = 1;
      return;
    }
  } else {
    restoreCompleted();
  }

  // 重建交付包并同步订阅
  const outputsDir = env.deployments.outputsDir(target.ref);
  try {
    const bundle = await buildBundleForState(
      env,
      env.deployments.load(target.ref) ?? target.state,
      {
        outputsDir,
      },
    );
    p.log.info(`交付包：${pc.cyan(bundle.dir)}`);
  } catch (e) {
    p.log.warn(`交付包没有重新生成：${e instanceof Error ? e.message : String(e)}`);
  }
  const targetKey = target.hostId ? `host:${target.hostId}` : `plan:${target.plan.name}`;
  await autoSyncSubscription(env, targetKey, {
    outputsDir,
    hostIds: Object.values(layout.hosts),
    kind: target.hostId ? 'host' : 'plan',
  });

  p.log.success('凭据轮换完成');
  for (const a of result.done) {
    p.log.info(`  ${describeAction(a)}：${describeSecrets(a.secretNames)}`);
  }
  p.log.info('客户端需要重新导入新的配置（分享链接 / 订阅都已更新）');
}

export function registerRotateCommand(program: Command, getEnv: () => Promise<Env>): void {
  program
    .command('rotate <目标>')
    .description('轮换已部署节点的凭据（计划名或主机名）：Reality / Hysteria2 / CDN / 面板')
    .option('--only <种类>', `只轮换指定种类（${ROTATE_KINDS.join('、')}，逗号分隔）`)
    .option('--include-panel', '连面板密码一起轮换')
    .option('-y, --yes', '不再确认')
    .option('-v, --verbose', '显示步骤的完整输出')
    .action(async (name: string, o: RotateCliOptions) => {
      if (o.only !== undefined) {
        // 提前校验参数，别等到连上机器才报错
        try {
          parseRotateKinds(o.only);
        } catch (e) {
          throw new InvalidArgumentError(e instanceof Error ? e.message : String(e));
        }
      }
      await rotateInteractive(await getEnv(), name, o);
    });
}
