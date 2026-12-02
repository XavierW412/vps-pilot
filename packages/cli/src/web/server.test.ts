import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { safeEqual, sessionCookieName } from './auth.js';
import { AUTH_SCRIPT, CSP } from './server.js';
import { makeTestEnv, startTest, type TestClient } from './test-helpers.js';

const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.srv.close();
});

async function start(opts: { staticDir?: string; onLogin?: () => void } = {}, login = true) {
  const c = await startTest({ env: await makeTestEnv(), ...opts }, login);
  clients.push(c);
  return c;
}

/** 可以自定义 Host / 头的原始请求（fetch 不方便改 Host）。 */
function raw(
  c: TestClient,
  path: string,
  headers: Record<string, string>,
  method = 'GET',
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: c.srv.port, path, method, headers }, (res) => {
      let body = '';
      res.on('data', (d) => {
        body += d;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('鉴权', () => {
  it('safeEqual：相同为真，不同长度也不抛错', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });

  it('只监听 127.0.0.1', async () => {
    const c = await start();
    expect(c.srv.server.address()).toMatchObject({ address: '127.0.0.1' });
  });

  const postAuth = (c: TestClient, token: string, headers: Record<string, string> = {}) =>
    fetch(`${c.base}/auth`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams({ token }),
    });

  it('GET /auth 只显示进入页、不消耗 Token（浏览器预加载不会把链接用掉）', async () => {
    const c = await start({}, false);
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${c.base}/auth?token=${c.srv.startToken}`, { redirect: 'manual' });
      expect(r.status).toBe(200);
      expect(r.headers.get('set-cookie')).toBeNull();
      expect(r.headers.get('cache-control')).toBe('no-store');
      const html = await r.text();
      expect(html).toContain('method="post" action="/auth"');
      expect(html).toContain(`value="${c.srv.startToken}"`);
      expect(html).toContain('<script src="/auth-enter.js"></script>');
    }
    const js = await fetch(`${c.base}/auth-enter.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('javascript');
    expect(await js.text()).toContain('prerenderingchange');
    // 预加载过几次之后仍然能正常兑换
    expect((await postAuth(c, c.srv.startToken)).status).toBe(303);
  });

  it('POST /auth 换会话 cookie（HttpOnly + SameSite=Strict），303 到 /，之后可访问 API', async () => {
    const c = await start({}, false);
    const r = await postAuth(c, c.srv.startToken, { origin: c.base });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe('/');
    const cookie = r.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(new RegExp(`^${sessionCookieName(c.srv.port)}=[A-Za-z0-9_-]{40,};`));
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/');
    const ok = await fetch(`${c.base}/api/state`, {
      headers: { cookie: cookie.split(';')[0] as string },
    });
    expect(ok.status).toBe(200);
  });

  it('启动 Token 只能兑换一次；错误 Token / 来源不符 403 并给出中文提示', async () => {
    const c = await start({}, false);
    const bad = await fetch(`${c.base}/auth?token=nope`, { redirect: 'manual' });
    expect(bad.status).toBe(403);
    expect(await bad.text()).toContain('链接已失效');
    expect((await postAuth(c, 'nope')).status).toBe(403);
    expect(
      (await postAuth(c, c.srv.startToken, { origin: 'http://evil.example.com' })).status,
    ).toBe(403);
    const first = await postAuth(c, c.srv.startToken);
    expect(first.status).toBe(303);
    expect((await postAuth(c, c.srv.startToken)).status).toBe(403);
    const again = await fetch(`${c.base}/auth?token=${c.srv.startToken}`, { redirect: 'manual' });
    expect(again.status).toBe(403);
    expect(await again.text()).toContain('vps-pilot ui --no-open');
    const none = await fetch(`${c.base}/auth`, { redirect: 'manual' });
    expect(none.status).toBe(403);
  });

  it('已登录的浏览器再打开旧链接 → 直接回首页，不报“已失效”', async () => {
    const c = await start();
    const r = await fetch(`${c.base}/auth?token=${c.srv.startToken}`, {
      redirect: 'manual',
      headers: { cookie: c.cookie },
    });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe('/');
    expect(r.headers.get('set-cookie')).toBeNull();
  });

  it('POST /auth 带 Origin: null 被拒（所以响应头不能用 no-referrer）', async () => {
    const c = await start({}, false);
    expect((await postAuth(c, c.srv.startToken, { origin: 'null' })).status).toBe(403);
    expect((await postAuth(c, c.srv.startToken, { origin: c.base })).status).toBe(303);
  });

  it('已登录时重复 POST /auth 直接回首页；onLogin 只在真正兑换时调用一次', async () => {
    let logins = 0;
    const c = await start({ onLogin: () => logins++ }, false);
    const first = await postAuth(c, c.srv.startToken);
    expect(first.status).toBe(303);
    const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0] as string;
    const again = await postAuth(c, c.srv.startToken, { cookie });
    expect(again.status).toBe(303);
    expect(again.headers.get('set-cookie')).toBeNull();
    expect(logins).toBe(1);
  });

  it('进入页脚本：预渲染时不提交，激活后提交一次；普通打开立即提交', () => {
    const run = (prerendering: boolean) => {
      let submits = 0;
      let listener: (() => void) | undefined;
      const button = { disabled: false };
      const form = { submit: () => submits++, querySelector: () => button };
      const document = {
        prerendering,
        getElementById: (id: string) => (id === 'enter' ? form : null),
        addEventListener: (ev: string, fn: () => void) => {
          if (ev === 'prerenderingchange') listener = fn;
        },
      };
      new Function('document', AUTH_SCRIPT)(document);
      return { submits: () => submits, activate: () => listener?.(), button };
    };
    const normal = run(false);
    expect(normal.submits()).toBe(1);
    expect(normal.button.disabled).toBe(true);
    const pre = run(true);
    expect(pre.submits()).toBe(0);
    pre.activate();
    pre.activate();
    expect(pre.submits()).toBe(1);
  });

  it('/api 无 cookie 或 cookie 错误 → 401', async () => {
    const c = await start({}, false);
    expect((await fetch(`${c.base}/api/state`)).status).toBe(401);
    const bad = await fetch(`${c.base}/api/state`, {
      headers: { cookie: `${sessionCookieName(c.srv.port)}=forged` },
    });
    expect(bad.status).toBe(401);
    const body = (await bad.json()) as { error: { code: string } };
    expect(body.error.code).toBe('E_UNAUTHORIZED');
  });
});

describe('Host / Origin / CSRF', () => {
  it('Host 不是 127.0.0.1:<port> 或 localhost:<port> → 403；localhost 放行', async () => {
    const c = await start();
    const ck = { cookie: c.cookie };
    expect((await raw(c, '/api/state', { ...ck, host: 'evil.example.com' })).status).toBe(403);
    expect(
      (await raw(c, '/api/state', { ...ck, host: `127.0.0.1:${c.srv.port + 1}` })).status,
    ).toBe(403);
    expect((await raw(c, '/api/state', { ...ck, host: `localhost:${c.srv.port}` })).status).toBe(
      200,
    );
    // 静态页和 /auth 也检查 Host
    expect((await raw(c, '/', { host: 'evil.example.com' })).status).toBe(403);
    expect((await raw(c, '/auth?token=x', { host: 'evil.example.com' })).status).toBe(403);
  });

  it('非 GET 缺 X-VP-Request → 403；Origin 不符 → 403；符合则放行', async () => {
    const c = await start();
    const ck = { cookie: c.cookie, host: `127.0.0.1:${c.srv.port}` };
    const noHeader = await raw(c, '/api/wizard/x', ck, 'DELETE');
    expect(noHeader.status).toBe(403);
    expect(noHeader.body).toContain('E_CSRF');
    const badOrigin = await raw(
      c,
      '/api/wizard/x',
      { ...ck, 'x-vp-request': '1', origin: 'http://evil.com' },
      'DELETE',
    );
    expect(badOrigin.status).toBe(403);
    const wrongValue = await raw(c, '/api/wizard/x', { ...ck, 'x-vp-request': '0' }, 'DELETE');
    expect(wrongValue.status).toBe(403);
    // 通过 CSRF 检查后才会到业务（向导不存在 → 404）
    const good = await raw(
      c,
      '/api/wizard/x',
      { ...ck, 'x-vp-request': '1', origin: `http://localhost:${c.srv.port}` },
      'DELETE',
    );
    expect(good.status).toBe(404);
    const noOrigin = await raw(c, '/api/wizard/x', { ...ck, 'x-vp-request': '1' }, 'DELETE');
    expect(noOrigin.status).toBe(404);
  });
});

describe('请求体', () => {
  it('> 1 MB → 413；非 JSON → 400；空体视为 {}', async () => {
    const c = await start();
    const big = await c.api('/api/wizard/x/answer', {
      method: 'POST',
      body: JSON.stringify({ value: 'x'.repeat(2 * 1024 * 1024) }),
    });
    expect(big.status).toBe(413);
    // 不带 Content-Length 的分块上传也被拦住
    const bad = await c.api('/api/wizard/x/answer', { method: 'POST', body: 'not json' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('E_BAD_JSON');
    const arr = await c.api('/api/wizard/x/answer', { method: 'POST', body: '[1]' });
    expect(arr.status).toBe(400);
    // 空体：不报 400，业务层才报“缺少 value”
    const empty = await c.api('/api/wizard/x/answer', { method: 'POST', body: '' });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: { code: string } }).error.code).toBe('E_BAD_REQUEST');
  });

  it('未知接口 404 JSON', async () => {
    const c = await start();
    const r = await c.api('/api/nope');
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('E_NOT_FOUND');
  });
});

describe('静态文件', () => {
  function staticDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'vp-static-'));
    writeFileSync(join(dir, 'index.html'), '<html>SPA</html>');
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)');
    writeFileSync(join(tmpdir(), 'vp-secret-outside.txt'), 'secret');
    return dir;
  }

  it('/ 和未知路径回退 index.html；资源带正确类型；不需要 cookie', async () => {
    const c = await start({ staticDir: staticDir() }, false);
    const root = await fetch(`${c.base}/`);
    expect(await root.text()).toBe('<html>SPA</html>');
    expect(root.headers.get('content-type')).toContain('text/html');
    const spa = await fetch(`${c.base}/plans/home`);
    expect(await spa.text()).toBe('<html>SPA</html>');
    const js = await fetch(`${c.base}/assets/app.js`);
    expect(js.headers.get('content-type')).toContain('text/javascript');
    expect(await js.text()).toBe('console.log(1)');
    // 带扩展名但不存在：404，不回退
    expect((await fetch(`${c.base}/assets/missing.js`)).status).toBe(404);
  });

  it('拒绝跳出静态目录（.. 与编码的 ..）', async () => {
    const c = await start({ staticDir: staticDir() }, false);
    const ck = { host: `127.0.0.1:${c.srv.port}` };
    for (const p of [
      '/../vp-secret-outside.txt',
      '/%2e%2e/vp-secret-outside.txt',
      '/assets/..%2f..%2fvp-secret-outside.txt',
    ]) {
      const r = await raw(c, p, ck);
      expect(r.body).not.toContain('secret');
    }
  });

  it('所有响应带安全头', async () => {
    const c = await start({ staticDir: staticDir() });
    for (const path of ['/', '/api/state', '/api/none']) {
      const r = await c.api(path);
      expect(r.headers.get('content-security-policy')).toBe(CSP);
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('referrer-policy')).toBe('same-origin');
    }
    expect(CSP).toContain("default-src 'self'");
    expect(CSP).toContain("frame-ancestors 'none'");
  });

  it('没有构建产物时 / 返回中文提示页', async () => {
    const c = await start({ staticDir: join(tmpdir(), 'vp-no-such-dir-xyz') }, false);
    const r = await fetch(`${c.base}/`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('界面资源未构建，请运行');
  });
});
