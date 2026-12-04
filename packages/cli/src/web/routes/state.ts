import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  APP_NAME,
  APP_VERSION,
  buildOverview,
  CLIENT_COMPAT_MATRIX,
  type DeploymentState,
  type HostRecord,
  hostSecretKeys,
  layoutFor,
  type Plan,
  previewBundle,
  readEntriesFile,
  refFor,
  TelemetryStore,
} from '@vps-pilot/core';
import QRCode from 'qrcode';
import { bundleFor } from '../../commands/incidents.js';
import { buildServerInfoZip, collectPlanDeliveryInfo } from '../../delivery.js';
import { hostsById, loadPlanScheme } from '../../plan-flow.js';
import { HttpError, type Router, type UiDeps } from '../types.js';

/** 返回给前端的主机信息：不含密码 / 私钥 / 私钥路径。 */
export function hostView(h: HostRecord) {
  return {
    id: h.id,
    address: h.address,
    port: h.sshPort,
    username: h.username,
    provider: h.provider ?? null,
    auth: h.auth,
    expiresAt: h.expiresAt ?? null,
  };
}

export type PlanStatus = 'draft' | 'deployed' | 'failed' | 'running';

/** 计划状态：没有部署记录 draft；已完成 deployed；有记录但没完成（失败 / 中断，可续跑）failed；正在运行 running。 */
export function planStatus(state: DeploymentState | null, running: boolean): PlanStatus {
  if (running) return 'running';
  if (!state) return 'draft';
  return state.completedAt ? 'deployed' : 'failed';
}

const CORRUPT_STATE_MSG =
  '部署状态文件（state.json）已损坏，无法读取。可还原服务器以清理损坏状态并撤销本工具改动。';

function planView(deps: UiDeps, plan: Plan, activePlan: string | undefined) {
  let state: DeploymentState | null = null;
  let stateCorrupt = false;
  let scheme: ReturnType<typeof loadPlanScheme> | undefined;
  try {
    scheme = loadPlanScheme({ hosts: deps.env.hosts }, plan, deps.playbooksRoot);
  } catch {
    // 方案不存在 / 计划不合法：按“还没部署”显示
  }
  if (scheme) {
    try {
      state = deps.env.deployments.load(refFor(plan, scheme));
    } catch {
      stateCorrupt = true;
    }
  }
  let updatedAt = state?.updatedAt;
  if (!updatedAt) {
    try {
      updatedAt = statSync(deps.env.plans.path(plan.name)).mtime.toISOString();
    } catch {
      updatedAt = new Date(0).toISOString();
    }
  }
  let hosts: Record<string, string>;
  try {
    const layout = layoutFor(plan);
    hosts = Object.fromEntries(layout.roles.map((r) => [r, layout.hosts[r] as string]));
  } catch {
    hosts = { ...plan.hosts };
  }
  return {
    name: plan.name,
    topology: plan.topology,
    scheme: plan.scheme,
    features: { cdn: plan.features.cdn, relayOwnNode: plan.features.relayOwnNode },
    // 角色 → 主机 id（多出口方案的落地机各有角色：landing:<id>）
    hosts,
    status: planStatus(state, activePlan === plan.name),
    ...(stateCorrupt ? { stateCorrupt: true, stateError: CORRUPT_STATE_MSG } : {}),
    updatedAt,
  };
}

/** 输出目录里可下载的文件（不含内部用的 entries.json 和隐藏 / 临时文件）。 */
export function listOutputFiles(dir: string): { name: string; size: number }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && !d.name.startsWith('.') && d.name !== 'entries.json')
    .map((d) => ({ name: d.name, size: statSync(join(dir, d.name)).size }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function requirePlan(deps: UiDeps, name: string): Plan {
  let plan: Plan | null;
  try {
    plan = deps.env.plans.load(name);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('计划名不合法')) plan = null;
    else throw new HttpError(409, 'E_PLAN_INVALID', `计划文件无法读取：${name}`);
  }
  if (!plan) throw new HttpError(404, 'E_PLAN_NOT_FOUND', `找不到部署计划：${name}`);
  return plan;
}

export function registerStateRoutes(router: Router, deps: UiDeps): void {
  router.add('GET', '/api/state', ({ json }) => {
    const { env, runs } = deps;
    const active = runs.activeRun();
    json(200, {
      app: { name: APP_NAME, version: APP_VERSION },
      hosts: env.hosts.list().map(hostView),
      plans: env.plans.list().map((p) => planView(deps, p, active?.plan)),
      providers: {
        active: env.providers.activeId(),
        names: env.providers.list().map((p) => p.id),
      },
      telemetry: { enabled: new TelemetryStore(env.dir).get().enabled },
      activeRun: active ? { runId: active.runId, plan: active.plan } : null,
    });
  });

  router.add('GET', '/api/plans/:name', ({ params, json }) => {
    const plan = requirePlan(deps, params.name as string);
    let scheme: ReturnType<typeof loadPlanScheme>;
    try {
      scheme = loadPlanScheme({ hosts: deps.env.hosts }, plan, deps.playbooksRoot);
    } catch (err) {
      throw new HttpError(409, 'E_PLAN_INVALID', err instanceof Error ? err.message : String(err));
    }
    let state: DeploymentState | null = null;
    let stateCorrupt = false;
    try {
      state = deps.env.deployments.load(refFor(plan, scheme));
    } catch {
      // state.json 损坏：按“还没部署”处理，页面仍能打开并提示可从界面还原
      stateCorrupt = true;
    }
    json(200, {
      plan,
      status: planStatus(state, deps.runs.activeRun()?.plan === plan.name),
      ...(stateCorrupt ? { stateCorrupt: true, stateError: CORRUPT_STATE_MSG } : {}),
      overview: buildOverview(plan, scheme, hostsById({ hosts: deps.env.hosts }, plan)),
    });
  });

  const outputsDirOf = (name: string): string => {
    const plan = requirePlan(deps, name);
    try {
      const scheme = loadPlanScheme({ hosts: deps.env.hosts }, plan, deps.playbooksRoot);
      return deps.env.deployments.outputsDir(refFor(plan, scheme));
    } catch (err) {
      throw new HttpError(409, 'E_PLAN_INVALID', err instanceof Error ? err.message : String(err));
    }
  };

  router.add('GET', '/api/plans/:name/outputs', async ({ params, json }) => {
    const dir = outputsDirOf(params.name as string);
    const entries = readEntriesFile(dir);
    if (!entries) throw new HttpError(404, 'E_NO_OUTPUTS', '还没有导出的客户端配置');
    const exits = await Promise.all(
      entries.exits.map(async (e) => ({
        id: e.id,
        name: e.name,
        entries: await Promise.all(
          e.entries.map(async (x) => ({
            kind: x.kind,
            name: x.name,
            backup: Boolean(x.backup),
            shareLink: x.shareLink,
            qrSvg: await QRCode.toString(x.shareLink, { type: 'svg', margin: 1 }),
          })),
        ),
      })),
    );
    json(200, { exits, files: listOutputFiles(dir), compat: CLIENT_COMPAT_MATRIX });
  });

  router.add('GET', '/api/plans/:name/server-info', async ({ params, json }) => {
    const plan = requirePlan(deps, params.name as string);
    let scheme: ReturnType<typeof loadPlanScheme>;
    try {
      scheme = loadPlanScheme({ hosts: deps.env.hosts }, plan, deps.playbooksRoot);
    } catch (err) {
      throw new HttpError(409, 'E_PLAN_INVALID', err instanceof Error ? err.message : String(err));
    }
    const dir = deps.env.deployments.outputsDir(refFor(plan, scheme));
    const info = await collectPlanDeliveryInfo(deps.env, plan, scheme, dir);
    json(200, {
      planName: plan.name,
      hosts: info.hostViews,
      entries: info.entries,
      compat: CLIENT_COMPAT_MATRIX,
    });
  });

  router.add('POST', '/api/plans/:name/server-info/zip', async ({ params, body, res }) => {
    const plan = requirePlan(deps, params.name as string);
    const b = await body();
    const includePrivateKeys = b.includePrivateKeys === true;
    const confirm = b.confirm === true;
    if (includePrivateKeys && !confirm) {
      throw new HttpError(409, 'E_CONFIRM_REQUIRED', '打包私钥与面板凭据需要二次确认');
    }
    let scheme: ReturnType<typeof loadPlanScheme>;
    try {
      scheme = loadPlanScheme({ hosts: deps.env.hosts }, plan, deps.playbooksRoot);
    } catch (err) {
      throw new HttpError(409, 'E_PLAN_INVALID', err instanceof Error ? err.message : String(err));
    }
    const dir = deps.env.deployments.outputsDir(refFor(plan, scheme));
    const zip = await buildServerInfoZip(deps.env, plan, scheme, dir, includePrivateKeys);
    const filename = `${plan.name}-server-info.zip`;
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': zip.length,
      'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
      'Cache-Control': 'no-store',
    });
    res.end(zip);
  });

  router.add('POST', '/api/plans/:name/server-info/key/:hostId', async ({ params, body, res }) => {
    const plan = requirePlan(deps, params.name as string);
    const hostId = params.hostId as string;
    const b = await body();
    if (b.confirm !== true) {
      throw new HttpError(409, 'E_CONFIRM_REQUIRED', '下载私钥需要二次确认');
    }
    let planHosts: Set<string>;
    try {
      planHosts = new Set(Object.values(layoutFor(plan).hosts));
    } catch (err) {
      throw new HttpError(409, 'E_PLAN_INVALID', err instanceof Error ? err.message : String(err));
    }
    if (!planHosts.has(hostId)) {
      throw new HttpError(404, 'E_NO_KEY', '这台主机不在该计划里');
    }
    const host = deps.env.hosts.get(hostId);
    if (host?.auth !== 'vault-key') {
      throw new HttpError(404, 'E_NO_KEY', '这台主机没有由本工具管理的私钥');
    }
    const privateKey = await deps.env.vault.get(hostSecretKeys.sshPrivateKey(hostId));
    if (!privateKey) {
      throw new HttpError(404, 'E_NO_KEY', '密钥库里找不到这台主机的私钥');
    }
    const data = Buffer.from(privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': data.length,
      'Content-Disposition': `attachment; filename="${encodeURIComponent(`${hostId}_ed25519`)}"`,
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });

  router.add('GET', '/api/plans/:name/outputs/:file', ({ params, res }) => {
    const dir = outputsDirOf(params.name as string);
    const file = params.file as string;
    // 只允许列表里的文件名：拒绝路径分隔符、.. 和不在列表里的名字
    const allowed = listOutputFiles(dir).some((f) => f.name === file);
    if (!allowed || file.includes('/') || file.includes('\\') || file.includes('..')) {
      throw new HttpError(404, 'E_NO_FILE', '没有这个文件');
    }
    const data = readFileSync(join(dir, file));
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': data.length,
      'Content-Disposition': `attachment; filename="${encodeURIComponent(file)}"`,
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });

  router.add('GET', '/api/incidents', ({ json }) => {
    json(200, {
      incidents: deps.env.incidents.list().map((i) => ({
        id: i.id,
        step: i.step.key,
        errorCode: i.errorCode,
        category: i.category,
        resolved: i.resolved,
        occurrences: i.occurrences,
        updatedAt: i.updatedAt,
        symptom: i.symptom,
        rootCause: i.rootCause,
      })),
    });
  });

  router.add('GET', '/api/incidents/preview', ({ query, json }) => {
    try {
      const bundle = bundleFor(deps.env, {
        unresolved: query.get('unresolved') === '1',
        since: query.get('since') || undefined,
      });
      json(200, { summary: previewBundle(bundle), bundle });
    } catch (err) {
      throw new HttpError(400, 'E_BAD_REQUEST', err instanceof Error ? err.message : String(err));
    }
  });

  router.add('GET', '/api/runs/:runId/log', ({ params, json }) => {
    const runId = params.runId as string;
    if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new HttpError(404, 'E_NO_RUN', '找不到这次运行');
    const file = findEventsFile(deps, runId);
    if (!file) throw new HttpError(404, 'E_NO_RUN', '找不到这次运行');
    const events = readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as unknown];
        } catch {
          return [];
        }
      });
    json(200, { events });
  });
}

/** 在所有部署目录里找 `<runId>.events.jsonl`（单机：deployments/<主机>/<方案>/logs；多主机：deployments/_plans/<计划>/logs）。 */
function findEventsFile(deps: UiDeps, runId: string): string | undefined {
  const root = join(deps.env.dir, 'deployments');
  if (!existsSync(root)) return undefined;
  const name = `${runId}.events.jsonl`;
  const dirs: string[] = [];
  for (const a of readdirSync(root, { withFileTypes: true })) {
    if (!a.isDirectory()) continue;
    for (const b of readdirSync(join(root, a.name), { withFileTypes: true })) {
      if (b.isDirectory()) dirs.push(join(root, a.name, b.name, 'logs'));
    }
  }
  return dirs.map((d) => join(d, name)).find((f) => existsSync(f));
}
