import {
  LEGACY_SECURITY,
  listSchemes,
  loadScheme,
  type Plan,
  planHostIds,
  type RunResult,
  refFor,
  type SchemeDef,
  syncSubscriptionAfterDeploy,
  targetKeyForOutputs,
} from '@vps-pilot/core';
import { ensureCloudflareToken } from '../cloudflare.js';
import { hasOutputs } from '../commands/deploy.js';
import { completePlanPorts } from '../commands/plan.js';
import { buildBundleForState } from '../delivery.js';
import {
  clearHostDeployments,
  loadPlanScheme,
  makeOrchestrator,
  preparePlanRun,
  resolveNoAgent,
} from '../plan-flow.js';
import type { RunMode, RunSession, UiEventBody } from './runs.js';
import type { UiDeps } from './types.js';
import { WebUi, webStepKey } from './web-ui.js';

export type RunAction = RunMode;
export const RUN_ACTIONS: readonly RunAction[] = ['deploy', 'resume', 'reset'];

type RunEnd = Extract<UiEventBody, { t: 'run_end' }>;

/** 把编排器的运行结果转成 run_end 事件（已脱敏的文本）。 */
export function runEndOf(result: RunResult, redact: (s: string) => string, mode?: RunMode): RunEnd {
  const completed = Boolean(result.state.completedAt) && result.state.schemeId !== 'reset';
  return {
    t: 'run_end',
    ...(mode ? { mode } : {}),
    ok: result.ok,
    ...(result.message ? { message: redact(result.message) } : {}),
    ...(result.aborted ? { message: '已中止（进度已保存，可以续跑）' } : {}),
    ...(result.failedRole ? { failedRole: result.failedRole } : {}),
    ...(result.failedStep ? { failedStep: webStepKey(result.failedStep) } : {}),
    ...(result.userAction ? { userAction: redact(result.userAction) } : {}),
    ...(result.recoveries?.length
      ? {
          recoveries: result.recoveries.map((r) => ({
            role: r.role,
            step: r.step,
            verdict: r.verdict,
            summary: redact(r.summary),
            ...(r.inherited ? { inherited: true } : {}),
          })),
        }
      : {}),
    outputsReady: result.ok && completed && hasOutputs(result.outputsDir),
  };
}

/** 方案输入的默认值（reset 不询问，全部用默认；随机 / 候选端口输入不填）。 */
export function defaultInputsOf(def: Pick<SchemeDef, 'inputs'>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, input] of Object.entries(def.inputs)) {
    if (input.type === 'port' && (input.random || input.choices)) continue;
    if (input.default !== undefined) out[name] = input.default;
  }
  return out;
}

/**
 * 在后台执行一次运行（deploy / resume / reset），事件推入 session；永远以一个 run_end 结束。
 * 流程与 CLI 的 `plan run` / `reset` 一致：补端口 → Cloudflare Token → 预检 + 冲突 → 编排器。
 */
export async function executeRun(
  deps: UiDeps,
  session: RunSession,
  plan: Plan,
  action: RunAction,
): Promise<void> {
  const { env } = deps;
  const ui = new WebUi(session, action);
  const extra = { connect: deps.connect, playbooksRoot: deps.playbooksRoot };
  const signal = session.controller.signal;
  const redact = (s: string) => ui.redact(s);
  try {
    if (action === 'reset') {
      await executeReset(deps, session, ui, plan);
      return;
    }
    const scheme = loadPlanScheme(env, plan, deps.playbooksRoot);
    const previous = env.deployments.load(refFor(plan, scheme));
    plan = completePlanPorts(
      env.plans,
      plan,
      scheme,
      (m) => ui.info(m),
      undefined,
      previous?.inputs,
    );
    // 开启 CDN 备用入口：本机密钥库里没有 Cloudflare API Token 时，请前端用密码框询问（只进密钥库）
    if (plan.features.cdn) {
      await ensureCloudflareToken(
        env.vault,
        async (q) => {
          const v = (await session.ask(q, true)).trim();
          if (!v) throw new Error(signal.aborted ? '已中止' : '没有提供 Cloudflare API Token');
          return v;
        },
        (m) => ui.info(m),
      );
      if (signal.aborted) {
        session.end({
          t: 'run_end',
          mode: action,
          ok: false,
          message: '已中止',
          outputsReady: false,
        });
        return;
      }
    }
    const noAgent = resolveNoAgent({}, plan);
    if (!noAgent && !env.providers.active()) {
      ui.warn('没有配置模型供应商：步骤失败时不会自动排错。可以先在命令行用 `provider add` 配置。');
    }
    const orchestrator = makeOrchestrator(env, ui, noAgent, extra);
    if (plan.systemState && Object.values(plan.systemState).includes('existing')) {
      ui.info('这台机器不是刚重装的：先做只读的现状预检（不会改动机器）…');
    }
    const prep = await preparePlanRun(env, orchestrator, plan, scheme, signal);
    if (prep.aborted) {
      session.end({
        t: 'run_end',
        mode: action,
        ok: false,
        message: '已中止',
        outputsReady: false,
      });
      return;
    }
    if (prep.blocked) {
      const reasons = [
        ...prep.failures.map((f) => `${f.role}（${f.step}）预检失败：${f.message}`),
        ...prep.conflicts
          .filter((c) => c.severity === 'error')
          .map((c) => `${c.hostId}（${c.role}）：${c.message}`),
      ];
      for (const r of reasons) ui.warn(r);
      session.end({
        t: 'run_end',
        mode: action,
        ok: false,
        message: `存在必须先解决的问题，不能执行${reasons.length ? `：${redact(reasons.join('；'))}` : ''}`,
        outputsReady: false,
      });
      return;
    }
    const warns = prep.conflicts.filter((c) => c.severity === 'warn');
    if (warns.length) {
      for (const c of warns) {
        ui.warn(
          `${c.hostId}（${c.role}）：${c.message}${c.suggestion ? `（建议：${c.suggestion}）` : ''}`,
        );
      }
      const go = await ui.confirm('预检发现以上问题，继续执行？');
      if (!go || signal.aborted) {
        session.end({
          t: 'run_end',
          mode: action,
          ok: false,
          message: '已取消',
          outputsReady: false,
        });
        return;
      }
    }
    const result = await orchestrator.run(plan, {
      resume: action === 'resume',
      noAgent,
      signal,
      runId: session.runId,
    });
    // 交付包（与命令行一致）：私钥 / ssh_config / known_hosts / 服务器信息 / 客户端配置 / 二维码
    if (result.ok && result.state.completedAt && result.state.schemeId !== 'reset') {
      try {
        const bundle = await buildBundleForState(env, result.state, {
          outputsDir: result.outputsDir,
        });
        ui.info(`交付包：${bundle.dir}`);
        for (const w of bundle.warnings) ui.warn(w);
      } catch (e) {
        ui.warn(`交付包没有生成：${e instanceof Error ? e.message : String(e)}`);
      }
      // 部署成功后自动把最新配置推送到 Cloudflare 订阅（未初始化时静默跳过；失败只告警不中断）
      try {
        const targetKey = targetKeyForOutputs(env.dir, result.outputsDir) ?? `plan:${plan.name}`;
        const subRes = await syncSubscriptionAfterDeploy({
          dataDir: env.dir,
          vault: env.vault,
          target: targetKey,
          outputsDir: result.outputsDir,
          kind: 'plan',
          hostIds: planHostIds(plan),
        });
        if (subRes.synced) ui.info('已自动更新 Cloudflare 订阅配置');
        else if (subRes.warning) ui.warn(subRes.warning);
      } catch (e) {
        ui.warn(`自动同步 Cloudflare 订阅失败：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    session.end(runEndOf(result, redact, action));
  } catch (err) {
    session.end({
      t: 'run_end',
      mode: action,
      ok: false,
      message: redact(err instanceof Error ? err.message : String(err)),
      outputsReady: false,
    });
  } finally {
    if (!session.ended) {
      session.end({
        t: 'run_end',
        mode: action,
        ok: false,
        message: '已中止',
        outputsReady: false,
      });
    }
  }
}

/** reset：对计划里的每台主机依次执行 reset 方案，成功后清除这台主机的部署记录（与 CLI 的 reset 相同）。 */
async function executeReset(
  deps: UiDeps,
  session: RunSession,
  ui: WebUi,
  plan: Plan,
): Promise<void> {
  const { env } = deps;
  const redact = (s: string) => ui.redact(s);
  const resetScheme = loadScheme('reset', deps.playbooksRoot);
  const inputs = defaultInputsOf(resetScheme.def);
  const orchestrator = makeOrchestrator(env, ui, true, {
    connect: deps.connect,
    playbooksRoot: deps.playbooksRoot,
  });
  // 多出口方案的落地机在 exits 里，也要还原
  const hostIds = [
    ...new Set([...Object.values(plan.hosts), ...(plan.exits ?? []).map((e) => e.host)]),
  ];
  for (const [i, hostId] of hostIds.entries()) {
    if (session.controller.signal.aborted) {
      session.end({
        t: 'run_end',
        mode: 'reset',
        ok: false,
        message: '已中止',
        outputsReady: false,
      });
      return;
    }
    if (hostIds.length > 1) ui.info(`还原主机 ${hostId}（${i + 1}/${hostIds.length}）`);
    const result = await orchestrator.deploy({
      hostId,
      schemeId: 'reset',
      inputs,
      noAgent: true,
      security: { ...LEGACY_SECURITY },
      signal: session.controller.signal,
      // 日志文件名与界面的运行 id 对应（多主机时只有第一台）
      ...(i === 0 ? { runId: session.runId } : {}),
    });
    if (!result.ok) {
      session.end({ ...runEndOf(result, redact, 'reset'), outputsReady: false });
      return;
    }
    clearHostDeployments(
      env,
      hostId,
      listSchemes(deps.playbooksRoot).map((x) => x.id),
    );
    ui.info(`已清除主机 ${hostId} 的部署记录（凭据保留，重新部署时不变）`);
  }
  // 多主机计划的 state.json 若已损坏，resetHostInPlans 无法解析会跳过；全部主机还原完成后显式清理该计划的状态文件
  try {
    const scheme = loadPlanScheme(env, plan, deps.playbooksRoot);
    env.deployments.clear(refFor(plan, scheme));
  } catch {
    env.deployments.clear({ planName: plan.name });
  }
  session.end({ t: 'run_end', mode: 'reset', ok: true, message: '还原完成', outputsReady: false });
}
