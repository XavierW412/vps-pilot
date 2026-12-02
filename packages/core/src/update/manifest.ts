import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { APP_TELEMETRY_ENDPOINT, APP_VERSION, dataDir } from '../app.js';
import { collectPlaybookVersions } from '../incidents/export.js';
import { TelemetryStore, tryNormalizeEndpoint } from '../incidents/telemetry.js';
import { writeJson } from '../store/json-file.js';

/** 服务端 GET /v1/manifest 的内容。只用来提示，从不自动更新任何东西（见 docs/design.md D57）。 */
export const ManifestSchema = z.object({
  latestCli: z.string().max(50),
  minCli: z.string().max(50),
  playbooks: z.record(z.string().max(100), z.string().max(50)).default({}),
  notices: z
    .array(
      z.object({
        id: z.string().max(64),
        level: z.enum(['info', 'warn', 'critical']),
        text: z.string().max(500),
        until: z.string().max(40).optional(),
      }),
    )
    .max(20)
    .default([]),
});
export type UpdateManifest = z.infer<typeof ManifestSchema>;

export interface UpdateNotice {
  level: 'info' | 'warn' | 'critical';
  text: string;
}

const CACHE_TTL_MS = 24 * 3600 * 1000;
const cachePath = (dir: string) => join(dir, 'manifest.json');

interface CacheFile {
  /** 取这份 manifest 的服务地址；地址变了就当没有缓存 */
  endpoint?: string;
  fetchedAt: string;
  manifest: UpdateManifest;
}

/** 服务端文本只用于显示：去掉控制字符（含终端转义序列的起始字节）。 */
export function sanitizeText(s: string): string {
  return s
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 删除 manifest 缓存（例如清除上报地址时）。 */
export function clearManifestCache(dir: string = dataDir()): void {
  rmSync(cachePath(dir), { force: true });
}

/**
 * 读缓存（不发网络请求）。没有、损坏、或与 endpoint 不一致（缓存没记录地址也算不一致）时返回 undefined。
 * 不传 endpoint 时不检查地址。
 */
export function readCachedManifest(
  dir: string = dataDir(),
  endpoint?: string,
): { manifest: UpdateManifest; fetchedAt: string } | undefined {
  const file = cachePath(dir);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as CacheFile;
    if (endpoint !== undefined && raw.endpoint !== endpoint) return undefined;
    const manifest = ManifestSchema.parse(raw.manifest);
    return { manifest, fetchedAt: String(raw.fetchedAt) };
  } catch {
    return undefined;
  }
}

export interface FetchManifestOptions {
  endpoint?: string;
  dir?: string;
  fetch?: typeof fetch;
  now?: () => Date;
  /** 忽略缓存强制刷新 */
  force?: boolean;
  timeoutMs?: number;
}

export interface ManifestResult {
  manifest: UpdateManifest;
  /** fresh：刚从服务端取到；cache：24 小时内的缓存；stale：联网失败，退回已过期的旧缓存 */
  source: 'fresh' | 'cache' | 'stale';
  /** 这份 manifest 的取得时间（ISO） */
  fetchedAt: string;
}

/**
 * 取 manifest 并说明来源：缓存 24 小时内直接用；超时 5 秒；网络失败时退回旧缓存（source 为 stale）。
 * 没有 endpoint 或没有任何可用内容时返回 undefined。
 */
export async function loadManifestResult(
  opts: FetchManifestOptions = {},
): Promise<ManifestResult | undefined> {
  const endpoint = tryNormalizeEndpoint(opts.endpoint ?? APP_TELEMETRY_ENDPOINT);
  if (!endpoint) return undefined;
  const dir = opts.dir ?? dataDir();
  const now = (opts.now ?? (() => new Date()))();
  const cached = readCachedManifest(dir, endpoint);
  const stale: ManifestResult | undefined = cached
    ? { manifest: cached.manifest, source: 'stale', fetchedAt: cached.fetchedAt }
    : undefined;
  if (
    cached &&
    !opts.force &&
    now.getTime() - Date.parse(cached.fetchedAt) < CACHE_TTL_MS &&
    now.getTime() >= Date.parse(cached.fetchedAt)
  ) {
    return { manifest: cached.manifest, source: 'cache', fetchedAt: cached.fetchedAt };
  }
  try {
    const res = await (opts.fetch ?? fetch)(`${endpoint}/v1/manifest`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
    if (!res.ok) return stale;
    const manifest = ManifestSchema.parse(await res.json());
    const fetchedAt = now.toISOString();
    writeJson(cachePath(dir), { endpoint, fetchedAt, manifest } satisfies CacheFile);
    return { manifest, source: 'fresh', fetchedAt };
  } catch {
    return stale;
  }
}

/** 同 loadManifestResult，只返回内容（不关心来源时用）。 */
export async function loadManifest(
  opts: FetchManifestOptions = {},
): Promise<UpdateManifest | undefined> {
  return (await loadManifestResult(opts))?.manifest;
}

/** 比较 x.y.z 版本。同号时正式版大于预发布版（1.0.0 > 1.0.0-beta）；预发布版之间不再细分。a<b 返回负数。 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .replace(/^v/, '')
      .split('-')[0]
      ?.split('.')
      .map((n) => Number.parseInt(n, 10) || 0) ?? [];
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  const pre = (v: string) => v.replace(/^v/, '').includes('-');
  return Number(pre(b)) - Number(pre(a));
}

/** 与本地 CLI / 剧本版本比较，得到提示列表（最重要的在前）。 */
export function noticesFor(
  manifest: UpdateManifest,
  local: { cliVersion?: string; playbooks?: Record<string, string>; now?: Date } = {},
): UpdateNotice[] {
  const cli = local.cliVersion ?? APP_VERSION;
  const now = (local.now ?? new Date()).getTime();
  const out: UpdateNotice[] = [];
  if (compareVersions(cli, manifest.minCli) < 0) {
    out.push({
      level: 'critical',
      text: `当前版本 ${cli} 低于最低支持版本 ${sanitizeText(manifest.minCli)}，请尽快升级`,
    });
  } else if (compareVersions(cli, manifest.latestCli) < 0) {
    out.push({
      level: 'info',
      text: `有新版本 ${sanitizeText(manifest.latestCli)}（当前 ${cli}）`,
    });
  }
  const playbooks = local.playbooks ?? collectPlaybookVersions();
  for (const [id, latest] of Object.entries(manifest.playbooks)) {
    const have = playbooks[id];
    if (have && compareVersions(have, latest) < 0) {
      out.push({
        level: 'info',
        text: `剧本 ${sanitizeText(id)} 有新版本 ${sanitizeText(latest)}（当前 ${have}）`,
      });
    }
  }
  for (const n of manifest.notices) {
    if (n.until && Date.parse(n.until) <= now) continue;
    out.push({ level: n.level, text: sanitizeText(n.text) });
  }
  const rank = { critical: 0, warn: 1, info: 2 } as const;
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}

/** 主菜单用：只读缓存（不发请求）里的公告 / 提示，合成一行；没有则返回 undefined。 */
export function cachedNoticeLine(
  dir: string = dataDir(),
  local: Parameters<typeof noticesFor>[1] = {},
): string | undefined {
  const endpoint =
    new TelemetryStore(dir).get().endpoint ?? tryNormalizeEndpoint(APP_TELEMETRY_ENDPOINT);
  if (!endpoint) return undefined;
  const cached = readCachedManifest(dir, endpoint);
  if (!cached) return undefined;
  const list = noticesFor(cached.manifest, local);
  if (!list.length) return undefined;
  const first = list[0]?.text ?? '';
  return list.length > 1
    ? `${first}（另有 ${list.length - 1} 条提示，运行 vps-pilot version --check 查看）`
    : first;
}
