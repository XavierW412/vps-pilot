import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'vp_session';

export function sessionCookieName(port: number): string {
  return `${SESSION_COOKIE}_${port}`;
}

/** 常量时间比较两个字符串（先各自取 sha256，保证长度相同，不泄露长度差异）。 */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

/** 启动 Token（一次性）→ 会话 Token（cookie）。 */
export class AuthStore {
  /** 启动时打印 / 打开的一次性 Token（兑换后作废） */
  readonly initialToken: string;
  private startToken: string | null;
  private readonly sessions = new Set<string>();

  constructor(startToken: string = newToken()) {
    this.initialToken = startToken;
    this.startToken = startToken;
  }

  /** 启动 Token 是否仍然有效（不消耗）。GET /auth 只用它判断，避免浏览器预加载把 Token 用掉。 */
  isStartTokenValid(token: string | null | undefined): boolean {
    return !!token && this.startToken !== null && safeEqual(token, this.startToken);
  }

  /** 启动 Token 换会话 Token；成功后启动 Token 立即作废。失败返回 null。 */
  redeem(token: string | null | undefined): string | null {
    if (!token || this.startToken === null || !safeEqual(token, this.startToken)) return null;
    this.startToken = null;
    const session = newToken();
    this.sessions.add(session);
    return session;
  }

  /** 校验会话 Token（对每个已登记的会话都做常量时间比较）。 */
  isValidSession(token: string | undefined): boolean {
    if (!token) return false;
    let ok = false;
    for (const s of this.sessions) if (safeEqual(token, s)) ok = true;
    return ok;
  }
}

/** 从 Cookie 头里取某个 cookie 的值。 */
export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}
