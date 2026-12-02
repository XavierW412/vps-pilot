import {
  APP_TELEMETRY_ENDPOINT,
  buildIncidentBundle,
  collectRunSummaries,
  loadManifest,
  loadManifestResult,
  loadOrCreateInstallId,
  noticesFor,
  type RunSummaryContext,
  TelemetryStore,
  TelemetryUploader,
  tryNormalizeEndpoint,
  type UpdateNotice,
  type UploadPlan,
  type UploadResult,
} from '@vps-pilot/core';
import { literalsFor } from './commands/incidents.js';
import type { Env } from './env.js';

type UploadEnv = Pick<Env, 'dir' | 'incidents' | 'hosts' | 'plans' | 'deployments'>;

/** 运行事件里没有的拓扑 / 功能 / 系统：从计划和部署状态补充（只取结构化字段）。 */
function lookupContext(env: UploadEnv) {
  return (start: {
    plan?: string;
    scheme: string;
    hosts?: Record<string, string>;
  }): RunSummaryContext | undefined => {
    try {
      const plan = start.plan ? env.plans.load(start.plan) : null;
      const firstHost = Object.values(start.hosts ?? {})[0];
      const state =
        (start.plan ? env.deployments.load({ planName: start.plan }) : null) ??
        (firstHost ? env.deployments.load({ hostId: firstHost, schemeId: start.scheme }) : null);
      const facts = state ? Object.values(state.facts)[0] : undefined;
      return {
        ...(plan ? { topology: plan.topology, features: { ...plan.features } } : {}),
        ...(facts
          ? {
              os: {
                id: facts.os_id,
                version: facts.os_version,
                arch: facts.arch,
                virt: facts.virt,
              },
            }
          : {}),
      };
    } catch {
      return undefined;
    }
  };
}

export function makeUploader(
  env: UploadEnv,
  fetchImpl?: typeof fetch,
  timeoutMs?: number,
): TelemetryUploader {
  const literals = literalsFor(env);
  return new TelemetryUploader({
    store: new TelemetryStore(env.dir),
    installId: loadOrCreateInstallId(env.dir),
    buildBundle: (since) =>
      buildIncidentBundle(env.incidents, { dir: env.dir, since, extraLiterals: literals }),
    collectRuns: (since) =>
      collectRunSummaries({ dir: env.dir, since, lookup: lookupContext(env) }),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
  });
}

/** dry-run / 确认前展示的内容：完整 JSON。 */
export function uploadPlanJson(plan: UploadPlan): string {
  return JSON.stringify(
    {
      endpoint: plan.endpoint ?? null,
      since: plan.since ?? null,
      requests: [
        ...plan.incidentBundles.map((body) => ({ method: 'POST', path: '/v1/incidents', body })),
        ...plan.telemetry.map((body) => ({ method: 'POST', path: '/v1/telemetry', body })),
      ],
    },
    null,
    2,
  );
}

export function uploadResultText(r: UploadResult): string {
  return r.message;
}

const BACKGROUND_TIMEOUT_MS = 3000;

/**
 * 部署 / 计划运行结束后在后台尝试上报：不阻塞、不抛错、不影响退出码；
 * 失败只在调试模式（VPS_PILOT_DEBUG）下提示。
 */
export function uploadInBackground(
  env: UploadEnv,
  opts: { fetch?: typeof fetch; onMessage?: (m: string) => void } = {},
): Promise<void> {
  const debug = process.env.VPS_PILOT_DEBUG ? (opts.onMessage ?? console.error) : undefined;
  return (async () => {
    try {
      if (!new TelemetryStore(env.dir).get().enabled) return;
      // 后台场景超时短一些：fetch 没结束时 Node 不会退出
      const uploader = makeUploader(env, opts.fetch, BACKGROUND_TIMEOUT_MS);
      if (!uploader.endpoint) return;
      const r = await uploader.upload();
      if (r.status === 'rejected' || r.status === 'network-error')
        debug?.(`上报未完成：${r.message}`);
      // 网络不通时不再请求 manifest（会再等一次超时）
      if (r.status === 'network-error') return;
      // 顺便刷新更新提示的缓存（失败忽略）
      await loadManifest({
        endpoint: uploader.endpoint,
        dir: env.dir,
        timeoutMs: BACKGROUND_TIMEOUT_MS,
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
      });
    } catch (e) {
      debug?.(`上报出错：${e instanceof Error ? e.message : String(e)}`);
    }
  })();
}

/** `version --check`：拉取（或读 24 小时缓存）manifest 并比较。stale 表示联网失败、用的是过期缓存。 */
export async function checkUpdates(
  env: Pick<Env, 'dir'>,
  opts: { fetch?: typeof fetch } = {},
): Promise<{
  endpoint?: string;
  notices: UpdateNotice[];
  fetched: boolean;
  /** 联网失败时使用的过期缓存的取得时间 */
  staleSince?: string;
}> {
  const ep =
    new TelemetryStore(env.dir).get().endpoint ?? tryNormalizeEndpoint(APP_TELEMETRY_ENDPOINT);
  if (!ep) return { notices: [], fetched: false };
  const r = await loadManifestResult({
    endpoint: ep,
    dir: env.dir,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  return {
    endpoint: ep,
    notices: r ? noticesFor(r.manifest) : [],
    fetched: Boolean(r) && r?.source !== 'stale',
    ...(r?.source === 'stale' ? { staleSince: r.fetchedAt } : {}),
  };
}
