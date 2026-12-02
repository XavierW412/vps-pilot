/**
 * vps-pilot 服务端（Cloudflare Worker + D1）。
 * 只给 CLI 用：不开放 CORS；不读取、不记录来源 IP，也不打日志。
 * 接口说明见 README.md，隐私边界见 docs/design.md（D57）。
 */
import { findSensitive } from './sensitive.js';
import type { D1Database, Env, Manifest } from './types.js';
import {
  ApiError,
  type IncidentUpload,
  parseIncidentBundle,
  parseManifest,
  parseTelemetry,
  type TelemetryUpload,
} from './validate.js';

export const MAX_BODY_BYTES = 256 * 1024;
export const INSTALL_DAILY_LIMIT = 20;
export const GLOBAL_DAILY_LIMIT = 2000;

export interface HandlerOptions {
  now?: () => Date;
  installDailyLimit?: number;
  globalDailyLimit?: number;
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, 'cache-control': 'no-store', ...headers },
  });
}

function errorResponse(e: ApiError): Response {
  return json({ error: { code: e.code, message: e.message, ...e.extra } }, e.status);
}

/** 摘要后逐字节比较，耗时不随“匹配到第几位”变化。 */
async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

async function requireAdmin(request: Request, env: Env): Promise<void> {
  const m = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '');
  const given = m?.[1] ?? '';
  const expected = env.ADMIN_TOKEN ?? '';
  const same = await safeEqual(given, expected);
  // 未配置 ADMIN_TOKEN、缺少或错误的令牌一律同样的 401
  if (!same || !expected || !given) throw new ApiError(401, 'E_UNAUTHORIZED', '未授权');
}

/** 读请求体并限制大小（不信任 content-length，边读边数）。 */
async function readJsonBody(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  const tooBig = () => new ApiError(413, 'E_TOO_LARGE', `请求体超过 ${MAX_BODY_BYTES / 1024} KB`);
  if (declared > MAX_BODY_BYTES) throw tooBig();
  let total = 0;
  const chunks: Uint8Array[] = [];
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        throw tooBig();
      }
      chunks.push(value);
    }
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(all));
  } catch {
    throw new ApiError(400, 'E_BAD_REQUEST', '请求体不是有效的 JSON');
  }
}

function checkSensitive(body: unknown): void {
  const path = findSensitive(body);
  if (path) {
    throw new ApiError(
      422,
      'E_SENSITIVE',
      '内容里有疑似 IP、邮箱或密钥的文本，已拒绝整个请求（请更新客户端并检查脱敏）',
      { path },
    );
  }
}

const CHUNK = 50; // D1 单条语句最多 100 个绑定参数

async function existingKeys(
  db: D1Database,
  table: 'incidents' | 'runs',
  column: 'incident_id' | 'run_id',
  install: string,
  ids: string[],
): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const marks = part.map(() => '?').join(',');
    const rs = await db
      .prepare(
        `SELECT ${column} AS k FROM ${table} WHERE install_id = ? AND ${column} IN (${marks})`,
      )
      .bind(install, ...part)
      .all<{ k: string }>();
    for (const r of rs.results) found.add(r.k);
  }
  return found;
}

function normalizeSince(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) throw new ApiError(400, 'E_BAD_REQUEST', 'since 不是有效的日期');
  return new Date(t).toISOString();
}

const DEFAULT_MANIFEST: Manifest = {
  latestCli: '0.0.0',
  minCli: '0.0.0',
  playbooks: {},
  notices: [],
};

export function createHandler(opts: HandlerOptions = {}) {
  const now = opts.now ?? (() => new Date());
  const installLimit = opts.installDailyLimit ?? INSTALL_DAILY_LIMIT;
  const globalLimit = opts.globalDailyLimit ?? GLOBAL_DAILY_LIMIT;

  async function countUpload(db: D1Database, kind: string, install: string): Promise<void> {
    const day = now().toISOString().slice(0, 10);
    const bump = async (key: string) => {
      const row = await db
        .prepare(
          'INSERT INTO rate (key, day, count) VALUES (?, ?, 1) ON CONFLICT(key, day) DO UPDATE SET count = count + 1 RETURNING count',
        )
        .bind(key, day)
        .first<{ count: number }>();
      return row?.count ?? 1;
    };
    await db.prepare('DELETE FROM rate WHERE day < ?').bind(shiftDay(day, -7)).run();
    // 顺序：先只读检查全局是否已满（避免伪造 installId 无限插入新行）
    // -> 再累加单安装并判断 -> 通过后才累加全局，单安装被拒的请求不消耗全局配额
    const g = await db
      .prepare('SELECT count FROM rate WHERE key = ? AND day = ?')
      .bind(`${kind}:*`, day)
      .first<{ count: number }>();
    if ((g?.count ?? 0) >= globalLimit) {
      throw new ApiError(429, 'E_RATE_LIMIT', '服务端今天的接收量已满，请明天再试');
    }
    if ((await bump(`${kind}:${install}`)) > installLimit) {
      throw new ApiError(429, 'E_RATE_LIMIT', `每天最多上传 ${installLimit} 次，请明天再试`);
    }
    if ((await bump(`${kind}:*`)) > globalLimit) {
      throw new ApiError(429, 'E_RATE_LIMIT', '服务端今天的接收量已满，请明天再试');
    }
  }

  async function postIncidents(request: Request, env: Env): Promise<Response> {
    const body = await readJsonBody(request);
    const up: IncidentUpload = parseIncidentBundle(body);
    checkSensitive(body);
    await countUpload(env.DB, 'incidents', up.installId);
    const received = now().toISOString();
    const existing = await existingKeys(
      env.DB,
      'incidents',
      'incident_id',
      up.installId,
      up.incidents.map((i) => i.id),
    );
    const sql = `INSERT INTO incidents (install_id, incident_id, step, error_code, signature, scheme_id, scheme_version, category, resolved, symptom, root_cause, fix_notes, fix_commands, env, occurrences, app_version, last_seen, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(install_id, incident_id) DO UPDATE SET
        step = excluded.step, error_code = excluded.error_code, signature = excluded.signature,
        scheme_id = excluded.scheme_id, scheme_version = excluded.scheme_version, category = excluded.category,
        resolved = excluded.resolved, symptom = excluded.symptom, root_cause = excluded.root_cause,
        fix_notes = excluded.fix_notes, fix_commands = excluded.fix_commands, env = excluded.env,
        occurrences = excluded.occurrences, app_version = excluded.app_version,
        last_seen = excluded.last_seen, received_at = excluded.received_at
      WHERE excluded.last_seen >= incidents.last_seen`;
    const stmts = up.incidents.map((i) =>
      env.DB.prepare(sql).bind(
        up.installId,
        i.id,
        i.step,
        i.errorCode,
        i.signature,
        i.schemeId,
        i.schemeVersion,
        i.category,
        i.resolved ? 1 : 0,
        i.symptom,
        i.rootCause,
        i.fixNotes,
        JSON.stringify(i.fixCommands),
        JSON.stringify(i.env),
        i.occurrences,
        up.app.version,
        i.updatedAt,
        received,
      ),
    );
    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
    const duplicates = up.incidents.filter((i) => existing.has(i.id)).length;
    return json({ accepted: up.incidents.length - duplicates, duplicates });
  }

  async function postTelemetry(request: Request, env: Env): Promise<Response> {
    const body = await readJsonBody(request);
    const up: TelemetryUpload = parseTelemetry(body);
    checkSensitive(body);
    await countUpload(env.DB, 'telemetry', up.installId);
    const received = now().toISOString();
    const existing = await existingKeys(
      env.DB,
      'runs',
      'run_id',
      up.installId,
      up.runs.map((r) => r.runId),
    );
    const sql = `INSERT OR IGNORE INTO runs (install_id, run_id, at, scheme_id, scheme_version, topology, features, roles, ok, duration_sec, steps, failed_step, error_code, os_id, os_version, arch, virt, app_version, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const stmts = up.runs.map((r) =>
      env.DB.prepare(sql).bind(
        up.installId,
        r.runId,
        r.at,
        r.schemeId,
        r.schemeVersion,
        r.topology,
        JSON.stringify(r.features),
        r.roles,
        r.ok ? 1 : 0,
        r.durationSec,
        JSON.stringify(r.steps),
        r.failedStep ?? null,
        r.errorCode ?? null,
        r.os.id ?? null,
        r.os.version ?? null,
        r.os.arch ?? null,
        r.os.virt ?? null,
        up.app.version,
        received,
      ),
    );
    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
    const duplicates = up.runs.filter((r) => existing.has(r.runId)).length;
    return json({ accepted: up.runs.length - duplicates, duplicates });
  }

  async function getManifest(env: Env): Promise<Response> {
    const row = await env.DB.prepare('SELECT body FROM manifest WHERE id = 1').first<{
      body: string;
    }>();
    const m: Manifest = row ? (JSON.parse(row.body) as Manifest) : DEFAULT_MANIFEST;
    const t = now().getTime();
    const notices = m.notices.filter((n) => !n.until || Date.parse(n.until) > t);
    return json({ ...m, notices }, 200, { 'cache-control': 'public, max-age=3600' });
  }

  async function putManifest(request: Request, env: Env): Promise<Response> {
    const body = await readJsonBody(request);
    const m = parseManifest(body);
    checkSensitive(body);
    await env.DB.prepare(
      'INSERT INTO manifest (id, body, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at',
    )
      .bind(JSON.stringify(m), now().toISOString())
      .run();
    return json({ ok: true });
  }

  async function adminIncidents(url: URL, env: Env): Promise<Response> {
    const where: string[] = [];
    const args: unknown[] = [];
    const since = normalizeSince(url.searchParams.get('since'));
    if (since) {
      where.push('last_seen >= ?');
      args.push(since);
    }
    const errorCode = url.searchParams.get('errorCode');
    if (errorCode) {
      where.push('error_code = ?');
      args.push(errorCode);
    }
    const step = url.searchParams.get('step');
    if (step) {
      where.push('step = ?');
      args.push(step);
    }
    const limit = Math.min(
      Math.max(Math.trunc(Number(url.searchParams.get('limit') ?? 50)) || 50, 1),
      500,
    );
    const rs = await env.DB.prepare(
      `SELECT g.step AS step, g.error_code AS errorCode, g.signature AS signature,
         g.occurrences AS occurrences, g.installs AS installs, g.lastSeen AS lastSeen,
         b.root_cause AS sampleRootCause, b.fix_notes AS sampleFix, b.fix_commands AS sampleFixCommands
       FROM (
         SELECT step, error_code, signature, SUM(occurrences) AS occurrences,
           COUNT(DISTINCT install_id) AS installs, MAX(last_seen) AS lastSeen,
           (SELECT i2.rowid FROM incidents i2
             WHERE i2.step = incidents.step AND i2.error_code = incidents.error_code
               AND i2.signature = incidents.signature ${where.length ? `AND ${where.join(' AND ')}` : ''}
             ORDER BY i2.resolved DESC, i2.last_seen DESC, i2.rowid DESC LIMIT 1) AS best_id
         FROM incidents ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         GROUP BY step, error_code, signature
       ) g JOIN incidents b ON b.rowid = g.best_id
       ORDER BY g.occurrences DESC, g.lastSeen DESC LIMIT ?`,
    )
      .bind(...args, ...args, limit)
      .all<Record<string, unknown>>();
    return json({
      groups: rs.results.map((r) => ({
        ...r,
        sampleFixCommands: JSON.parse(String(r.sampleFixCommands ?? '[]')) as string[],
      })),
    });
  }

  async function adminRunStats(url: URL, env: Env): Promise<Response> {
    const since = normalizeSince(url.searchParams.get('since'));
    const where = since ? 'WHERE at >= ?' : '';
    const args = since ? [since] : [];
    const schemes = await env.DB.prepare(
      `SELECT scheme_id AS schemeId, scheme_version AS schemeVersion, COUNT(*) AS runs, SUM(ok) AS ok
       FROM runs ${where} GROUP BY scheme_id, scheme_version ORDER BY runs DESC`,
    )
      .bind(...args)
      .all<{ schemeId: string; schemeVersion: string; runs: number; ok: number }>();
    const failures = await env.DB.prepare(
      `SELECT scheme_id AS schemeId, scheme_version AS schemeVersion, failed_step AS failedStep,
         error_code AS errorCode, COUNT(*) AS count
       FROM runs ${where ? `${where} AND ok = 0` : 'WHERE ok = 0'}
       GROUP BY scheme_id, scheme_version, failed_step, error_code ORDER BY count DESC LIMIT 200`,
    )
      .bind(...args)
      .all<Record<string, unknown>>();
    return json({
      schemes: schemes.results.map((r) => ({
        ...r,
        successRate: r.runs ? Math.round((r.ok / r.runs) * 1000) / 1000 : 0,
      })),
      failures: failures.results,
    });
  }

  async function route(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const known: Record<string, string[]> = {
      '/v1/incidents': ['POST'],
      '/v1/telemetry': ['POST'],
      '/v1/manifest': ['GET'],
      '/v1/admin/incidents': ['GET'],
      '/v1/admin/runs/stats': ['GET'],
      '/v1/admin/manifest': ['PUT'],
    };
    const methods = known[path];
    if (!methods) throw new ApiError(404, 'E_NOT_FOUND', '没有这个接口');
    if (path.startsWith('/v1/admin/')) await requireAdmin(request, env);
    if (!methods.includes(method)) throw new ApiError(405, 'E_METHOD', '不支持的请求方法');
    switch (path) {
      case '/v1/incidents':
        return postIncidents(request, env);
      case '/v1/telemetry':
        return postTelemetry(request, env);
      case '/v1/manifest':
        return getManifest(env);
      case '/v1/admin/incidents':
        return adminIncidents(url, env);
      case '/v1/admin/runs/stats':
        return adminRunStats(url, env);
      default:
        return putManifest(request, env);
    }
  }

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      try {
        return await route(request, env);
      } catch (e) {
        if (e instanceof ApiError) return errorResponse(e);
        // 不记录异常内容（可能带上请求里的数据）
        return json({ error: { code: 'E_INTERNAL', message: '服务端错误' } }, 500);
      }
    },
  };
}

function shiftDay(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

export default createHandler();
