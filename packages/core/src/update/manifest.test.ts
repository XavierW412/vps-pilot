import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TelemetryStore } from '../incidents/telemetry.js';
import {
  cachedNoticeLine,
  clearManifestCache,
  compareVersions,
  loadManifest,
  loadManifestResult,
  noticesFor,
  readCachedManifest,
  sanitizeText,
} from './manifest.js';

const manifest = {
  latestCli: '0.3.0',
  minCli: '0.1.0',
  playbooks: { 'single-3xui': '0.2.0', 'common/init': '1.0.0' },
  notices: [
    { id: 'n1', level: 'warn', text: '维护公告', until: '2999-01-01' },
    { id: 'n2', level: 'info', text: '过期公告', until: '2020-01-01' },
  ],
};
const okFetch = (calls: string[]) =>
  (async (url: string) => {
    calls.push(url);
    return new Response(JSON.stringify(manifest), { status: 200 });
  }) as unknown as typeof fetch;

describe('compareVersions', () => {
  it('按数字比较', () => {
    expect(compareVersions('0.1.0', '0.2.0')).toBeLessThan(0);
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('v1.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.0-beta', '1.0.0')).toBeLessThan(0);
    expect(compareVersions('1.0.0', '1.0.0-beta')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta', '1.0.0-rc.1')).toBe(0);
    expect(compareVersions('1.0.1-beta', '1.0.0')).toBeGreaterThan(0);
  });
});

describe('loadManifest', () => {
  it('没有 endpoint：不发请求', async () => {
    const calls: string[] = [];
    const m = await loadManifest({
      endpoint: undefined,
      dir: mkdtempSync(join(tmpdir(), 'vp-m-')),
      fetch: okFetch(calls),
    });
    expect(m).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('拉取后缓存 24 小时；过期后重新拉取；force 忽略缓存', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-m-'));
    const calls: string[] = [];
    const base = { endpoint: 'https://srv.example.net/', dir, fetch: okFetch(calls) };
    const t0 = new Date('2026-12-01T00:00:00.000Z');
    expect(await loadManifest({ ...base, now: () => t0 })).toMatchObject({ latestCli: '0.3.0' });
    expect(calls).toEqual(['https://srv.example.net/v1/manifest']);
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'manifest.json')).mode & 0o777).toBe(0o600);
    }
    await loadManifest({ ...base, now: () => new Date('2026-12-01T23:00:00.000Z') });
    expect(calls).toHaveLength(1);
    await loadManifest({ ...base, now: () => new Date('2026-12-02T01:00:00.000Z') });
    expect(calls).toHaveLength(2);
    await loadManifest({ ...base, force: true, now: () => t0 });
    expect(calls).toHaveLength(3);
  });

  it('网络失败 / 超时 / 响应格式不对：退回旧缓存，没有缓存则 undefined，且不写缓存', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-m-'));
    const boom = (async () => {
      throw new Error('timeout');
    }) as unknown as typeof fetch;
    expect(
      await loadManifest({ endpoint: 'https://s.example.net', dir, fetch: boom }),
    ).toBeUndefined();
    const garbage = (async () =>
      new Response('{"x":1}', { status: 200 })) as unknown as typeof fetch;
    expect(
      await loadManifest({ endpoint: 'https://s.example.net', dir, fetch: garbage }),
    ).toBeUndefined();
    expect(existsSync(join(dir, 'manifest.json'))).toBe(false);
    await loadManifest({
      endpoint: 'https://s.example.net',
      dir,
      fetch: okFetch([]),
      now: () => new Date('2026-01-01'),
    });
    const stale = await loadManifest({
      endpoint: 'https://s.example.net',
      dir,
      fetch: boom,
      now: () => new Date('2026-06-01'),
    });
    expect(stale?.latestCli).toBe('0.3.0');
  });

  it('请求带 5 秒超时信号', async () => {
    let signal: AbortSignal | undefined;
    const f = (async (_u: string, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return new Response(JSON.stringify(manifest));
    }) as unknown as typeof fetch;
    await loadManifest({
      endpoint: 'https://s.example.net',
      dir: mkdtempSync(join(tmpdir(), 'vp-m-')),
      fetch: f,
    });
    expect(signal).toBeDefined();
  });
});

describe('noticesFor', () => {
  it('新 CLI 版本、剧本更新、公告；过期公告不显示；严重的在前', () => {
    const list = noticesFor(ManifestLike(), {
      cliVersion: '0.2.0',
      playbooks: { 'single-3xui': '0.1.0', 'common/init': '1.0.0' },
      now: new Date('2026-12-01'),
    });
    expect(list.map((n) => n.text)).toEqual([
      '维护公告',
      '有新版本 0.3.0（当前 0.2.0）',
      '剧本 single-3xui 有新版本 0.2.0（当前 0.1.0）',
    ]);
    expect(list[0]?.level).toBe('warn');
  });

  it('低于 minCli：critical', () => {
    const list = noticesFor(ManifestLike(), { cliVersion: '0.0.9', playbooks: {} });
    expect(list[0]?.level).toBe('critical');
  });

  it('已是最新：没有版本提示', () => {
    const list = noticesFor(ManifestLike({ notices: [] }), {
      cliVersion: '0.3.0',
      playbooks: { 'single-3xui': '0.2.0' },
    });
    expect(list).toEqual([]);
  });

  it('服务端文本去掉控制字符（防终端转义注入）', () => {
    expect(sanitizeText('a\u001b[31mred\u0007\nb')).toBe('a [31mred b');
    const list = noticesFor(
      ManifestLike({ notices: [{ id: 'x', level: 'info', text: '\u001b]0;pwn\u0007hi' }] }),
      { cliVersion: '0.3.0', playbooks: {} },
    );
    expect(list[0]?.text).not.toMatch(/\p{Cc}/u);
  });
});

describe('cachedNoticeLine', () => {
  it('只读缓存：没有缓存不报错也不发请求；有提示时合成一行', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-m-'));
    expect(cachedNoticeLine(dir, { cliVersion: '0.1.0', playbooks: {} })).toBeUndefined();
    new TelemetryStore(dir).set({ endpoint: 'https://s.example.net' });
    await loadManifest({ endpoint: 'https://s.example.net', dir, fetch: okFetch([]) });
    expect(readCachedManifest(dir)?.manifest.latestCli).toBe('0.3.0');
    const line = cachedNoticeLine(dir, { cliVersion: '0.1.0', playbooks: {} });
    expect(line).toContain('维护公告');
    expect(line).toContain('另有');
    expect(readFileSync(join(dir, 'manifest.json'), 'utf8')).toContain('latestCli');
  });
});

describe('loadManifestResult 来源', () => {
  it('fresh -> cache -> 过期后联网失败为 stale', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-m-'));
    const base = { dir, endpoint: 'https://a.example.net' };
    const t0 = new Date('2026-12-01T00:00:00.000Z');
    expect((await loadManifestResult({ ...base, fetch: okFetch([]), now: () => t0 }))?.source).toBe(
      'fresh',
    );
    expect((await loadManifestResult({ ...base, fetch: okFetch([]), now: () => t0 }))?.source).toBe(
      'cache',
    );
    const down = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const r = await loadManifestResult({
      ...base,
      fetch: down,
      now: () => new Date('2026-12-05T00:00:00.000Z'),
    });
    expect(r?.source).toBe('stale');
    expect(r?.fetchedAt).toBe(t0.toISOString());
  });
});

describe('缓存绑定 endpoint', () => {
  it('endpoint 变了视为未命中并重新拉取；只读缓存也不再返回旧地址的内容', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-m-'));
    const calls: string[] = [];
    const base = { dir, fetch: okFetch(calls) };
    await loadManifest({ ...base, endpoint: 'https://a.example.net' });
    await loadManifest({ ...base, endpoint: 'https://a.example.net/' });
    expect(calls).toEqual(['https://a.example.net/v1/manifest']);
    await loadManifest({ ...base, endpoint: 'https://b.example.net' });
    expect(calls).toHaveLength(2);
    expect(readCachedManifest(dir, 'https://a.example.net')).toBeUndefined();
    expect(readCachedManifest(dir, 'https://b.example.net')).toBeDefined();
    new TelemetryStore(dir).set({ endpoint: 'https://a.example.net' });
    expect(cachedNoticeLine(dir, { cliVersion: '0.1.0', playbooks: {} })).toBeUndefined();
  });

  it('非 https 的 endpoint 不发请求；clearManifestCache 删除缓存', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-m-'));
    const calls: string[] = [];
    expect(
      await loadManifest({ dir, endpoint: 'http://a.example.net', fetch: okFetch(calls) }),
    ).toBeUndefined();
    expect(calls).toHaveLength(0);
    await loadManifest({ dir, endpoint: 'https://a.example.net', fetch: okFetch(calls) });
    expect(existsSync(join(dir, 'manifest.json'))).toBe(true);
    clearManifestCache(dir);
    expect(existsSync(join(dir, 'manifest.json'))).toBe(false);
    clearManifestCache(dir);
  });
});

function ManifestLike(over: Partial<typeof manifest> = {}) {
  return { ...manifest, ...over } as Parameters<typeof noticesFor>[0];
}
