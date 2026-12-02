import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from '../env.js';
import type { Connect } from '../host-flow.js';
import { AuthStore, parseCookie, sessionCookieName } from './auth.js';
import { registerHostRoutes } from './routes/hosts.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerStateRoutes } from './routes/state.js';
import { registerWizardRoutes } from './routes/wizard.js';
import { RunManager } from './runs.js';
import {
  type Handler,
  HttpError,
  type Route,
  type RouteCtx,
  type Router,
  safeMessage,
  type UiDeps,
} from './types.js';
import { WizardManager } from './web-wizard.js';

export const MAX_BODY_BYTES = 1024 * 1024;

export const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'";

const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  // same-origin：no-referrer 会让同源表单 POST（非 cors 模式）带 Origin: null，被 POST /auth 的来源检查拒绝；
  // 前端 fetch（cors 模式）不受影响。same-origin 下同源请求带正确 Origin，外部站点仍拿不到来源。
  'Referrer-Policy': 'same-origin',
} as const;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

export interface UiServerOptions {
  env: Env;
  /** 监听端口；0 表示随机 */
  port?: number;
  /** 前端构建产物目录；默认 <cli>/dist/ui */
  staticDir?: string;
  connect?: Connect;
  /** 只握手取主机指纹（不发凭据）；默认真实 SSH */
  fetchHostKey?: UiDeps['fetchHostKey'];
  playbooksRoot?: string;
  /** SSE 保活间隔（毫秒），默认 15 秒 */
  pingMs?: number;
  /** 指定启动 Token（测试用）；默认随机 */
  startToken?: string;
  /** 向导会话空闲时间（毫秒），默认 30 分钟 */
  wizardIdleMs?: number;
  /** 浏览器用启动 Token 登录成功时调用（CLI 在终端提示，便于看出链接被哪次打开用掉） */
  onLogin?: () => void;
  now?: () => number;
}

export interface UiServer {
  server: Server;
  port: number;
  startToken: string;
  /** 打开浏览器用的地址（带一次性启动 Token） */
  url: string;
  deps: UiDeps;
  /** 中止正在进行的运行、清理向导会话并关闭服务 */
  close(): Promise<void>;
}

/**
 * 前端构建产物的默认位置：与本文件同级目录的上一层的 ui/（dist/web/ → dist/ui/）；
 * 若不存在（例如用 tsx 跑 packages/cli/src/index.ts ui），回退检查 ../../dist/ui。
 */
export function defaultStaticDir(baseDir = dirname(fileURLToPath(import.meta.url))): string {
  const primary = resolve(baseDir, '..', 'ui');
  if (existsSync(primary)) return primary;
  const fallback = resolve(baseDir, '..', '..', 'dist', 'ui');
  if (existsSync(fallback)) return fallback;
  return primary;
}

class SimpleRouter implements Router {
  readonly routes: Route[] = [];
  add(method: string, pattern: string, handler: Handler): void {
    this.routes.push({ method, pattern, handler });
  }

  match(
    method: string,
    path: string,
  ): { handler: Handler; params: Record<string, string> } | undefined {
    const parts = path.split('/');
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const pat = r.pattern.split('/');
      if (pat.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (const [i, seg] of pat.entries()) {
        const actual = parts[i] as string;
        if (seg.startsWith(':')) {
          try {
            params[seg.slice(1)] = decodeURIComponent(actual);
          } catch {
            ok = false;
            break;
          }
        } else if (seg !== actual) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler: r.handler, params };
    }
    return undefined;
  }
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

const page = (title: string, text: string) =>
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title></head>` +
  `<body style="font-family:sans-serif;max-width:32em;margin:4em auto;padding:0 1em"><h1>${title}</h1><p>${text}</p></body></html>`;

const EXPIRED_TEXT =
  '链接已失效（一次性链接已被使用或服务已重启）。如果终端显示已自动打开浏览器，请切到那个浏览器窗口；' +
  '想在别的浏览器打开，请按 Ctrl+C 后用 vps-pilot ui --no-open 重新运行，再粘贴新打印的链接。';

/** “进入”页自动提交表单的脚本（CSP 不允许内联脚本，所以单独提供）。 */
export const AUTH_SCRIPT_PATH = '/auth-enter.js';
export const AUTH_SCRIPT = `(function () {
  var f = document.getElementById('enter');
  if (!f) return;
  var sent = false;
  var go = function () {
    if (sent) return;
    sent = true;
    var b = f.querySelector('button');
    if (b) b.disabled = true;
    f.submit();
  };
  // 浏览器预渲染时先不提交，等用户真正打开页面
  if (document.prerendering) document.addEventListener('prerenderingchange', go, { once: true });
  else go();
})();
`;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** GET /auth 返回的“进入”页：表单 POST 兑换 Token；脚本自动提交，失败时用户点按钮。 */
const enterPage = (token: string) =>
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>进入 vps-pilot</title>` +
  `<meta name="robots" content="noindex"></head>` +
  `<body style="font-family:sans-serif;max-width:32em;margin:4em auto;padding:0 1em"><h1>正在进入 vps-pilot…</h1>` +
  `<form id="enter" method="post" action="/auth"><input type="hidden" name="token" value="${escapeHtml(token)}">` +
  `<p>如果页面没有自动跳转，请点击：<button type="submit">进入</button></p></form>` +
  `<script src="${AUTH_SCRIPT_PATH}"></script></body></html>`;

/** 读取请求体（上限 1 MB）。超出时停止累积并抛 413。 */
function readBody(req: IncomingMessage): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return Promise.reject(new HttpError(413, 'E_TOO_LARGE', '请求体超过 1 MB 上限'));
  }
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c: Buffer) => {
      if (tooLarge) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(new HttpError(413, 'E_TOO_LARGE', '请求体超过 1 MB 上限'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!tooLarge) resolveBody(Buffer.concat(chunks));
    });
    req.on('error', (err) => reject(err));
  });
}

export async function startUiServer(opts: UiServerOptions): Promise<UiServer> {
  const auth = new AuthStore(opts.startToken);
  const runs = new RunManager(undefined, opts.now);
  const wizards = new WizardManager(opts.env, {
    idleMs: opts.wizardIdleMs,
    now: opts.now,
    playbooksRoot: opts.playbooksRoot,
  });
  const deps: UiDeps = {
    env: opts.env,
    runs,
    wizards,
    connect: opts.connect,
    fetchHostKey: opts.fetchHostKey,
    playbooksRoot: opts.playbooksRoot,
  };
  const router = new SimpleRouter();
  registerStateRoutes(router, deps);
  registerHostRoutes(router, deps);
  registerWizardRoutes(router, deps);
  registerRunRoutes(router, deps, opts.pingMs ?? 15_000);
  const staticDir = resolve(opts.staticDir ?? defaultStaticDir());

  let port = 0;
  const allowedHosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = () => new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  /** 303 回首页；带 session 时同时下发会话 cookie。 */
  const redirectHome = (res: ServerResponse, session?: string) => {
    res.writeHead(303, {
      ...(session
        ? {
            'Set-Cookie': `${sessionCookieName(port)}=${session}; HttpOnly; SameSite=Strict; Path=/`,
          }
        : {}),
      Location: '/',
      'Cache-Control': 'no-store',
    });
    res.end();
  };

  const serveStatic = (path: string, res: ServerResponse): void => {
    // 解码后规范化，且必须仍在 staticDir 内（防 ..、编码的 ..、绝对路径）
    let rel: string;
    try {
      rel = decodeURIComponent(path);
    } catch {
      sendHtml(res, 400, page('请求无效', '路径编码不正确'));
      return;
    }
    if (rel.includes('\0')) {
      sendHtml(res, 400, page('请求无效', '路径不合法'));
      return;
    }
    const file = resolve(join(staticDir, rel));
    const inside = file === staticDir || file.startsWith(staticDir + sep);
    let target: string | undefined;
    if (inside && existsSync(file) && statSync(file).isFile()) target = file;
    // 带扩展名的请求没有对应文件：404；其余（SPA 路由）回退 index.html
    else if (extname(rel)) {
      sendHtml(res, 404, page('找不到文件', '没有这个文件'));
      return;
    } else target = join(staticDir, 'index.html');
    if (!existsSync(target)) {
      sendHtml(
        res,
        200,
        page('界面资源未构建', '界面资源未构建，请运行 <code>pnpm build</code> 后重新打开。'),
      );
      return;
    }
    const data = readFileSync(target);
    res.writeHead(200, {
      'Content-Type': MIME[extname(target).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;

    // 防 DNS 重绑定：Host 必须是本机地址 + 本服务端口
    if (!allowedHosts().has(String(req.headers.host ?? '').toLowerCase())) {
      sendHtml(res, 403, page('拒绝访问', 'Host 头不合法'));
      return;
    }

    // 登录分两步：GET /auth 只显示“进入”页（不消耗 Token），页面自动 POST /auth 才兑换。
    // 浏览器在地址栏粘贴网址时会预加载（只发 GET），一次性 Token 若在 GET 上消耗，用户真正打开时就已作废。
    if (path === '/auth' && method === 'GET') {
      if (auth.isValidSession(parseCookie(req.headers.cookie, sessionCookieName(port)))) {
        redirectHome(res);
        return;
      }
      const token = url.searchParams.get('token');
      if (!auth.isStartTokenValid(token)) {
        sendHtml(res, 403, page('链接已失效', EXPIRED_TEXT));
        return;
      }
      sendHtml(res, 200, enterPage(token as string));
      return;
    }
    if (path === '/auth' && method === 'POST') {
      // 同一浏览器重复提交（自动提交 + 手动点按钮、两个标签页）：已登录就直接回首页
      if (auth.isValidSession(parseCookie(req.headers.cookie, sessionCookieName(port)))) {
        redirectHome(res);
        return;
      }
      const origin = req.headers.origin;
      if (origin !== undefined && !allowedOrigins().has(origin.toLowerCase())) {
        sendHtml(res, 403, page('拒绝访问', '请求来源不合法'));
        return;
      }
      let token: string | null = null;
      try {
        token = new URLSearchParams((await readBody(req)).toString('utf8')).get('token');
      } catch {
        token = null;
      }
      const session = auth.redeem(token);
      if (!session) {
        sendHtml(res, 403, page('链接已失效', EXPIRED_TEXT));
        return;
      }
      opts.onLogin?.();
      redirectHome(res, session);
      return;
    }
    if (path === AUTH_SCRIPT_PATH && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Length': Buffer.byteLength(AUTH_SCRIPT),
        'Cache-Control': 'no-store',
      });
      res.end(AUTH_SCRIPT);
      return;
    }

    if (!path.startsWith('/api/') && path !== '/api') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendHtml(res, 405, page('不支持的方法', '只支持 GET'));
        return;
      }
      serveStatic(path, res);
      return;
    }

    try {
      if (!auth.isValidSession(parseCookie(req.headers.cookie, sessionCookieName(port)))) {
        throw new HttpError(
          401,
          'E_UNAUTHORIZED',
          '未登录：请重新运行 vps-pilot ui 并用打印的链接打开',
        );
      }
      if (method !== 'GET') {
        const origin = req.headers.origin;
        if (req.headers['x-vp-request'] !== '1' || (origin && !allowedOrigins().has(origin))) {
          throw new HttpError(403, 'E_CSRF', '请求被拒绝（缺少 X-VP-Request 头或 Origin 不符）');
        }
      }
      const matched = router.match(method, path);
      if (!matched) throw new HttpError(404, 'E_NOT_FOUND', '没有这个接口');
      let cached: Record<string, unknown> | undefined;
      const ctx: RouteCtx = {
        req,
        res,
        params: matched.params,
        query: url.searchParams,
        async body() {
          if (cached) return cached;
          const buf = await readBody(req);
          const text = buf.toString('utf8').trim();
          if (!text) {
            cached = {};
            return cached;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            throw new HttpError(400, 'E_BAD_JSON', '请求体不是合法的 JSON');
          }
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new HttpError(400, 'E_BAD_JSON', '请求体应为 JSON 对象');
          }
          cached = parsed as Record<string, unknown>;
          return cached;
        },
        json: (status, data) => sendJson(res, status, data),
        noContent() {
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
        },
      };
      await matched.handler(ctx);
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) {
        if (err.status === 413) req.resume();
        sendJson(res, err.status, {
          error: { code: err.code, message: err.message, ...err.extra },
        });
      } else {
        // 不打印请求体；错误信息脱敏后返回
        sendJson(res, 500, {
          error: { code: 'E_INTERNAL', message: `服务内部错误：${safeMessage(err)}` },
        });
      }
    }
  };

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    // 只监听回环地址
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolveListen());
  });
  port = (server.address() as AddressInfo).port;

  return {
    server,
    port,
    startToken: auth.initialToken,
    url: `http://127.0.0.1:${port}/auth?token=${auth.initialToken}`,
    deps,
    close: async () => {
      const activeDone = runs.abortActive();
      wizards.closeAll();
      await activeDone;
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
