import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, request, setFetch } from './api.js';

afterEach(() => setFetch(undefined));

function mockFetch(res: Response) {
  const fn = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => res);
  setFetch(fn as unknown as typeof fetch);
  return fn;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('request', () => {
  it('所有请求带 X-VP-Request 与同源 cookie 设置', async () => {
    const fn = mockFetch(json(200, { ok: 1 }));
    await request('GET', '/api/state');
    const init = fn.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>)['X-VP-Request']).toBe('1');
    expect(init.credentials).toBe('same-origin');
  });

  it('POST 发送 JSON 体', async () => {
    const fn = mockFetch(json(200, { runId: 'r' }));
    await api.startRun('home', 'deploy');
    const [url, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/runs');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ plan: 'home', action: 'deploy' });
    expect((init.headers as Record<string, string>)['Content-Type']).toContain('application/json');
  });

  it('路径参数会编码', async () => {
    const fn = mockFetch(json(200, {}));
    await api.plan('a/b c');
    expect(fn.mock.calls[0]?.[0]).toBe('/api/plans/a%2Fb%20c');
  });

  it('204 返回 undefined', async () => {
    mockFetch(new Response(null, { status: 204 }));
    await expect(api.removeHost('x')).resolves.toBeUndefined();
  });

  it('错误体转换为 ApiError（含附加字段）', async () => {
    mockFetch(
      json(409, {
        error: { code: 'E_HOSTKEY_CONFIRM', message: '请确认', fingerprint: 'SHA256:x' },
      }),
    );
    const e = await request('POST', '/api/hosts', {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    const err = e as ApiError;
    expect(err.code).toBe('E_HOSTKEY_CONFIRM');
    expect(err.message).toBe('请确认');
    expect(err.status).toBe(409);
    expect(err.extra.fingerprint).toBe('SHA256:x');
  });

  it('非 JSON 错误体给出默认错误', async () => {
    mockFetch(new Response('<html>403</html>', { status: 403 }));
    const err = (await request('GET', '/api/x').catch((x: unknown) => x)) as ApiError;
    expect(err.code).toBe('E_HTTP_403');
    expect(err.message).toContain('403');
  });

  it('401 给出会话失效提示', async () => {
    mockFetch(new Response('', { status: 401 }));
    const err = (await request('GET', '/api/x').catch((x: unknown) => x)) as ApiError;
    expect(err.code).toBe('E_UNAUTHORIZED');
    expect(err.message).toContain('vps-pilot ui');
  });

  it('网络失败转成 E_NETWORK', async () => {
    setFetch((async () => {
      throw new TypeError('fail');
    }) as unknown as typeof fetch);
    const err = (await request('GET', '/api/x').catch((x: unknown) => x)) as ApiError;
    expect(err.code).toBe('E_NETWORK');
  });
});
