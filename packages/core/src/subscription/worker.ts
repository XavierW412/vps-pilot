/** Worker 运行时与离线测试共用的最小 KV 接口。 */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface SubscriptionTokenPayload {
  deviceId: string;
  deviceName: string;
  target: string;
  createdAt: string;
}

export type SubscriptionFormat = 'mihomo' | 'singbox' | 'links';

export interface SubscriptionTargetPayload {
  mihomo: string;
  singBox?: string;
  linksBase64: string;
  profileName: string;
  expireUnix?: number;
  updatedAt: string;
}

export interface SubscriptionAccessLogEntry {
  at: string;
  country: string;
  uaKind: SubscriptionFormat;
}

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
} as const;

function notFoundResponse(isHead: boolean, message = 'Not Found'): Response {
  return new Response(isHead ? null : message, {
    status: 404,
    headers: {
      ...BASE_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
}

/**
 * Content-Disposition：同时给 filename=（老客户端能看懂）与 filename*（RFC 5987，新客户端）。
 * 用单引号包住文件名，避免引号与转义在 Worker 源码里变复杂。
 */
export function contentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^ -~]/g, '_').replace(/'/g, '_');
  return `attachment; filename='${ascii}'; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function parseExplicitFormat(formatParam: string | null): SubscriptionFormat | undefined {
  const fmt = (formatParam ?? '').trim().toLowerCase();
  if (fmt === 'mihomo' || fmt === 'clash') return 'mihomo';
  if (fmt === 'sing-box' || fmt === 'singbox' || fmt === 'sfa' || fmt === 'sfi' || fmt === 'sfm') {
    return 'singbox';
  }
  if (fmt === 'base64' || fmt === 'links' || fmt === 'v2ray') return 'links';
  return undefined;
}

export function resolveSubscriptionFormat(
  formatParam: string | null,
  userAgent: string | null,
): SubscriptionFormat {
  const explicit = parseExplicitFormat(formatParam);
  if (explicit) return explicit;
  const ua = (userAgent ?? '').toLowerCase();
  if (ua.includes('shadowrocket')) return 'links';
  if (ua.includes('sing-box') || ua.includes('singbox') || /\b(sfa|sfi|sfm)\b/.test(ua)) {
    return 'singbox';
  }
  if (
    ua.includes('clash') ||
    ua.includes('mihomo') ||
    ua.includes('flclash') ||
    ua.includes('stash') ||
    ua.includes('verge')
  ) {
    return 'mihomo';
  }
  return 'links';
}

function extractCountry(request: Request, cfCountry?: string): string {
  const raw =
    cfCountry ?? (request as Request & { cf?: { country?: unknown } }).cf?.country ?? undefined;
  return typeof raw === 'string' && /^[A-Za-z]{2}$/.test(raw) ? raw.toUpperCase() : 'XX';
}

async function appendAccessLog(
  kv: KvLike,
  deviceId: string,
  entry: SubscriptionAccessLogEntry,
): Promise<void> {
  try {
    const key = `log:${deviceId}`;
    const prevRaw = await kv.get(key);
    let logs: SubscriptionAccessLogEntry[] = [];
    if (prevRaw) {
      try {
        const parsed = JSON.parse(prevRaw) as unknown;
        if (Array.isArray(parsed)) logs = parsed as SubscriptionAccessLogEntry[];
      } catch {
        logs = [];
      }
    }
    logs.push(entry);
    if (logs.length > 10) logs = logs.slice(-10);
    await kv.put(key, JSON.stringify(logs));
  } catch {
    // 访问记录为 best-effort，异常绝不影响正常订阅响应
  }
}

/**
 * 同构订阅请求处理逻辑（仅使用标准 Web API，可在 Node 22+ / Vitest 直接离线测试）。
 */
export async function handleSubscriptionRequest(
  request: Request,
  kv: KvLike,
  waitUntil?: (p: Promise<unknown>) => void,
  cfCountry?: string,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        ...BASE_HEADERS,
        Allow: 'GET, HEAD',
        'Content-Type': 'text/plain; charset=utf-8',
      },
    });
  }
  const isHead = request.method === 'HEAD';
  const url = new URL(request.url);
  const match = /^\/([0-9a-f]{64})$/.exec(url.pathname);
  if (!match) {
    return notFoundResponse(isHead);
  }

  const token = match[1] as string;
  const tokenHash = await sha256Hex(token);
  const tokRaw = await kv.get(`tok:${tokenHash}`);
  if (!tokRaw) {
    return notFoundResponse(isHead);
  }

  let tok: SubscriptionTokenPayload;
  try {
    tok = JSON.parse(tokRaw) as SubscriptionTokenPayload;
  } catch {
    return notFoundResponse(isHead);
  }
  if (!tok?.deviceId || !tok?.target) {
    return notFoundResponse(isHead);
  }

  const targetRaw = await kv.get(`target:${tok.target}`);
  if (!targetRaw) {
    return notFoundResponse(isHead, '尚未推送节点配置');
  }

  let payload: SubscriptionTargetPayload;
  try {
    payload = JSON.parse(targetRaw) as SubscriptionTargetPayload;
  } catch {
    return notFoundResponse(isHead, '尚未推送节点配置');
  }
  if (typeof payload?.mihomo !== 'string' || typeof payload?.linksBase64 !== 'string') {
    return notFoundResponse(isHead, '尚未推送节点配置');
  }

  const explicitFormat = Boolean(parseExplicitFormat(url.searchParams.get('format')));
  const requested = resolveSubscriptionFormat(
    url.searchParams.get('format'),
    request.headers.get('user-agent'),
  );
  const hasSingBox = typeof payload.singBox === 'string' && payload.singBox.trim().length > 0;
  let uaKind: SubscriptionFormat;
  if (requested === 'singbox' && !hasSingBox) {
    if (explicitFormat) {
      return notFoundResponse(
        isHead,
        '该目标没有 sing-box 配置（例如仅包含 sing-box 不支持的 CDN 入口）',
      );
    }
    uaKind = 'links';
  } else {
    uaKind = requested;
  }

  const rawName = (payload.profileName || tok.target || 'vps-pilot').replace(/[\r\n]/g, '');
  const profileFileName =
    uaKind === 'mihomo' && !rawName.endsWith('.yaml')
      ? `${rawName}.yaml`
      : uaKind === 'singbox' && !rawName.endsWith('.json')
        ? `${rawName}.json`
        : rawName;

  const contentType =
    uaKind === 'mihomo'
      ? 'text/yaml; charset=utf-8'
      : uaKind === 'singbox'
        ? 'application/json; charset=utf-8'
        : 'text/plain; charset=utf-8';

  const headers = new Headers({
    ...BASE_HEADERS,
    'Content-Type': contentType,
    'Profile-Update-Interval': '12',
    'Content-Disposition': contentDisposition(profileFileName),
  });
  if (
    typeof payload.expireUnix === 'number' &&
    Number.isInteger(payload.expireUnix) &&
    payload.expireUnix > 0
  ) {
    headers.set(
      'Subscription-Userinfo',
      `upload=0; download=0; total=0; expire=${payload.expireUnix}`,
    );
  }

  const logPromise = appendAccessLog(kv, tok.deviceId, {
    at: new Date().toISOString(),
    country: extractCountry(request, cfCountry),
    uaKind,
  });
  if (waitUntil) {
    waitUntil(logPromise);
  } else {
    await logPromise;
  }

  const body =
    uaKind === 'mihomo'
      ? payload.mihomo
      : uaKind === 'singbox'
        ? (payload.singBox as string)
        : payload.linksBase64;
  return new Response(isHead ? null : body, { status: 200, headers });
}

/**
 * 上传至 Cloudflare Workers 的纯 JS ES Module 源码（绑定 SUB_KV）。
 * 与上方 handleSubscriptionRequest 完全同构，不记录任何客户端 IP。
 */
export const SUBSCRIPTION_WORKER_SOURCE = `const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

function notFoundResponse(isHead, message = 'Not Found') {
  return new Response(isHead ? null : message, {
    status: 404,
    headers: {
      ...BASE_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
}

function contentDisposition(fileName) {
  const ascii = fileName.replace(/[^ -~]/g, '_').replace(/'/g, '_');
  return "attachment; filename='" + ascii + "'; filename*=UTF-8''" + encodeURIComponent(fileName);
}

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function parseExplicitFormat(formatParam) {
  const fmt = (formatParam ?? '').trim().toLowerCase();
  if (fmt === 'mihomo' || fmt === 'clash') return 'mihomo';
  if (fmt === 'sing-box' || fmt === 'singbox' || fmt === 'sfa' || fmt === 'sfi' || fmt === 'sfm') {
    return 'singbox';
  }
  if (fmt === 'base64' || fmt === 'links' || fmt === 'v2ray') return 'links';
  return undefined;
}

function resolveSubscriptionFormat(formatParam, userAgent) {
  const explicit = parseExplicitFormat(formatParam);
  if (explicit) return explicit;
  const ua = (userAgent ?? '').toLowerCase();
  if (ua.includes('shadowrocket')) return 'links';
  if (ua.includes('sing-box') || ua.includes('singbox') || /\\b(sfa|sfi|sfm)\\b/.test(ua)) {
    return 'singbox';
  }
  if (
    ua.includes('clash') ||
    ua.includes('mihomo') ||
    ua.includes('flclash') ||
    ua.includes('stash') ||
    ua.includes('verge')
  ) {
    return 'mihomo';
  }
  return 'links';
}

function extractCountry(request, cfCountry) {
  const raw = cfCountry ?? request.cf?.country;
  return typeof raw === 'string' && /^[A-Za-z]{2}$/.test(raw) ? raw.toUpperCase() : 'XX';
}

async function appendAccessLog(kv, deviceId, entry) {
  try {
    const key = \`log:\${deviceId}\`;
    const prevRaw = await kv.get(key);
    let logs = [];
    if (prevRaw) {
      try {
        const parsed = JSON.parse(prevRaw);
        if (Array.isArray(parsed)) logs = parsed;
      } catch {
        logs = [];
      }
    }
    logs.push(entry);
    if (logs.length > 10) logs = logs.slice(-10);
    await kv.put(key, JSON.stringify(logs));
  } catch {
    // best-effort
  }
}

export async function handleSubscriptionRequest(request, kv, waitUntil, cfCountry) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        ...BASE_HEADERS,
        Allow: 'GET, HEAD',
        'Content-Type': 'text/plain; charset=utf-8',
      },
    });
  }
  const isHead = request.method === 'HEAD';
  const url = new URL(request.url);
  const match = /^\\/([0-9a-f]{64})$/.exec(url.pathname);
  if (!match) {
    return notFoundResponse(isHead);
  }

  const token = match[1];
  const tokenHash = await sha256Hex(token);
  const tokRaw = await kv.get(\`tok:\${tokenHash}\`);
  if (!tokRaw) {
    return notFoundResponse(isHead);
  }

  let tok;
  try {
    tok = JSON.parse(tokRaw);
  } catch {
    return notFoundResponse(isHead);
  }
  if (!tok?.deviceId || !tok?.target) {
    return notFoundResponse(isHead);
  }

  const targetRaw = await kv.get(\`target:\${tok.target}\`);
  if (!targetRaw) {
    return notFoundResponse(isHead, '尚未推送节点配置');
  }

  let payload;
  try {
    payload = JSON.parse(targetRaw);
  } catch {
    return notFoundResponse(isHead, '尚未推送节点配置');
  }
  if (typeof payload?.mihomo !== 'string' || typeof payload?.linksBase64 !== 'string') {
    return notFoundResponse(isHead, '尚未推送节点配置');
  }

  const explicitFormat = Boolean(parseExplicitFormat(url.searchParams.get('format')));
  const requested = resolveSubscriptionFormat(
    url.searchParams.get('format'),
    request.headers.get('user-agent'),
  );
  const hasSingBox = typeof payload.singBox === 'string' && payload.singBox.trim().length > 0;
  let uaKind;
  if (requested === 'singbox' && !hasSingBox) {
    if (explicitFormat) {
      return notFoundResponse(
        isHead,
        '该目标没有 sing-box 配置（例如仅包含 sing-box 不支持的 CDN 入口）',
      );
    }
    uaKind = 'links';
  } else {
    uaKind = requested;
  }

  const rawName = (payload.profileName || tok.target || 'vps-pilot').replace(/[\\r\\n]/g, '');
  const profileFileName =
    uaKind === 'mihomo' && !rawName.endsWith('.yaml')
      ? \`\${rawName}.yaml\`
      : uaKind === 'singbox' && !rawName.endsWith('.json')
        ? \`\${rawName}.json\`
        : rawName;

  const contentType =
    uaKind === 'mihomo'
      ? 'text/yaml; charset=utf-8'
      : uaKind === 'singbox'
        ? 'application/json; charset=utf-8'
        : 'text/plain; charset=utf-8';

  const headers = new Headers({
    ...BASE_HEADERS,
    'Content-Type': contentType,
    'Profile-Update-Interval': '12',
    'Content-Disposition': contentDisposition(profileFileName),
  });
  if (
    typeof payload.expireUnix === 'number' &&
    Number.isInteger(payload.expireUnix) &&
    payload.expireUnix > 0
  ) {
    headers.set(
      'Subscription-Userinfo',
      \`upload=0; download=0; total=0; expire=\${payload.expireUnix}\`,
    );
  }

  const logPromise = appendAccessLog(kv, tok.deviceId, {
    at: new Date().toISOString(),
    country: extractCountry(request, cfCountry),
    uaKind,
  });
  if (waitUntil) {
    waitUntil(logPromise);
  } else {
    await logPromise;
  }

  const body =
    uaKind === 'mihomo'
      ? payload.mihomo
      : uaKind === 'singbox'
        ? payload.singBox
        : payload.linksBase64;
  return new Response(isHead ? null : body, { status: 200, headers });
}

export default {
  async fetch(request, env, ctx) {
    const waitUntil =
      ctx && typeof ctx.waitUntil === 'function' ? (p) => ctx.waitUntil(p) : undefined;
    return handleSubscriptionRequest(request, env.SUB_KV, waitUntil, request.cf?.country);
  },
};
`;
