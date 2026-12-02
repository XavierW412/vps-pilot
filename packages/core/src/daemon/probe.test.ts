import { EventEmitter } from 'node:events';
import { createServer as createHttps } from 'node:https';
import { type AddressInfo, createServer as createNet, type Server } from 'node:net';
import { createServer as createTls } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { TEST_CERT_1, TEST_KEY_1 } from '../cloudflare/test-fixtures.js';
import {
  httpProbe,
  isCloudflareOriginError,
  mapLimit,
  parseHostPort,
  tcpProbe,
  tlsProbe,
} from './probe.js';

const servers: Array<{ close: () => unknown }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});
const listen = (s: Server | ReturnType<typeof createTls> | ReturnType<typeof createHttps>) =>
  new Promise<number>((resolve) => {
    servers.push(s as { close: () => unknown });
    s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port));
  });

describe('parseHostPort', () => {
  it('主机名、IPv4、带方括号的 IPv6；端口 1–65535', () => {
    expect(parseHostPort('www.baidu.com:443')).toEqual({ host: 'www.baidu.com', port: 443 });
    expect(parseHostPort('223.5.5.5:443')).toEqual({ host: '223.5.5.5', port: 443 });
    expect(parseHostPort('[2400:3200::1]:443')).toEqual({ host: '2400:3200::1', port: 443 });
    for (const bad of ['a:0', 'a:65536', 'a', ':443', '2400:3200::1:443', '[::1]', 'a b:1']) {
      expect(parseHostPort(bad)).toBeUndefined();
    }
  });
});

describe('tcpProbe', () => {
  it('连接成功', async () => {
    const port = await listen(createNet((c) => c.end()));
    expect(await tcpProbe('127.0.0.1', port, 2000)).toBe('ok');
  });
});

describe('tcpProbe（注入连接函数）', () => {
  const fake = (
    act: (sock: EventEmitter & { setTimeout: (ms: number, cb: () => void) => void }) => void,
  ) =>
    (() => {
      const sock = Object.assign(new EventEmitter(), {
        destroy() {},
        setTimeout(_ms: number, cb: () => void) {
          (sock as unknown as { onTimeout: () => void }).onTimeout = cb;
        },
      });
      queueMicrotask(() => act(sock as never));
      return sock;
    }) as never;

  it('被拒绝 → ECONNREFUSED', async () => {
    const r = await tcpProbe(
      'h',
      1,
      1000,
      fake((s) => s.emit('error', Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))),
    );
    expect(r).toBe('ECONNREFUSED');
  });

  it('超时 → timeout', async () => {
    const r = await tcpProbe(
      'h',
      1,
      1000,
      fake((s) => (s as unknown as { onTimeout: () => void }).onTimeout()),
    );
    expect(r).toBe('timeout');
  });

  it('AbortSignal 取消挂起的连接', async () => {
    const ac = new AbortController();
    const p = tcpProbe(
      'h',
      1,
      10_000,
      fake(() => {
        ac.abort();
      }),
      ac.signal,
    );
    expect(await p).toBe('aborted');
  });
});

describe('tlsProbe', () => {
  const tlsServer = () => createTls({ key: TEST_KEY_1, cert: TEST_CERT_1 }, (s) => s.end());

  it('不验证证书：握手成功即 ok', async () => {
    const port = await listen(tlsServer());
    const r = await tlsProbe('127.0.0.1', port, 'whatever.test', 2000, { verify: false });
    expect(r.ok).toBe(true);
  });

  it('验证证书：域名匹配且受信任才 ok', async () => {
    const port = await listen(tlsServer());
    const ok = await tlsProbe('127.0.0.1', port, 'a.example.com', 2000, { ca: TEST_CERT_1 });
    expect(ok.ok).toBe(true);
    const bad = await tlsProbe('127.0.0.1', port, 'other.test', 2000, { ca: TEST_CERT_1 });
    expect(bad.ok).toBe(false);
    const untrusted = await tlsProbe('127.0.0.1', port, 'a.example.com', 2000);
    expect(untrusted.ok).toBe(false);
  });

  it('服务端不回应 → 握手超时', async () => {
    const port = await listen(createNet(() => {}));
    const r = await tlsProbe('127.0.0.1', port, 'a.example.com', 200, { verify: false });
    expect(r).toEqual({ ok: false, detail: 'TLS 握手超时' });
  });
});

describe('httpProbe', () => {
  it('任何状态码都算通', async () => {
    const port = await listen(
      createHttps({ key: TEST_KEY_1, cert: TEST_CERT_1 }, (_req, res) => {
        res.statusCode = 404;
        res.end('x');
      }),
    );
    const r = await httpProbe('127.0.0.1', port, 'a.example.com', 2000, { ca: TEST_CERT_1 });
    expect(r).toEqual({ ok: true, detail: 'HTTP 404' });
  });

  it('Cloudflare 回源失败（522 与 CF 502）判为不通；普通 502 仍算通', async () => {
    const mk = (status: number, server?: string) =>
      listen(
        createHttps({ key: TEST_KEY_1, cert: TEST_CERT_1 }, (_req, res) => {
          if (server) res.setHeader('server', server);
          res.statusCode = status;
          res.end('x');
        }),
      );
    const opts = { ca: TEST_CERT_1 };
    const p522 = await mk(522);
    expect(await httpProbe('127.0.0.1', p522, 'a.example.com', 2000, opts)).toEqual({
      ok: false,
      detail: 'Cloudflare 回源失败（HTTP 522）',
    });
    const p502cf = await mk(502, 'CloudFlare');
    expect(await httpProbe('127.0.0.1', p502cf, 'a.example.com', 2000, opts)).toEqual({
      ok: false,
      detail: 'Cloudflare 回源失败（HTTP 502）',
    });
    const p502 = await mk(502);
    expect(await httpProbe('127.0.0.1', p502, 'a.example.com', 2000, opts)).toEqual({
      ok: true,
      detail: 'HTTP 502',
    });
  });

  it('isCloudflareOriginError 判定表', () => {
    for (const c of [520, 521, 522, 523, 524, 525, 526, 530])
      expect(isCloudflareOriginError(c, undefined)).toBe(true);
    expect(isCloudflareOriginError(502, 'cloudflare')).toBe(true);
    expect(isCloudflareOriginError(503, 'Cloudflare')).toBe(true);
    expect(isCloudflareOriginError(504, 'CLOUDFLARE')).toBe(true);
    expect(isCloudflareOriginError(503, 'nginx')).toBe(false);
    expect(isCloudflareOriginError(404, 'cloudflare')).toBe(false);
    expect(isCloudflareOriginError(527, undefined)).toBe(false);
  });

  it('证书不受信任 → 失败', async () => {
    const port = await listen(
      createHttps({ key: TEST_KEY_1, cert: TEST_CERT_1 }, (_req, res) => res.end('x')),
    );
    expect((await httpProbe('127.0.0.1', port, 'a.example.com', 2000)).ok).toBe(false);
  });

  it('不回应 → 超时', async () => {
    const port = await listen(createNet(() => {}));
    const r = await httpProbe('127.0.0.1', port, 'a.example.com', 200);
    expect(r.ok).toBe(false);
  });
});

describe('mapLimit', () => {
  it('并发不超过上限且保持顺序', async () => {
    let running = 0;
    let max = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8], 4, async (n) => {
      running++;
      max = Math.max(max, running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14, 16]);
    expect(max).toBeLessThanOrEqual(4);
  });
});
