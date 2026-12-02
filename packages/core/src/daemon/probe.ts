/**
 * 本机探测原语（TCP / TLS / HTTP）。单机方案的 client-probe 与常驻巡检共用。
 * 注意：本机开着全局代理 / TUN 时，这些探测走的可能是代理出口，结果不一定准确。
 */
import { request as httpsRequest } from 'node:https';
import { connect as netConnect, type Socket } from 'node:net';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';

/** 解析 `主机:端口` 或 `[IPv6]:端口`；端口须为 1–65535，非法返回 undefined。 */
export function parseHostPort(text: string): { host: string; port: number } | undefined {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([^\s:[\]]+)):(\d{1,5})$/.exec(text);
  if (!m) return undefined;
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return undefined;
  return { host: (m[1] ?? m[2]) as string, port };
}

/** TCP 连接：返回 'ok' / 'timeout' / 错误码（ECONNREFUSED 等）。 */
export function tcpProbe(
  host: string,
  port: number,
  timeoutMs: number,
  connect: (opts: { host: string; port: number }) => Socket = netConnect,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return Promise.resolve('aborted');
  return new Promise((resolve) => {
    let settled = false;
    const socket = connect({ host, port });
    const onAbort = () => done('aborted');
    const done = (r: string) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(r);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(timeoutMs, () => done('timeout'));
    socket.once('connect', () => done('ok'));
    socket.once('error', (err: NodeJS.ErrnoException) => done(err.code ?? err.message));
  });
}

export interface TlsProbeOptions {
  /**
   * 是否验证证书（默认 true）：证书必须与 SNI 匹配且受信任。
   * 巡检 Reality 入口时传 false：只看握手能否完成。
   */
  verify?: boolean;
  /** 额外信任的 CA（PEM，测试用） */
  ca?: string;
  signal?: AbortSignal;
}

/**
 * Reality 对未认证的连接会转发到伪装目标，所以用 SNI=目标 做一次普通 TLS 握手，
 * 应该拿到目标网站的真实证书。这能同时证明：端口可达、xray 在工作、Reality 配置的目标正确。
 */
export function tlsProbe(
  host: string,
  port: number,
  sni: string,
  timeoutMs: number,
  opts: TlsProbeOptions = {},
): Promise<{ ok: boolean; detail: string }> {
  if (opts.signal?.aborted) return Promise.resolve({ ok: false, detail: '已中断' });
  const verify = opts.verify ?? true;
  return new Promise((resolve) => {
    let settled = false;
    const socket = tlsConnect({
      host,
      port,
      servername: sni,
      ALPNProtocols: ['h2', 'http/1.1'],
      rejectUnauthorized: false,
      ...(opts.ca ? { ca: opts.ca } : {}),
    });
    const onAbort = () => done({ ok: false, detail: '已中断' });
    const done = (r: { ok: boolean; detail: string }) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(r);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(timeoutMs, () => done({ ok: false, detail: 'TLS 握手超时' }));
    socket.once('secureConnect', () => {
      if (!verify) {
        done({ ok: true, detail: `握手成功，ALPN=${socket.alpnProtocol || '无'}` });
        return;
      }
      const cert = socket.getPeerCertificate();
      const identityErr = checkServerIdentity(sni, cert);
      if (identityErr) {
        done({ ok: false, detail: `证书与伪装目标不匹配：${identityErr.message}` });
      } else if (!socket.authorized) {
        done({ ok: false, detail: `证书链不受信任：${String(socket.authorizationError)}` });
      } else {
        done({ ok: true, detail: `握手成功，ALPN=${socket.alpnProtocol || '无'}` });
      }
    });
    socket.once('error', (err) => done({ ok: false, detail: err.message }));
  });
}

/**
 * Cloudflare 边缘能连上但回源失败：520–526、530，或带 `server: cloudflare` 的 502 / 503 / 504。
 * 这种情况下 CDN 入口实际不可用，不能当作“CDN 通”。
 */
export function isCloudflareOriginError(status: number, server: string | undefined): boolean {
  if ((status >= 520 && status <= 526) || status === 530) return true;
  return [502, 503, 504].includes(status) && /cloudflare/i.test(server ?? '');
}

/** 向 host:port 发一次 HTTPS GET（SNI / Host = hostname，验证证书）；除 Cloudflare 回源失败外，任何状态码都算通。 */
export function httpProbe(
  host: string,
  port: number,
  hostname: string,
  timeoutMs: number,
  opts: { ca?: string; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; detail: string }> {
  if (opts.signal?.aborted) return Promise.resolve({ ok: false, detail: '已中断' });
  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      finish({ ok: false, detail: '已中断' });
      req.destroy();
    };
    const finish = (r: { ok: boolean; detail: string }) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const req = httpsRequest(
      {
        host,
        port,
        method: 'GET',
        path: '/',
        servername: hostname,
        headers: { host: hostname, 'user-agent': 'vps-pilot-daemon' },
        timeout: timeoutMs,
        agent: false,
        ...(opts.ca ? { ca: opts.ca } : {}),
      },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        const server = res.headers.server;
        if (isCloudflareOriginError(status, Array.isArray(server) ? server[0] : server)) {
          finish({ ok: false, detail: `Cloudflare 回源失败（HTTP ${status}）` });
        } else {
          finish({ ok: true, detail: `HTTP ${status || '?'}` });
        }
        req.destroy();
      },
    );
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    req.once('timeout', () => {
      finish({ ok: false, detail: 'HTTP 请求超时' });
      req.destroy();
    });
    req.once('error', (err) => finish({ ok: false, detail: err.message }));
    req.end();
  });
}

/** 并发上限执行（保持结果顺序）。 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
