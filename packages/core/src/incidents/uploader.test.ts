import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IncidentBook } from './book.js';
import { buildIncidentBundle } from './export.js';
import { UPLOAD_LIMITS } from './limits.js';
import type { RunSummary } from './run-summary.js';
import { normalizeEndpoint, TelemetryStore } from './telemetry.js';
import { clampIncident, TelemetryUploader } from './uploader.js';

function setup(opts: { enabled?: boolean; endpoint?: string; runs?: RunSummary[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vp-up-'));
  const store = new TelemetryStore(dir);
  store.set({
    enabled: opts.enabled ?? true,
    ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
  });
  const book = new IncidentBook(join(dir, 'incidents'));
  book.record({
    scheme: { id: 'single-3xui', version: '0.1.0' },
    step: { key: 'common/init', originVersion: '1.0.0' },
    env: {},
    errorCode: 'E_PKG',
    errorMessage: 'apt failed',
    symptom: 'x',
    resolved: false,
  });
  const calls: Array<{ url: string; body: { incidents?: unknown[]; runs?: unknown[] } }> = [];
  let respond: () => Response | Promise<Response> = () => new Response('{}', { status: 200 });
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return respond();
  }) as unknown as typeof fetch;
  const run: RunSummary = {
    runId: 'r-0123456789abcdef0123',
    at: '2026-12-01T00:00:00.000Z',
    scheme: { id: 'single-3xui', version: '0.1.0' },
    topology: 'single',
    features: {},
    roles: 1,
    ok: true,
    durationSec: 10,
    steps: [],
  };
  const uploader = new TelemetryUploader({
    store,
    buildBundle: (since) =>
      buildIncidentBundle(book, { dir, since, playbooks: { 'single-3xui': '0.1.0' } }),
    collectRuns: () => opts.runs ?? [run],
    installId: 'install-1234567890',
    fetch: fetchImpl,
    now: () => new Date('2099-01-01T12:00:00.000Z'),
    defaultEndpoint: undefined,
  });
  return {
    book,
    store,
    uploader,
    calls,
    setRespond: (f: typeof respond) => {
      respond = f;
    },
  };
}

describe('TelemetryUploader', () => {
  it('没有开启：不发送', async () => {
    const t = setup({ enabled: false, endpoint: 'https://srv.example.net' });
    const r = await t.uploader.upload();
    expect(r.status).toBe('disabled');
    expect(t.calls).toHaveLength(0);
  });

  it('没有 endpoint：跳过并提示服务尚未配置', async () => {
    const t = setup();
    const r = await t.uploader.upload();
    expect(r.status).toBe('no-endpoint');
    expect(r.message).toContain('上报服务尚未配置');
    expect(t.calls).toHaveLength(0);
  });

  it('上传错题和运行摘要，成功后写 lastUploadAt，下次只上传新内容', async () => {
    const t = setup({ endpoint: 'https://srv.example.net' });
    const r = await t.uploader.upload();
    expect(r).toMatchObject({ status: 'uploaded', incidents: 1, runs: 1 });
    expect(t.calls.map((c) => c.url)).toEqual([
      'https://srv.example.net/v1/incidents',
      'https://srv.example.net/v1/telemetry',
    ]);
    expect(t.store.get().lastUploadAt).toBe('2099-01-01T12:00:00.000Z');
    // lastUploadAt 之后没有更新的错题；运行摘要由 collectRuns(since) 决定（此处桩总是返回 1 条）
    expect(t.uploader.plan().incidentCount).toBe(0);
  });

  it('dry-run 的 plan 不发请求、不改 lastUploadAt', () => {
    const t = setup({ endpoint: 'https://srv.example.net' });
    const p = t.uploader.plan();
    expect(p.incidentCount).toBe(1);
    expect(p.runCount).toBe(1);
    expect(t.calls).toHaveLength(0);
    expect(t.store.get().lastUploadAt).toBeUndefined();
  });

  it('分批：运行摘要超过 100 条拆成多个请求', async () => {
    const runs = Array.from({ length: 230 }, (_, i) => ({
      runId: `r-${String(i).padStart(20, '0')}`,
      at: '2026-12-01T00:00:00.000Z',
      scheme: { id: 's', version: '1' },
      topology: 'single',
      features: {},
      roles: 1,
      ok: true,
      durationSec: 1,
      steps: [],
    }));
    const t = setup({ endpoint: 'https://srv.example.net', runs });
    await t.uploader.upload();
    const sizes = t.calls
      .filter((c) => c.url.endsWith('/telemetry'))
      .map((c) => c.body.runs?.length);
    expect(sizes).toEqual([100, 100, 30]);
  });

  it('422 / 4xx：不重试、不更新 lastUploadAt，并给出原因（不含内容）', async () => {
    const t = setup({ endpoint: 'https://srv.example.net' });
    t.setRespond(
      () =>
        new Response(
          JSON.stringify({
            error: { code: 'E_SENSITIVE', message: '有敏感文本', path: 'incidents[0].symptom' },
          }),
          { status: 422 },
        ),
    );
    const r = await t.uploader.upload();
    expect(r.status).toBe('rejected');
    expect(r.message).toContain('E_SENSITIVE');
    expect(r.message).toContain('incidents[0].symptom');
    expect(t.calls).toHaveLength(2); // 错题批被拒后运行摘要仍会发送
    expect(t.store.get().lastUploadAt).toBeUndefined();
  });

  it('网络错误 / 5xx / 429：静默放弃，下次再试', async () => {
    const t = setup({ endpoint: 'https://srv.example.net' });
    t.setRespond(() => {
      throw new Error('ECONNRESET');
    });
    expect((await t.uploader.upload()).status).toBe('network-error');
    t.setRespond(() => new Response('', { status: 503 }));
    expect((await t.uploader.upload()).status).toBe('network-error');
    t.setRespond(() => new Response('{}', { status: 429 }));
    expect((await t.uploader.upload()).status).toBe('network-error');
    expect(t.store.get().lastUploadAt).toBeUndefined();
  });

  it('ignoreEnabled：手动上传不要求已开启', async () => {
    const t = setup({ enabled: false, endpoint: 'https://srv.example.net' });
    expect((await t.uploader.upload({ ignoreEnabled: true })).status).toBe('uploaded');
  });

  it('没有新内容：nothing', async () => {
    const t = setup({ endpoint: 'https://srv.example.net', runs: [] });
    await t.uploader.upload();
    expect((await t.uploader.upload()).status).toBe('nothing');
  });

  it('上传内容里不含本机路径 / 密钥库内容（只有脱敏后的错题与摘要）', async () => {
    const t = setup({ endpoint: 'https://srv.example.net' });
    await t.uploader.upload();
    const all = JSON.stringify(t.calls);
    expect(all).not.toContain(tmpdir());
  });
});

describe('超限内容与被拒批次', () => {
  const huge = (book: IncidentBook) =>
    book.record({
      scheme: { id: 'single-3xui', version: '0.1.0' },
      step: { key: 'common/huge', originVersion: '1.0.0' },
      env: {},
      errorCode: 'E_HUGE',
      errorMessage: 'huge',
      symptom: `START${'y'.repeat(9000)}END`,
      resolved: true,
      rootCause: 'r'.repeat(5000),
      notes: 'n'.repeat(5000),
      fixCommands: Array.from({ length: 60 }, () => `echo ${'c'.repeat(3000)}`),
    });

  it('症状 > 8000、命令 > 50 条也按服务端上限截断后上传（症状保留末尾）', async () => {
    const t = setup({ endpoint: 'https://srv.example.net' });
    huge(t.book);
    const plan = t.uploader.plan();
    const inc = plan.incidentBundles[0]?.incidents.find((i) => i.errorCode === 'E_HUGE');
    expect(inc?.symptom.length).toBe(UPLOAD_LIMITS.symptom);
    expect(inc?.symptom.endsWith('END')).toBe(true);
    expect(inc?.symptom.startsWith('START')).toBe(false);
    expect(inc?.rootCause.length).toBe(UPLOAD_LIMITS.rootCause);
    expect(inc?.fix.notes.length).toBe(UPLOAD_LIMITS.fixNotes);
    expect(inc?.fix.commands).toHaveLength(UPLOAD_LIMITS.fixCommands);
    expect(inc?.fix.commands.every((c) => c.length <= UPLOAD_LIMITS.fixCommand)).toBe(true);
    expect((await t.uploader.upload()).status).toBe('uploaded');
  });

  it('clampIncident 把过长的 category 换成 unknown', () => {
    const t = setup({ endpoint: 'https://srv.example.net' });
    const base = t.uploader.plan().incidentBundles[0]?.incidents[0];
    expect(base).toBeDefined();
    if (!base) return;
    const out = clampIncident({ ...base, category: 'z'.repeat(40) as never });
    expect(out.category).toBe('unknown');
  });

  it('错题批被拒时运行摘要照发，结果仍是 rejected 且不更新 lastUploadAt', async () => {
    const t = setup({ endpoint: 'https://srv.example.net' });
    t.setRespond(() => new Response('{}', { status: 400 }));
    const r = await t.uploader.upload();
    expect(r.status).toBe('rejected');
    expect(t.calls.map((c) => c.url)).toEqual([
      'https://srv.example.net/v1/incidents',
      'https://srv.example.net/v1/telemetry',
    ]);
    expect(t.store.get().lastUploadAt).toBeUndefined();
  });
});

describe('normalizeEndpoint', () => {
  it('只接受 https，去掉末尾斜杠和查询串', () => {
    expect(normalizeEndpoint('https://srv.example.net/')).toBe('https://srv.example.net');
    expect(normalizeEndpoint('https://srv.example.net/api/?a=1#x')).toBe(
      'https://srv.example.net/api',
    );
    expect(() => normalizeEndpoint('http://srv.example.net')).toThrow('https');
    expect(() => normalizeEndpoint('ftp://x.y')).toThrow();
    expect(() => normalizeEndpoint('not a url')).toThrow();
    expect(() => normalizeEndpoint('https://u:p@srv.example.net')).toThrow('用户名');
  });
});

describe('TelemetryStore 读取手动改过的地址', () => {
  it('非 https 视为未配置，尾斜杠被去掉', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-up-'));
    const store = new TelemetryStore(dir);
    writeFileSync(
      join(dir, 'telemetry.json'),
      JSON.stringify({ enabled: true, endpoint: 'http://srv.example.net' }),
    );
    expect(store.get().endpoint).toBeUndefined();
    writeFileSync(
      join(dir, 'telemetry.json'),
      JSON.stringify({ enabled: true, endpoint: 'https://srv.example.net/' }),
    );
    expect(store.get().endpoint).toBe('https://srv.example.net');
  });

  it('uploader 对 http 地址不发请求（no-endpoint）', async () => {
    const { uploader, store, calls } = setup({ endpoint: 'https://srv.example.net' });
    writeFileSync(
      join(
        (store as unknown as { path: string }).path.replace(/telemetry\.json$/, ''),
        'telemetry.json',
      ),
      JSON.stringify({ enabled: true, endpoint: 'http://srv.example.net' }),
    );
    const r = await uploader.upload();
    expect(r.status).toBe('no-endpoint');
    expect(calls).toHaveLength(0);
  });
});
