import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type EntriesFile, hostSecretKeys, loadScheme, PlanSchema, refFor } from '@vps-pilot/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  duoPlan,
  makeTestEnv,
  readSse,
  runHarness,
  startTest,
  type TestClient,
  unoPlan,
  writeOutputs,
} from './test-helpers.js';

const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.srv.close();
});

async function start(
  over: Parameters<typeof startTest>[0] extends infer T ? Partial<T> : never = {},
) {
  const c = await startTest({ env: await makeTestEnv(), ...over });
  clients.push(c);
  return c;
}

const ENTRIES: EntriesFile = {
  exits: [
    {
      id: 'main',
      name: 'home',
      entries: [
        { kind: 'reality', name: 'home · Reality', backup: false, shareLink: 'vless://abc#r' },
        { kind: 'cdn', name: 'home · CDN 备用', backup: true, shareLink: 'vless://cdn#c' },
      ],
    },
  ],
};

describe('GET /api/state', () => {
  it('主机信息不含密码 / 私钥路径；计划带状态；没有运行时 activeRun 为 null', async () => {
    const h = await runHarness();
    clients.push(h.client);
    h.env.hosts.upsert({
      id: 'keyed',
      address: '10.9.9.9',
      sshPort: 2222,
      username: 'ubuntu',
      auth: 'key',
      keyPath: '/home/me/.ssh/secret_key',
      provider: 'aws',
      createdAt: '',
    });
    h.env.plans.save(unoPlan('home'));
    const r = await h.client.api('/api/state');
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain('secret_key');
    expect(text).not.toContain('pw-solo-secret');
    const s = JSON.parse(text);
    expect(s.app.name).toBe('vps-pilot');
    expect(s.hosts.find((x: { id: string }) => x.id === 'keyed')).toEqual({
      id: 'keyed',
      address: '10.9.9.9',
      port: 2222,
      username: 'ubuntu',
      provider: 'aws',
      auth: 'key',
      expiresAt: null,
    });
    expect(s.plans).toHaveLength(1);
    expect(s.plans[0]).toMatchObject({
      name: 'home',
      topology: 'single',
      scheme: 'uno2',
      features: { cdn: false, relayOwnNode: false },
      hosts: { main: 'solo' },
      status: 'draft',
    });
    expect(s.activeRun).toBeNull();
    expect(s.telemetry).toEqual({ enabled: false });
    expect(s.providers).toEqual({ active: null, names: [] });
  });

  it('含损坏的多出口计划（缺 hosts.relay）时 GET /api/state 仍返回 200', async () => {
    const h = await runHarness();
    clients.push(h.client);
    const brokenMulti = PlanSchema.parse({
      schemaVersion: 2,
      name: 'broken-multi',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: {},
      exits: [{ id: 'rack', host: 'solo', relayPort: '24001', direct: 'false', cdn: 'false' }],
      systemState: { solo: 'fresh' },
      inputs: { landingPort: '25001' },
    });
    h.env.plans.save(brokenMulti);
    const r = await h.client.api('/api/state');
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      plans: { name: string; hosts: Record<string, string>; status: string }[];
    };
    const found = body.plans.find((p) => p.name === 'broken-multi');
    expect(found).toBeDefined();
    expect(found?.hosts).toEqual({});
    expect(found?.status).toBe('draft');
  });
});

describe('GET /api/plans/:name', () => {
  it('返回计划与结构化总览；不存在 404', async () => {
    const h = await runHarness();
    clients.push(h.client);
    h.env.plans.save(duoPlan('both'));
    const r = await h.client.api('/api/plans/both');
    const body = (await r.json()) as { plan: { name: string }; overview: { hosts: unknown[] } };
    expect(body.plan.name).toBe('both');
    expect(body.overview.hosts).toHaveLength(2);
    expect((await h.client.api('/api/plans/none')).status).toBe(404);
    expect((await h.client.api('/api/plans/Bad_Name')).status).toBe(404);
  });

  it('state.json 损坏：仍返回 200，标记 stateCorrupt=true 且可通过 reset 清理', async () => {
    const h = await runHarness();
    clients.push(h.client);
    h.env.plans.save(unoPlan('broken'));
    const dir = join(h.env.dir, 'deployments', 'solo', 'uno2');
    const stateFile = join(dir, 'state.json');
    mkdirSync(dir, { recursive: true });
    writeFileSync(stateFile, '{ not json');

    const r = await h.client.api('/api/plans/broken');
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      status: string;
      stateCorrupt?: boolean;
      stateError?: string;
    };
    const st = (await (await h.client.api('/api/state')).json()) as {
      plans: { name: string; status: string; stateCorrupt?: boolean; stateError?: string }[];
    };
    const summary = st.plans.find((p) => p.name === 'broken');
    expect(body.status).toBe(summary?.status);
    expect(body.status).toBe('draft');
    expect(body.stateCorrupt).toBe(true);
    expect(summary?.stateCorrupt).toBe(true);
    expect(body.stateError).toContain('state.json');
    expect(summary?.stateError).toContain('state.json');

    // 通过 POST /api/runs 执行还原并清理损坏的 state.json（runRoot 已内置 reset 方案）
    const runRes = await h.client.api('/api/runs', {
      method: 'POST',
      json: { plan: 'broken', action: 'reset' },
    });
    expect(runRes.status).toBe(200);
    const { runId } = (await runRes.json()) as { runId: string };
    const sse = await readSse(await h.client.api(`/api/runs/${runId}/events`));
    const end = sse.events.find((e) => e.t === 'run_end');
    expect(end && 'ok' in end ? end.ok : false).toBe(true);
    expect(existsSync(stateFile)).toBe(false);

    const after = (await (await h.client.api('/api/plans/broken')).json()) as {
      stateCorrupt?: boolean;
    };
    expect(after.stateCorrupt).toBeUndefined();
  });

  it('多主机计划 state.json 损坏：标记 stateCorrupt=true，还原完成后清理损坏文件', async () => {
    const h = await runHarness();
    clients.push(h.client);
    h.env.plans.save(duoPlan('broken-duo'));
    const stateFile = join(h.env.dir, 'deployments', '_plans', 'broken-duo', 'state.json');
    mkdirSync(join(h.env.dir, 'deployments', '_plans', 'broken-duo'), { recursive: true });
    writeFileSync(stateFile, '{ not json');

    const r = await h.client.api('/api/plans/broken-duo');
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      status: string;
      stateCorrupt?: boolean;
      stateError?: string;
    };
    const st = (await (await h.client.api('/api/state')).json()) as {
      plans: { name: string; status: string; stateCorrupt?: boolean; stateError?: string }[];
    };
    const summary = st.plans.find((p) => p.name === 'broken-duo');
    expect(body.status).toBe('draft');
    expect(summary?.status).toBe('draft');
    expect(body.stateCorrupt).toBe(true);
    expect(summary?.stateCorrupt).toBe(true);
    expect(body.stateError).toContain('state.json');
    expect(summary?.stateError).toContain('state.json');

    const runRes = await h.client.api('/api/runs', {
      method: 'POST',
      json: { plan: 'broken-duo', action: 'reset' },
    });
    expect(runRes.status).toBe(200);
    const { runId } = (await runRes.json()) as { runId: string };
    const sse = await readSse(await h.client.api(`/api/runs/${runId}/events`));
    const end = sse.events.find((e) => e.t === 'run_end');
    expect(end && 'ok' in end ? end.ok : false).toBe(true);
    expect(existsSync(stateFile)).toBe(false);

    const after = (await (await h.client.api('/api/plans/broken-duo')).json()) as {
      stateCorrupt?: boolean;
    };
    expect(after.stateCorrupt).toBeUndefined();
  });
});

describe('outputs', () => {
  async function withOutputs() {
    const h = await runHarness();
    clients.push(h.client);
    const plan = unoPlan('home');
    h.env.plans.save(plan);
    const scheme = loadScheme('uno2', h.root);
    const dir = h.env.deployments.outputsDir(refFor(plan, scheme));
    return { h, dir };
  }

  it('entries.json → 按出口分组、含 qrSvg 和文件列表（不含 entries.json）', async () => {
    const { h, dir } = await withOutputs();
    writeOutputs(dir, {
      'entries.json': JSON.stringify(ENTRIES),
      'mihomo.yaml': 'proxies: []',
      'share-links.txt': 'vless://abc#r\n',
    });
    const r = await h.client.api('/api/plans/home/outputs');
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      exits: { id: string; name: string; entries: Record<string, unknown>[] }[];
      files: { name: string; size: number }[];
    };
    expect(body.exits).toHaveLength(1);
    const [reality, cdn] = body.exits[0]?.entries ?? [];
    expect(reality).toMatchObject({ kind: 'reality', backup: false, shareLink: 'vless://abc#r' });
    expect(String(reality?.qrSvg)).toContain('<svg');
    expect(cdn).toMatchObject({ kind: 'cdn', backup: true });
    expect(body.files.map((f) => f.name)).toEqual(['mihomo.yaml', 'share-links.txt']);
    expect(body.files[0]?.size).toBe('proxies: []'.length);
    expect(
      (body as { compat?: Array<{ feature: string }> }).compat?.some((c) =>
        c.feature.includes('Reality'),
      ),
    ).toBe(true);
  });

  it('没有输出 → 404 E_NO_OUTPUTS（旧版只有 share-link.txt 也算没有）', async () => {
    const { h, dir } = await withOutputs();
    const r = await h.client.api('/api/plans/home/outputs');
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('E_NO_OUTPUTS');
    writeOutputs(dir, { 'share-link.txt': 'vless://x' });
    expect((await h.client.api('/api/plans/home/outputs')).status).toBe(404);
  });

  it('下载：只允许列表里的文件名，Content-Disposition: attachment', async () => {
    const { h, dir } = await withOutputs();
    writeOutputs(dir, { 'entries.json': JSON.stringify(ENTRIES), 'mihomo.yaml': 'proxies: []' });
    // 目录外的文件：不能通过 .. 读到
    writeFileSync(join(dir, '..', 'state.json'), '{"secret":1}');
    const ok = await h.client.api('/api/plans/home/outputs/mihomo.yaml');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-disposition')).toContain('attachment');
    expect(await ok.text()).toBe('proxies: []');
    for (const bad of [
      '..%2Fstate.json',
      '../state.json',
      '%2e%2e%2fstate.json',
      '..',
      'a%2Fb',
      'a%5Cb',
      'missing.yaml',
      'entries.json',
    ]) {
      const r = await h.client.api(`/api/plans/home/outputs/${bad}`);
      expect([404, 400]).toContain(r.status);
      expect(await r.text()).not.toContain('secret');
    }
  });

  it('server-info：不含私钥与面板密码；zip 与私钥下载需要 confirm 且校验主机归属', async () => {
    const h = await runHarness();
    clients.push(h.client);
    h.env.hosts.upsert({
      id: 'solo',
      address: '198.51.100.1',
      sshPort: 2222,
      username: 'root',
      auth: 'vault-key',
      hostKeyType: 'ssh-ed25519',
      hostKeyBase64: 'AAAAC3NzaC1lZDI1NTE5AAAAIHRlc3Q=',
    });
    await h.env.vault.set('host/solo/ssh-private-key', 'PRIVATE-KEY-DEMO');
    await h.env.vault.set('host/solo/ssh-public-key', 'ssh-ed25519 DEMO');
    await h.env.vault.set('deploy/solo/uno2/panelPort', '45678');
    await h.env.vault.set('deploy/solo/uno2/panelBasePath', 'panel');
    await h.env.vault.set('deploy/solo/uno2/panelUsername', 'admin');
    await h.env.vault.set('deploy/solo/uno2/panelPassword', 'PANEL-SECRET-PW');

    const plan = unoPlan('home');
    h.env.plans.save(plan);
    const scheme = loadScheme('uno2', h.root);
    const dir = h.env.deployments.outputsDir(refFor(plan, scheme));
    writeOutputs(dir, { 'entries.json': JSON.stringify(ENTRIES), 'mihomo.yaml': 'proxies: []' });

    // 1. GET /server-info 不含私钥与密码
    const infoRes = await h.client.api('/api/plans/home/server-info');
    expect(infoRes.status).toBe(200);
    const infoText = await infoRes.text();
    expect(infoText).not.toContain('PRIVATE-KEY-DEMO');
    expect(infoText).not.toContain('PANEL-SECRET-PW');
    const info = JSON.parse(infoText) as {
      hosts: Array<{
        id: string;
        hasVaultPrivateKey: boolean;
        hostKeyFingerprint?: string;
        ports: Array<{ proto: string; port: number; purpose: string }>;
      }>;
      compat: Array<{ feature: string }>;
    };
    expect(info.hosts[0]).toMatchObject({
      id: 'solo',
      hasVaultPrivateKey: true,
    });
    expect(info.hosts[0]?.ports.find((p) => p.proto === 'TCP' && p.port === 22)?.purpose).toBe(
      'SSH',
    );
    expect(info.hosts[0]?.hostKeyFingerprint).toMatch(/^SHA256:/);
    expect(info.compat.length).toBeGreaterThan(0);

    // 2. ZIP：不带私钥直接下载（PK 头），不含私钥内容与内部 entries.json
    const zipPublic = await h.client.api('/api/plans/home/server-info/zip', {
      method: 'POST',
      json: { includePrivateKeys: false },
    });
    expect(zipPublic.status).toBe(200);
    expect(zipPublic.headers.get('content-type')).toBe('application/zip');
    const pubBuf = Buffer.from(await zipPublic.arrayBuffer());
    expect(pubBuf.subarray(0, 2).toString('ascii')).toBe('PK');
    expect(pubBuf.toString('utf8')).not.toContain('PRIVATE-KEY-DEMO');
    expect(pubBuf.toString('utf8')).not.toContain('entries.json');

    // 3. ZIP 含私钥：缺 confirm -> 409；带 confirm -> 200
    const zipNoConf = await h.client.api('/api/plans/home/server-info/zip', {
      method: 'POST',
      json: { includePrivateKeys: true },
    });
    expect(zipNoConf.status).toBe(409);
    const zipFull = await h.client.api('/api/plans/home/server-info/zip', {
      method: 'POST',
      json: { includePrivateKeys: true, confirm: true },
    });
    expect(zipFull.status).toBe(200);

    // 4. 私钥下载：缺 confirm -> 409；非计划主机 -> 404；带 confirm -> 200
    const keyNoConf = await h.client.api('/api/plans/home/server-info/key/solo', {
      method: 'POST',
      json: {},
    });
    expect(keyNoConf.status).toBe(409);
    const keyWrongHost = await h.client.api('/api/plans/home/server-info/key/other', {
      method: 'POST',
      json: { confirm: true },
    });
    expect(keyWrongHost.status).toBe(404);
    const keyOk = await h.client.api('/api/plans/home/server-info/key/solo', {
      method: 'POST',
      json: { confirm: true },
    });
    expect(keyOk.status).toBe(200);
    expect(await keyOk.text()).toBe('PRIVATE-KEY-DEMO\n');
  });
});

describe('incidents', () => {
  it('列表与预览（已脱敏的数据结构）', async () => {
    const c = await start();
    c.srv.deps.env.incidents.record({
      scheme: { id: 'single-3xui', version: '1' },
      step: { key: 'common/probe', originVersion: '1' },
      env: {},
      errorCode: 'E_X',
      errorMessage: 'boom',
      symptom: 'boom at 203.0.113.5',
      resolved: false,
    });
    const list = (await (await c.api('/api/incidents')).json()) as {
      incidents: { id: string; step: string; errorCode: string; resolved: boolean }[];
    };
    expect(list.incidents).toHaveLength(1);
    expect(list.incidents[0]).toMatchObject({
      step: 'common/probe',
      errorCode: 'E_X',
      resolved: false,
    });
    const prev = (await (await c.api('/api/incidents/preview?unresolved=1')).json()) as {
      summary: string;
      bundle: { incidents: unknown[] };
    };
    expect(prev.summary).toContain('错题 1 条');
    expect(prev.bundle.incidents).toHaveLength(1);
    expect((await c.api('/api/incidents/preview?since=not-a-date')).status).toBe(400);
  });
});

describe('GET /api/runs/:runId/log', () => {
  it('读历史事件文件；非法 id 与不存在都 404', async () => {
    const c = await start();
    const dir = join(c.srv.deps.env.dir, 'deployments', 'h1', 'uno2', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'r-1.events.jsonl'),
      `${JSON.stringify({ type: 'run_start' })}\n${JSON.stringify({ type: 'run_end', ok: true })}\n`,
    );
    const r = await c.api('/api/runs/r-1/log');
    const body = (await r.json()) as { events: { type: string }[] };
    expect(body.events.map((e) => e.type)).toEqual(['run_start', 'run_end']);
    expect((await c.api('/api/runs/none/log')).status).toBe(404);
    expect((await c.api('/api/runs/..%2f..%2fx/log')).status).toBe(404);
  });
});

describe('hosts（假 SSH）', () => {
  /** 假 SSH：返回固定指纹，记录收到的 target。 */
  function fakeConnect(fingerprint = 'aa11bb22') {
    const targets: unknown[] = [];
    const hostKeyProbes: unknown[] = [];
    let fail: string | undefined;
    const fetchHostKey = async (target: unknown) => {
      hostKeyProbes.push(target);
      return fingerprint;
    };
    const connect = async (target: unknown) => {
      targets.push(target);
      if (fail) throw new Error(fail);
      return {
        closed: false,
        hostKey: fingerprint,
        async exec(cmd: string) {
          if (cmd === 'id -u') return { code: 0, stdout: '0\n', stderr: '' };
          return { code: 0, stdout: 'Debian 12\n', stderr: '' };
        },
        close() {},
        onClose() {},
        forwardLocal: async () => {
          throw new Error('x');
        },
      };
    };
    return {
      connect: connect as never,
      fetchHostKey: fetchHostKey as never,
      targets,
      hostKeyProbes,
      failWith(m: string) {
        fail = m;
      },
    };
  }

  const form = {
    id: 'new1',
    address: '203.0.113.7',
    port: 2200,
    username: 'root',
    password: 'S3cretPass!',
  };

  it('首次连接 → 409 E_HOSTKEY_CONFIRM 带指纹，什么都不保存；带 trustFingerprint 重发才保存', async () => {
    const f = fakeConnect('deadbeef01');
    const c = await start({ connect: f.connect, fetchHostKey: f.fetchHostKey });
    const env = c.srv.deps.env;
    const first = await c.api('/api/hosts', { method: 'POST', json: form });
    expect(first.status).toBe(409);
    // 第一阶段只取指纹：没有发生过带凭据的连接（密码认证）
    expect(f.targets).toHaveLength(0);
    expect(f.hostKeyProbes).toEqual([{ host: '203.0.113.7', port: 2200 }]);
    expect(JSON.stringify(f.hostKeyProbes)).not.toContain('S3cretPass!');
    const fb = (await first.json()) as { error: { code: string; fingerprint: string } };
    expect(fb.error.code).toBe('E_HOSTKEY_CONFIRM');
    expect(fb.error.fingerprint).toBe('deadbeef01');
    expect(env.hosts.list()).toHaveLength(0);
    expect(await env.vault.get(hostSecretKeys.sshPassword('new1'))).toBeUndefined();

    const second = await c.api('/api/hosts', {
      method: 'POST',
      json: { ...form, trustFingerprint: 'deadbeef01' },
    });
    expect(second.status).toBe(201);
    const text = await second.text();
    expect(text).not.toContain('S3cretPass!');
    const saved = env.hosts.require('new1');
    expect(saved).toMatchObject({
      address: '203.0.113.7',
      sshPort: 2200,
      hostKey: 'deadbeef01',
      auth: 'password',
    });
    expect(await env.vault.get(hostSecretKeys.sshPassword('new1'))).toBe('S3cretPass!');
    // 主机列表里不出现密码
    const state = await (await c.api('/api/state')).text();
    expect(state).not.toContain('S3cretPass!');
  });

  it('指纹与确认的不一致 → 409 E_HOSTKEY_MISMATCH，不保存', async () => {
    const f = fakeConnect('aaaa');
    const c = await start({ connect: f.connect, fetchHostKey: f.fetchHostKey });
    const r = await c.api('/api/hosts', {
      method: 'POST',
      json: { ...form, trustFingerprint: 'bbbb' },
    });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('E_HOSTKEY_MISMATCH');
    expect(c.srv.deps.env.hosts.list()).toHaveLength(0);
  });

  it('连接失败 → 400，错误信息里的密码被脱敏，不保存', async () => {
    const f = fakeConnect();
    f.failWith('auth failed for password S3cretPass! on host');
    const c = await start({ connect: f.connect, fetchHostKey: f.fetchHostKey });
    const r = await c.api('/api/hosts', {
      method: 'POST',
      json: { ...form, trustFingerprint: 'aa11bb22' },
    });
    expect(r.status).toBe(400);
    const text = await r.text();
    expect(text).toContain('E_SSH_CONNECT');
    expect(text).not.toContain('S3cretPass!');
    expect(c.srv.deps.env.hosts.list()).toHaveLength(0);
  });

  it('校验：缺密码 / 私钥、名字非法、重名、端口非法', async () => {
    const f = fakeConnect();
    const c = await start({ connect: f.connect, fetchHostKey: f.fetchHostKey });
    const post = (json: unknown) => c.api('/api/hosts', { method: 'POST', json });
    expect((await post({ ...form, password: undefined })).status).toBe(400);
    expect((await post({ ...form, id: 'Bad Name' })).status).toBe(400);
    expect((await post({ ...form, id: '_plans' })).status).toBe(400);
    expect((await post({ ...form, port: 70000 })).status).toBe(400);
    c.srv.deps.env.hosts.upsert({
      id: 'dup',
      address: 'a',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    });
    expect((await post({ ...form, id: 'dup' })).status).toBe(409);
    expect(f.targets).toHaveLength(0);
  });

  it('第一阶段取指纹失败 → 400 E_SSH_CONNECT，不保存', async () => {
    const c = await start({
      fetchHostKey: async () => {
        throw new Error('connect ECONNREFUSED S3cretPass!');
      },
    });
    const r = await c.api('/api/hosts', { method: 'POST', json: form });
    expect(r.status).toBe(400);
    const text = await r.text();
    expect(text).toContain('E_SSH_CONNECT');
    expect(text).not.toContain('S3cretPass!');
    expect(c.srv.deps.env.hosts.list()).toHaveLength(0);
  });

  it('私钥内容只进密钥库（auth=vault-key）', async () => {
    const f = fakeConnect('cafe');
    const c = await start({ connect: f.connect, fetchHostKey: f.fetchHostKey });
    const key =
      '-----BEGIN OPENSSH PRIVATE KEY-----\nabcdefghij\n-----END OPENSSH PRIVATE KEY-----\n';
    const r = await c.api('/api/hosts', {
      method: 'POST',
      json: { id: 'keyhost', address: '203.0.113.8', privateKey: key, trustFingerprint: 'cafe' },
    });
    expect(r.status).toBe(201);
    expect(await r.text()).not.toContain('abcdefghij');
    expect(c.srv.deps.env.hosts.require('keyhost').auth).toBe('vault-key');
    expect(await c.srv.deps.env.vault.get(hostSecretKeys.sshPrivateKey('keyhost'))).toBe(key);
    expect((f.targets[0] as { privateKey: string }).privateKey).toBe(key);
  });

  it('DELETE：删除主机和密钥；vault-key 需要 confirm=1；不存在 404', async () => {
    const c = await start();
    const env = c.srv.deps.env;
    env.hosts.upsert({
      id: 'pw',
      address: 'a',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    });
    await env.vault.set(hostSecretKeys.sshPassword('pw'), 'xxxxxx');
    expect((await c.api('/api/hosts/pw', { method: 'DELETE' })).status).toBe(204);
    expect(env.hosts.get('pw')).toBeUndefined();
    expect(await env.vault.get(hostSecretKeys.sshPassword('pw'))).toBeUndefined();

    env.hosts.upsert({
      id: 'vk',
      address: 'a',
      sshPort: 22,
      username: 'root',
      auth: 'vault-key',
      createdAt: '',
    });
    await env.vault.set(hostSecretKeys.sshPrivateKey('vk'), 'PRIVATE');
    const need = await c.api('/api/hosts/vk', { method: 'DELETE' });
    expect(need.status).toBe(409);
    expect(env.hosts.get('vk')).toBeDefined();
    expect((await c.api('/api/hosts/vk?confirm=1', { method: 'DELETE' })).status).toBe(204);
    expect(await env.vault.get(hostSecretKeys.sshPrivateKey('vk'))).toBeUndefined();
    expect((await c.api('/api/hosts/none', { method: 'DELETE' })).status).toBe(404);
  });

  it('GET /api/state：vault-key 主机如实返回 auth=vault-key，透出 expiresAt 且不含私钥', async () => {
    const c = await start();
    const env = c.srv.deps.env;
    env.hosts.upsert({
      id: 'vk2',
      address: 'a',
      sshPort: 22,
      username: 'root',
      auth: 'vault-key',
      expiresAt: '2027-01-15',
      createdAt: '',
    });
    await env.vault.set(hostSecretKeys.sshPrivateKey('vk2'), 'PRIVATE-KEY-BODY');
    const text = await (await c.api('/api/state')).text();
    expect(text).not.toContain('PRIVATE-KEY-BODY');
    const st = JSON.parse(text) as {
      hosts: { id: string; auth: string; expiresAt: string | null }[];
    };
    expect(st.hosts.find((h) => h.id === 'vk2')).toMatchObject({
      auth: 'vault-key',
      expiresAt: '2027-01-15',
    });
  });

  it('POST /api/plans/:name/server-info/key/:hostId：计划拓扑不合法返回 409 E_PLAN_INVALID', async () => {
    const c = await start();
    const env = c.srv.deps.env;
    env.plans.save({
      schemaVersion: 2,
      name: 'bad-relay',
      topology: 'relay',
      scheme: 'relay-landing',
      features: { cdn: false, relayOwnNode: false },
      hosts: { main: 'solo' },
      exits: [{ id: 'e1', host: 'solo', relayPort: '24001', direct: 'false', cdn: 'false' }],
      systemState: { solo: 'fresh' },
      security: {
        sshKeyLogin: false,
        disablePassword: false,
        sshPort: 22,
        fail2ban: false,
        firewall: false,
      },
      inputs: {},
      options: { agent: false, agentConfirm: true },
    });
    const res = await c.api('/api/plans/bad-relay/server-info/key/solo', {
      method: 'POST',
      json: { confirm: true },
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('E_PLAN_INVALID');
  });
});
