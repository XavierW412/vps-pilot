import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DeploymentStore,
  HostStore,
  IncidentBook,
  PlanStore,
  TelemetryStore,
} from '@vps-pilot/core';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  registerVersionCommand,
  telemetryStatusText,
  uploadConfirmText,
} from './commands/incidents.js';
import { checkUpdates, makeUploader, uploadInBackground, uploadPlanJson } from './upload.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-cli-up-'));
  const incidents = new IncidentBook(join(dir, 'incidents'));
  const hosts = new HostStore(dir);
  hosts.upsert({
    id: 'tokyo-1',
    address: 'vps.example.net',
    sshPort: 22,
    username: 'deploy',
    auth: 'password',
    createdAt: '',
  });
  incidents.record({
    scheme: { id: 'single-3xui', version: '0.1.0' },
    step: { key: 'common/init/apt-prepare', originVersion: '1.0.0' },
    env: {},
    errorCode: 'E_PKG_UPDATE',
    errorMessage: 'apt failed on vps.example.net',
    symptom: 'cannot reach vps.example.net or 203.0.113.7',
    resolved: false,
  });
  // 一次已结束的运行
  const deployments = new DeploymentStore(dir);
  const rec = deployments.recorder({ hostId: 'tokyo-1', schemeId: 'single-3xui' }, 'run-1');
  rec.event({
    type: 'run_start',
    scheme: 'single-3xui',
    schemeVersion: '0.1.0',
    host: 'tokyo-1',
    hosts: { main: 'tokyo-1' },
    options: {},
  });
  rec.event({ type: 'run_end', ok: true });
  return {
    dir,
    incidents,
    hosts,
    plans: new PlanStore(dir),
    deployments,
  };
}

const saved = process.env.VPS_PILOT_DEBUG;
afterEach(() => {
  if (saved === undefined) delete process.env.VPS_PILOT_DEBUG;
  else process.env.VPS_PILOT_DEBUG = saved;
});

function recordingFetch(status = 200) {
  const calls: Array<{ url: string; body: string }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: String(init?.body ?? '') });
    return new Response('{}', { status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('makeUploader / uploadPlanJson', () => {
  it('内容里没有主机地址和 IP；包含错题和运行摘要', () => {
    const env = setup();
    new TelemetryStore(env.dir).set({ endpoint: 'https://srv.example.net' });
    const plan = makeUploader(env).plan();
    expect(plan.incidentCount).toBe(1);
    expect(plan.runCount).toBe(1);
    const json = uploadPlanJson(plan);
    expect(json).toContain('/v1/incidents');
    expect(json).toContain('/v1/telemetry');
    expect(json).not.toContain('vps.example.net');
    expect(json).not.toContain('203.0.113.7');
    expect(json).not.toContain('tokyo-1');
  });
});

describe('uploadInBackground', () => {
  it('没有开启：不发请求', async () => {
    const env = setup();
    new TelemetryStore(env.dir).set({ endpoint: 'https://srv.example.net' });
    const { f, calls } = recordingFetch();
    await uploadInBackground(env, { fetch: f });
    expect(calls).toHaveLength(0);
  });

  it('开启但没有 endpoint：不发请求', async () => {
    const env = setup();
    new TelemetryStore(env.dir).set({ enabled: true });
    const { f, calls } = recordingFetch();
    await uploadInBackground(env, { fetch: f });
    expect(calls).toHaveLength(0);
  });

  it('开启且有 endpoint：上传并刷新更新提示缓存', async () => {
    const env = setup();
    new TelemetryStore(env.dir).set({ enabled: true, endpoint: 'https://srv.example.net' });
    const { f, calls } = recordingFetch();
    await uploadInBackground(env, { fetch: f });
    const urls = calls.map((c) => c.url);
    expect(urls).toContain('https://srv.example.net/v1/incidents');
    expect(urls).toContain('https://srv.example.net/v1/telemetry');
    expect(new TelemetryStore(env.dir).get().lastUploadAt).toBeDefined();
  });

  it('失败不抛错；只有调试模式才提示', async () => {
    const env = setup();
    new TelemetryStore(env.dir).set({ enabled: true, endpoint: 'https://srv.example.net' });
    const { f } = recordingFetch(422);
    const messages: string[] = [];
    delete process.env.VPS_PILOT_DEBUG;
    await expect(
      uploadInBackground(env, { fetch: f, onMessage: (m) => messages.push(m) }),
    ).resolves.toBeUndefined();
    expect(messages).toHaveLength(0);
    process.env.VPS_PILOT_DEBUG = '1';
    await uploadInBackground(env, { fetch: f, onMessage: (m) => messages.push(m) });
    expect(messages.join('\n')).toContain('上报未完成');
    expect(new TelemetryStore(env.dir).get().lastUploadAt).toBeUndefined();
  });

  it('网络不通：不再请求 manifest', async () => {
    const env = setup();
    new TelemetryStore(env.dir).set({ enabled: true, endpoint: 'https://srv.example.net' });
    const urls: string[] = [];
    const f = (async (url: string) => {
      urls.push(url);
      throw new Error('offline');
    }) as unknown as typeof fetch;
    await uploadInBackground(env, { fetch: f });
    expect(urls).toHaveLength(1);
    expect(urls.some((u) => u.endsWith('/v1/manifest'))).toBe(false);
  });

  it('环境损坏（目录不存在）也不抛错', async () => {
    await expect(
      uploadInBackground({ ...setup(), dir: '/nonexistent/vp' } as never, {
        fetch: recordingFetch().f,
      }),
    ).resolves.toBeUndefined();
  });
});

describe('checkUpdates', () => {
  it('联网失败退回过期缓存：不算 fetched，带上缓存时间', async () => {
    const env = setup();
    new TelemetryStore(env.dir).set({ endpoint: 'https://srv.example.net' });
    writeFileSync(
      join(env.dir, 'manifest.json'),
      JSON.stringify({
        endpoint: 'https://srv.example.net',
        fetchedAt: '2020-01-01T00:00:00.000Z',
        manifest: { latestCli: '9.0.0', minCli: '0.0.1', playbooks: {}, notices: [] },
      }),
    );
    const f = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const r = await checkUpdates(env, { fetch: f });
    expect(r.fetched).toBe(false);
    expect(r.staleSince).toBe('2020-01-01T00:00:00.000Z');
    expect(r.notices.length).toBeGreaterThan(0);
  });

  it('没有 endpoint：不联网', async () => {
    const env = setup();
    const { f, calls } = recordingFetch();
    const r = await checkUpdates(env, { fetch: f });
    expect(r).toEqual({ notices: [], fetched: false });
    expect(calls).toHaveLength(0);
  });

  it('有 endpoint：显示新版本和公告', async () => {
    const env = setup();
    new TelemetryStore(env.dir).set({ endpoint: 'https://srv.example.net' });
    const f = (async () =>
      new Response(
        JSON.stringify({
          latestCli: '9.0.0',
          minCli: '0.0.1',
          playbooks: {},
          notices: [{ id: 'a', level: 'info', text: '公告' }],
        }),
      )) as unknown as typeof fetch;
    const r = await checkUpdates(env, { fetch: f });
    expect(r.fetched).toBe(true);
    expect(r.notices.map((n) => n.text)).toEqual(
      expect.arrayContaining(['公告', expect.stringContaining('9.0.0')]),
    );
  });
});

describe('telemetryStatusText', () => {
  it('开启但没有 endpoint 时提示未配置', () => {
    expect(telemetryStatusText({ enabled: true })).toContain('上报服务尚未配置');
    expect(
      telemetryStatusText({ enabled: true, endpoint: 'https://srv.example.net' }),
    ).not.toContain('尚未配置');
  });
});

describe('手动上传确认摘要', () => {
  it('包含条数和错题摘要，且不含主机地址', () => {
    const env = setup();
    new TelemetryStore(env.dir).set({ endpoint: 'https://srv.example.net' });
    const plan = makeUploader(env).plan();
    const text = uploadConfirmText(plan, plan.endpoint);
    expect(text).toContain('将上传错题 1 条');
    expect(text).toContain('E_PKG_UPDATE');
    expect(text).toContain('--dry-run');
    expect(text).not.toContain('vps.example.net');
  });
});

describe('update-check 命令', () => {
  afterEach(() => vi.unstubAllGlobals());
  const run = async (name: string, env: ReturnType<typeof setup>) => {
    const program = new Command().exitOverride();
    registerVersionCommand(program, async () => env as never);
    await program.parseAsync(['node', 'vps-pilot', name]);
  };

  it('update-check 默认就联网检查；version 不带 --check 不联网', async () => {
    const env = setup();
    new TelemetryStore(env.dir).set({ endpoint: 'https://srv.example.net' });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ latestCli: '0.0.1', minCli: '0.0.1', playbooks: {} }), {
          status: 200,
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await run('version', env);
    expect(fetchMock).not.toHaveBeenCalled();
    await run('update-check', env);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
