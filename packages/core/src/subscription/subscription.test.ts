import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeCloudflare } from '../cloudflare/fake-cloudflare.js';
import { buildClientExits, mihomoConfigV2, singBoxConfigV2 } from '../export/client.js';
import { PlanStore } from '../plan/store.js';
import { PlanSchema } from '../plan/types.js';
import { cloudflareSecretKeys, subscriptionDeviceTokenKey } from '../secrets/keys.js';
import { Redactor } from '../secrets/redact.js';
import { MemoryMasterKey, Vault } from '../secrets/vault.js';
import { DeploymentStore } from '../store/deployments.js';
import { HostStore } from '../store/hosts.js';
import {
  addSubscriptionDevice,
  expireDateToUnix,
  getSubscriptionStatus,
  initSubscription,
  listDeployableTargets,
  listSubscriptionDevices,
  publishSubscription,
  revokeSubscriptionDevice,
  rotateSubscriptionDevice,
  syncSubscriptionAfterDeploy,
} from './service.js';
import { SubscriptionStore } from './store.js';
import { registerDeviceTokens } from './tokens.js';
import { handleSubscriptionRequest } from './worker.js';

const tempDirs: string[] = [];

async function createTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-sub-test-'));
  tempDirs.push(dir);
  const key = new MemoryMasterKey();
  const vault = new Vault(join(dir, 'vault.json'), key);
  // 订阅用独立的 Token 槽位：测试里默认都放一个
  await vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-test');
  await vault.set(cloudflareSecretKeys.subscriptionToken, 'cf-tok-test');
  return {
    dir,
    vault,
    hosts: new HostStore(dir),
    plans: new PlanStore(dir),
    deployments: new DeploymentStore(dir),
  };
}

function writeExportOutputs(outputsDir: string, links: string[], mihomo = 'proxies: []\n') {
  mkdirSync(outputsDir, { recursive: true });
  writeFileSync(join(outputsDir, 'mihomo.yaml'), mihomo, { mode: 0o600 });
  writeFileSync(join(outputsDir, 'share-links.txt'), `${links.join('\n')}\n`, { mode: 0o600 });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('subscription service', () => {
  it('listDeployableTargets：识别多机计划、单机计划与无同名计划的单机直接部署，不重复计入同一输出目录', async () => {
    const env = await createTempEnv();
    env.hosts.upsert({
      id: 'h-single',
      address: '198.51.100.1',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    env.hosts.upsert({
      id: 'h-direct',
      address: '198.51.100.2',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    env.hosts.upsert({
      id: 'h-relay',
      address: '198.51.100.3',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    env.hosts.upsert({
      id: 'h-land',
      address: '198.51.100.4',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });

    // 单机计划（名字与 hostId 不同，指向 deployments/h-single/single-3xui/outputs）
    env.plans.save(
      PlanSchema.parse({
        schemaVersion: 2,
        name: 'jp-single',
        topology: 'single',
        scheme: 'single-3xui',
        hosts: { main: 'h-single' },
      }),
    );
    writeExportOutputs(env.deployments.outputsDir('h-single', 'single-3xui'), ['vless://a#1']);

    // 单机直接部署（无计划文件）
    writeExportOutputs(env.deployments.outputsDir('h-direct', 'single-3xui'), ['vless://b#2']);

    // 多主机计划（指向 deployments/_plans/hk-relay/outputs）
    env.plans.save(
      PlanSchema.parse({
        schemaVersion: 2,
        name: 'hk-relay',
        topology: 'relay',
        scheme: 'relay-landing',
        hosts: { relay: 'h-relay', landing: 'h-land' },
      }),
    );
    writeExportOutputs(env.deployments.outputsDir({ planName: 'hk-relay' }), [
      'vless://c#3',
      'hysteria2://d#4',
    ]);

    const targets = listDeployableTargets(env.dir);
    expect(targets.map((t) => ({ name: t.name, kind: t.kind, hostIds: t.hostIds }))).toEqual([
      { name: 'hk-relay', kind: 'plan', hostIds: ['h-relay', 'h-land'] },
      { name: 'jp-single', kind: 'plan', hostIds: ['h-single'] },
      { name: 'h-direct', kind: 'host', hostIds: ['h-direct'] },
    ]);
  });

  it('initSubscription：缺 Token 报错；初始化自动生成随机子域名、沿用旧域名并自动发布已有目标', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();

    // 缺少订阅专用 Token 时报错（CDN 的 Token 不算数）
    await env.vault.delete(cloudflareSecretKeys.subscriptionToken);
    await env.vault.delete(cloudflareSecretKeys.apiToken);
    await expect(
      initSubscription({
        dataDir: env.dir,
        vault: env.vault,
        domain: 'example.com',
        fetchImpl: cf.f,
      }),
    ).rejects.toThrow(/subscription-token/);

    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-init');
    await env.vault.set(cloudflareSecretKeys.subscriptionToken, 'cf-tok-init');
    env.hosts.upsert({
      id: 'h1',
      address: '203.0.113.10',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      expiresAt: '2027-05-20',
      createdAt: '2026-01-01T00:00:00Z',
    });
    writeExportOutputs(
      env.deployments.outputsDir('h1', 'single-3xui'),
      ['vless://u1@203.0.113.10:443#n1', 'hysteria2://p1@203.0.113.10:443#n2'],
      'proxies:\n  - name: n1\n',
    );

    const first = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      fetchImpl: cf.f,
    });
    expect(first.config.hostname).toMatch(/^sub-[0-9a-f]{8}\.example\.com$/);
    expect(first.config.workerName).toMatch(/^vps-pilot-sub-[0-9a-f]{8}$/);
    expect(first.publishedTargets).toEqual(['host:h1']);
    expect(first.config.published['host:h1']).toMatchObject({
      entryCount: 2,
      expireUnix: expireDateToUnix('2027-05-20'),
    });

    if (process.platform !== 'win32') {
      const mode = statSync(join(env.dir, 'subscription.json')).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // 再次调用同域名且不传 subdomain：沿用原 hostname
    const second = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      fetchImpl: cf.f,
    });
    expect(second.config.hostname).toBe(first.config.hostname);

    // 传入显式 subdomain：更新 hostname
    const third = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'my-sub',
      fetchImpl: cf.f,
    });
    expect(third.config.hostname).toBe('my-sub.example.com');
  });

  it('publishSubscription：多目标消歧、批量刷新已发布目标、多主机取最小 expiresAt', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-pub');

    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-pub',
      fetchImpl: cf.f,
    });

    env.hosts.upsert({
      id: 'h-relay',
      address: '198.51.100.10',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      expiresAt: '2027-03-10',
      createdAt: '2026-01-01T00:00:00Z',
    });
    env.hosts.upsert({
      id: 'h-land',
      address: '198.51.100.11',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      expiresAt: '2027-01-15',
      createdAt: '2026-01-01T00:00:00Z',
    });
    env.hosts.upsert({
      id: 'h-solo',
      address: '198.51.100.12',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });

    env.plans.save(
      PlanSchema.parse({
        schemaVersion: 2,
        name: 'plan-relay',
        topology: 'relay',
        scheme: 'relay-landing',
        hosts: { relay: 'h-relay', landing: 'h-land' },
      }),
    );
    writeExportOutputs(env.deployments.outputsDir({ planName: 'plan-relay' }), ['vless://r#1']);
    writeExportOutputs(env.deployments.outputsDir('h-solo', 'single-3xui'), ['vless://s#1']);

    // 多个目标且从未发布时，不传 target 报错并列出可选目标名
    await expect(
      publishSubscription({ dataDir: env.dir, vault: env.vault, fetchImpl: cf.f }),
    ).rejects.toThrow(/plan:plan-relay.*host:h-solo/);

    // 分别发布两个目标后，不传 target 自动全部刷新
    const r1 = await publishSubscription({
      dataDir: env.dir,
      vault: env.vault,
      target: 'plan-relay',
      fetchImpl: cf.f,
    });
    // 取 h-relay(2027-03-10) 与 h-land(2027-01-15) 中更早到期的 2027-01-15 23:59:59Z
    expect(r1.published[0]?.expireUnix).toBe(Math.floor(Date.UTC(2027, 0, 15, 23, 59, 59) / 1000));

    await publishSubscription({
      dataDir: env.dir,
      vault: env.vault,
      target: 'h-solo',
      fetchImpl: cf.f,
    });

    const refreshed = await publishSubscription({
      dataDir: env.dir,
      vault: env.vault,
      fetchImpl: cf.f,
    });
    expect(refreshed.published.map((x) => x.target).sort()).toEqual([
      'host:h-solo',
      'plan:plan-relay',
    ]);
  });

  it('设备增删轮换 + Worker 端到端闭环：subscription.json 无明文 token，Vault 加密保存 token', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-dev');

    env.hosts.upsert({
      id: 'h1',
      address: '203.0.113.50',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      expiresAt: '2028-06-30',
      createdAt: '2026-01-01T00:00:00Z',
    });

    const { config } = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-e2e',
      fetchImpl: cf.f,
    });

    // init 后才产出导出文件：addSubscriptionDevice 会自动先 publish 一次
    const mihomoYaml = 'proxies:\n  - name: e2e-node\n';
    const rawLinks = 'vless://11111111-2222-4333-8444-555555555555@203.0.113.50:443#e2e';
    writeExportOutputs(env.deployments.outputsDir('h1', 'single-3xui'), [rawLinks], mihomoYaml);

    const added = await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'iphone',
      fetchImpl: cf.f,
    });
    expect(added.url).toMatch(/^https:\/\/sub-e2e\.example\.com\/[0-9a-f]{64}$/);
    const plainToken = added.url.split('/').pop() as string;

    // 重名或空名拒绝
    await expect(
      addSubscriptionDevice({
        dataDir: env.dir,
        vault: env.vault,
        deviceName: '   ',
        fetchImpl: cf.f,
      }),
    ).rejects.toThrow(/不能为空/);
    await expect(
      addSubscriptionDevice({
        dataDir: env.dir,
        vault: env.vault,
        deviceName: 'iPhone',
        fetchImpl: cf.f,
      }),
    ).rejects.toThrow(/已存在/);

    // 安全红线断言：subscription.json 绝不含明文 token 和 API Token；vault.json 加密存储也不含明文
    const subJsonRaw = readFileSync(join(env.dir, 'subscription.json'), 'utf8');
    expect(subJsonRaw).not.toContain(plainToken);
    expect(subJsonRaw).not.toContain('cf-tok-dev');
    expect(subJsonRaw).toContain(added.device.tokenHash);

    const vaultRaw = readFileSync(join(env.dir, 'vault.json'), 'utf8');
    expect(vaultRaw).not.toContain(plainToken);
    expect(await env.vault.get(subscriptionDeviceTokenKey(added.device.id))).toBe(plainToken);
    expect(listSubscriptionDevices(env.dir)).toHaveLength(1);

    // 端到端闭环：用生成的 URL 请求 Worker 处理函数（对接 fakeCloudflare 内存 KV）
    const kv = cf.kvFor(config.kvNamespaceId);
    const clashRes = await handleSubscriptionRequest(
      new Request(added.url, { headers: { 'User-Agent': 'Clash-Verge/2.0' } }),
      kv,
      undefined,
      'JP',
    );
    expect(clashRes.status).toBe(200);
    expect(await clashRes.text()).toBe(mihomoYaml);

    const srRes = await handleSubscriptionRequest(
      new Request(added.url, { headers: { 'User-Agent': 'Shadowrocket/1950' } }),
      kv,
      undefined,
      'JP',
    );
    expect(srRes.status).toBe(200);
    expect(Buffer.from(await srRes.text(), 'base64').toString('utf8')).toBe(rawLinks);

    // 轮换设备 Token：验证先写新 tok、再删旧 tok 与旧 log
    const callsBeforeRotate = cf.calls.length;
    const rotated = await rotateSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'iphone',
      fetchImpl: cf.f,
    });
    expect(rotated.url).not.toBe(added.url);
    const rotateCalls = cf.calls.slice(callsBeforeRotate);
    expect(rotateCalls.map((c) => `${c.method} ${decodeURIComponent(c.path)}`)).toEqual([
      `GET /accounts/acc1/storage/kv/namespaces/${config.kvNamespaceId}/keys`,
      `PUT /accounts/acc1/storage/kv/namespaces/${config.kvNamespaceId}/values/tok:${rotated.device.tokenHash}`,
      `DELETE /accounts/acc1/storage/kv/namespaces/${config.kvNamespaceId}/values/tok:${added.device.tokenHash}`,
      `DELETE /accounts/acc1/storage/kv/namespaces/${config.kvNamespaceId}/values/log:${added.device.id}`,
    ]);

    // 旧链接立即 404，新链接 200
    expect((await handleSubscriptionRequest(new Request(added.url), kv)).status).toBe(404);
    expect((await handleSubscriptionRequest(new Request(rotated.url), kv)).status).toBe(200);

    // 吊销设备：旧 KV、Vault、subscription.json 全部清理
    await revokeSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'iphone',
      fetchImpl: cf.f,
    });
    expect(listSubscriptionDevices(env.dir)).toEqual([]);
    expect(await env.vault.get(subscriptionDeviceTokenKey(added.device.id))).toBeUndefined();
    expect((await handleSubscriptionRequest(new Request(rotated.url), kv)).status).toBe(404);
  });

  it('syncSubscriptionAfterDeploy：未初始化静默跳过；异常捕获并通过 Redactor 脱敏不抛错', async () => {
    const env = await createTempEnv();

    // 未初始化：静默返回 synced: false
    expect(
      await syncSubscriptionAfterDeploy({
        dataDir: env.dir,
        vault: env.vault,
        target: 'h1',
      }),
    ).toEqual({ synced: false });

    const cf = fakeCloudflare();
    const secretApiTok = 'cf-secret-api-token-9999';
    await env.vault.set(cloudflareSecretKeys.apiToken, secretApiTok);
    await env.vault.set(cloudflareSecretKeys.subscriptionToken, secretApiTok);
    env.hosts.upsert({
      id: 'h1',
      address: '203.0.113.60',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    writeExportOutputs(env.deployments.outputsDir('h1', 'single-3xui'), ['vless://x#1']);

    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-sync',
      fetchImpl: cf.f,
    });

    const okSync = await syncSubscriptionAfterDeploy({
      dataDir: env.dir,
      vault: env.vault,
      target: 'h1',
      fetchImpl: cf.f,
    });
    expect(okSync).toEqual({ synced: true });

    // 模拟网络异常里意外夹带了 API Token 和 64 位订阅 URL：必须脱敏且不抛错
    const fakeSubUrl = `https://sub-sync.example.com/${'abcdef0123456789'.repeat(4)}`;
    const failingFetch = async () => {
      throw new Error(`network down for ${secretApiTok} at ${fakeSubUrl}`);
    };
    const warnSync = await syncSubscriptionAfterDeploy({
      dataDir: env.dir,
      vault: env.vault,
      target: 'h1',
      fetchImpl: failingFetch,
    });
    expect(warnSync.synced).toBe(false);
    expect(warnSync.warning).toContain('自动同步 Cloudflare 订阅失败');
    expect(warnSync.warning).not.toContain(secretApiTok);
    expect(warnSync.warning).not.toContain('abcdef0123456789');
    expect(warnSync.warning).toContain('{{secret:subToken}}');
  });

  it('getSubscriptionStatus：默认隐藏 URL、showUrls 显示真实 URL、24h 多国拉取触发泄露告警', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-status');

    // 未初始化时
    expect(await getSubscriptionStatus({ dataDir: env.dir, vault: env.vault })).toEqual({
      initialized: false,
      published: {},
      devices: [],
    });

    env.hosts.upsert({
      id: 'h1',
      address: '203.0.113.70',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    writeExportOutputs(env.deployments.outputsDir('h1', 'single-3xui'), ['vless://x#1']);

    const { config } = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-stat',
      fetchImpl: cf.f,
    });
    const devLeaked = await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'macbook',
      fetchImpl: cf.f,
    });
    const devSafe = await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'ipad',
      fetchImpl: cf.f,
    });

    const nowMs = Date.parse('2026-12-03T12:00:00.000Z');
    const kv = cf.kvFor(config.kvNamespaceId);

    // macbook：24h 内出现 JP 和 US -> 触发 leakWarning
    await kv.put(
      `log:${devLeaked.device.id}`,
      JSON.stringify([
        { at: '2026-12-03T02:00:00.000Z', country: 'JP', uaKind: 'mihomo' },
        { at: '2026-12-03T10:00:00.000Z', country: 'US', uaKind: 'links' },
      ]),
    );

    // ipad：26 小时前有 SG（超出 24h 窗口），24h 内只有 JP 和未知国家 XX -> 不触发告警
    await kv.put(
      `log:${devSafe.device.id}`,
      JSON.stringify([
        { at: '2026-12-02T09:00:00.000Z', country: 'SG', uaKind: 'mihomo' },
        { at: '2026-12-03T08:00:00.000Z', country: 'JP', uaKind: 'mihomo' },
        { at: '2026-12-03T09:00:00.000Z', country: 'XX', uaKind: 'mihomo' },
      ]),
    );

    const hidden = await getSubscriptionStatus({
      dataDir: env.dir,
      vault: env.vault,
      checkLogs: true,
      showUrls: false,
      fetchImpl: cf.f,
      nowMs,
    });
    expect(hidden.initialized).toBe(true);
    const macStatus = hidden.devices.find((d) => d.device.name === 'macbook');
    const ipadStatus = hidden.devices.find((d) => d.device.name === 'ipad');
    expect(macStatus?.url).toBe('https://sub-stat.example.com/<已隐藏>');
    expect(macStatus?.lastPullAt).toBe('2026-12-03T10:00:00.000Z');
    expect(macStatus?.countries).toEqual(['JP', 'US']);
    expect(macStatus?.leakWarning).toContain('JP、US');

    expect(ipadStatus?.url).toBe('https://sub-stat.example.com/<已隐藏>');
    expect(ipadStatus?.leakWarning).toBeUndefined();

    const shown = await getSubscriptionStatus({
      dataDir: env.dir,
      vault: env.vault,
      showUrls: true,
      fetchImpl: cf.f,
    });
    expect(shown.devices.find((d) => d.device.name === 'macbook')?.url).toBe(devLeaked.url);
    expect(shown.devices.find((d) => d.device.name === 'ipad')?.url).toBe(devSafe.url);
  });

  it('publishSubscription / syncSubscriptionAfterDeploy：显式指定 outputsDir 时直接发布该目录（不受同名目标影响）', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-outdir');

    // 一个多主机计划，名字与某台主机 id 相同（真实场景里容易选错导出目录）
    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.80',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    env.hosts.upsert({
      id: 'hk-relay',
      address: '203.0.113.81',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    env.plans.save(
      PlanSchema.parse({
        schemaVersion: 2,
        name: 'lisa',
        topology: 'relay',
        scheme: 'relay-landing',
        hosts: { relay: 'hk-relay', landing: 'lisa' },
      }),
    );
    // 计划的导出目录：deployments/_plans/lisa/outputs
    writeExportOutputs(env.deployments.outputsDir({ planName: 'lisa' }), ['vless://plan#1']);
    const hostOutputs = env.deployments.outputsDir('lisa', 'single-3xui');
    writeExportOutputs(hostOutputs, ['vless://host#1', 'hysteria2://host#2']);

    const { config } = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-outdir',
      fetchImpl: cf.f,
    });

    // 显式给导出目录：发布的是这个目录里的内容（2 条入口）
    const r = await publishSubscription({
      dataDir: env.dir,
      vault: env.vault,
      target: 'lisa',
      outputsDir: hostOutputs,
      hostIds: ['lisa'],
      fetchImpl: cf.f,
    });
    expect(r.published).toHaveLength(1);
    expect(r.published[0]).toMatchObject({ target: 'host:lisa', entryCount: 2 });

    const kv = cf.kvFor(config.kvNamespaceId);
    const raw = await kv.get('target:host:lisa');
    const payload = JSON.parse(raw as string) as { linksBase64: string; mihomo: string };
    expect(Buffer.from(payload.linksBase64, 'base64').toString('utf8')).toContain(
      'hysteria2://host#2',
    );
    // 计划名与主机 id 同名时，两份配置各用各的键，不会互相覆盖
    const planRaw = await kv.get('target:plan:lisa');
    const planPayload = JSON.parse(planRaw as string) as { linksBase64: string };
    expect(Buffer.from(planPayload.linksBase64, 'base64').toString('utf8')).toContain(
      'vless://plan#1',
    );

    // 部署后自动同步：同样按显式目录发布
    const synced = await syncSubscriptionAfterDeploy({
      dataDir: env.dir,
      vault: env.vault,
      target: 'lisa',
      outputsDir: hostOutputs,
      hostIds: ['lisa'],
      fetchImpl: cf.f,
    });
    expect(synced).toEqual({ synced: true });
  });

  it('initSubscription：域名 / 账号变了时旧设备被吊销（本地记录、Vault、KV 索引都清掉）', async () => {
    const env = await createTempEnv();
    // 一个假 Cloudflare 里有两个账号：a.com -> accA，b.com -> accB
    const cf = fakeCloudflare({ zoneAccounts: { 'a.com': 'accA', 'b.com': 'accB' } });
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-switch');

    const first = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'a.com',
      subdomain: 'sub-a',
      fetchImpl: cf.f,
    });
    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.90',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    writeExportOutputs(env.deployments.outputsDir('lisa', 'single-3xui'), ['vless://x#1']);
    const device = await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'iphone',
      fetchImpl: cf.f,
    });
    const token = await env.vault.get(subscriptionDeviceTokenKey(device.device.id));
    expect(token).toBeTruthy();
    const kvA = cf.kvFor(first.config.kvNamespaceId);
    expect(await kvA.get(`tok:${device.device.tokenHash}`)).toBeTruthy();

    // 换到另一个账号（另一个 KV）初始化：旧设备必须被吊销
    const second = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'b.com',
      subdomain: 'sub-b',
      fetchImpl: cf.f,
    });
    expect(second.revokedDevices).toEqual(['iphone']);
    expect(second.config.devices).toEqual([]);
    expect(listSubscriptionDevices(env.dir)).toEqual([]);
    expect(await env.vault.get(subscriptionDeviceTokenKey(device.device.id))).toBeUndefined();
    // 旧 KV 里的 Token 索引真的没了（旧链接不再可用）
    expect(await kvA.get(`tok:${device.device.tokenHash}`)).toBeNull();
    // 旧 KV 里明文的客户端配置也清掉了（不留在 Cloudflare 上）
    expect(await kvA.get('target:host:h1')).toBeNull();
    // 并报告旧 KV 的 id，方便用户自己去清理
    expect(second.previousKvNamespaceId).toBe(first.config.kvNamespaceId);
  });

  it('initSubscription：推送失败只告警，订阅托管本身仍然就绪', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-warn');
    env.hosts.upsert({
      id: 'h1',
      address: '203.0.113.99',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    // mihomo.yaml 做成目录：读取时会失败，模拟推送出错
    const outputs = env.deployments.outputsDir('h1', 'single-3xui');
    mkdirSync(join(outputs, 'mihomo.yaml'), { recursive: true });
    writeFileSync(join(outputs, 'share-links.txt'), 'vless://x#1\n');

    const r = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-warn',
      fetchImpl: cf.f,
    });
    expect(r.config.hostname).toBe('sub-warn.example.com');
    expect(r.publishedTargets).toEqual([]);
    expect(r.warnings?.[0]).toContain('mihomo.yaml');
  });

  it('initSubscription：换账号但看不到旧 KV 时中止（不能假装已吊销）', async () => {
    const env = await createTempEnv();
    const cfA = fakeCloudflare({ accountId: 'accA' });
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-switch2');
    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-a',
      fetchImpl: cfA.f,
    });
    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.91',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    writeExportOutputs(env.deployments.outputsDir('lisa', 'single-3xui'), ['vless://x#1']);
    await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'iphone',
      fetchImpl: cfA.f,
    });

    // 另一个账号（当前 Token 看不到旧 KV）：必须报错中止，旧设备记录保留
    const cfB = fakeCloudflare({ accountId: 'accB' });
    await expect(
      initSubscription({
        dataDir: env.dir,
        vault: env.vault,
        domain: 'example.com',
        subdomain: 'sub-b',
        fetchImpl: cfB.f,
      }),
    ).rejects.toThrow(/无法清理旧订阅设备/);
    // 本地记录仍在（没有假装吊销成功）
    expect(listSubscriptionDevices(env.dir).map((d) => d.name)).toEqual(['iphone']);
  });

  it('registerDeviceTokens：裸 Token 也会被遮蔽（不进日志 / 上报）', async () => {
    const env = await createTempEnv();
    await env.vault.set(subscriptionDeviceTokenKey('iphone'), 'a'.repeat(64));
    const redactor = new Redactor();
    await registerDeviceTokens(redactor, env.vault, [
      {
        id: 'iphone',
        name: 'iphone',
        target: 'planA',
        tokenHash: 'b'.repeat(64),
        createdAt: '2026-12-03T10:00:00.000Z',
      },
    ]);
    const raw = 'a'.repeat(64);
    expect(redactor.redact(`token=${raw}`)).toBe('token={{secret:subscription.iphone}}');
    expect(redactor.redact(`https://sub.example.com/${raw}`)).toBe(
      'https://sub.example.com/{{secret:subscription.iphone}}',
    );
  });

  it('revokeSubscriptionDevice：看不到旧 KV 时报错并保留本地记录（不能假装吊销成功）', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare({ accountId: 'accA' });
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-revoke');
    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-rev',
      fetchImpl: cf.f,
    });
    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.95',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    writeExportOutputs(env.deployments.outputsDir('lisa', 'single-3xui'), ['vless://x#1']);
    const device = await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'iphone',
      fetchImpl: cf.f,
    });
    const kvA = cf.kvFor(new SubscriptionStore(env.dir).require().kvNamespaceId);
    expect(await kvA.get(`tok:${device.device.tokenHash}`)).toBeTruthy();

    // 换成一个看不到旧 KV 的 Token（另一个账号）：吊销必须失败，且本地记录保留
    const otherAccount = fakeCloudflare({ accountId: 'accB' });
    await expect(
      revokeSubscriptionDevice({
        dataDir: env.dir,
        vault: env.vault,
        deviceName: 'iphone',
        fetchImpl: otherAccount.f,
      }),
    ).rejects.toThrow(/KV/);
    expect(listSubscriptionDevices(env.dir).map((d) => d.name)).toEqual(['iphone']);
    expect(await env.vault.get(subscriptionDeviceTokenKey(device.device.id))).toBeTruthy();
    // 旧链接仍然有效（所以必须报错而不是报成功）
    expect(await kvA.get(`tok:${device.device.tokenHash}`)).toBeTruthy();
  });

  it('同账号换域名：旧设备不吊销，但结果里要明确报告（旧链接仍然可用）', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare({ zoneAccounts: { 'a.com': 'accA', 'b.com': 'accA' } });
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-domain');
    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'a.com',
      subdomain: 'sub-a',
      fetchImpl: cf.f,
    });
    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.96',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    writeExportOutputs(env.deployments.outputsDir('lisa', 'single-3xui'), ['vless://x#1']);
    const device = await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'iphone',
      fetchImpl: cf.f,
    });

    const second = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'b.com',
      subdomain: 'sub-b',
      fetchImpl: cf.f,
    });
    expect(second.revokedDevices).toEqual([]);
    expect(second.keptDevices).toEqual(['iphone']);
    expect(second.previousHostname).toBe('sub-a.a.com');
    // 旧地址下的链接仍然可用（所以必须报告出来）
    const kv = cf.kvFor(second.config.kvNamespaceId);
    expect(await kv.get(`tok:${device.device.tokenHash}`)).toBeTruthy();
  });

  it('KV 命名空间按订阅实例隔离：两台机器用同一个账号不会共用一个 KV', async () => {
    const cf = fakeCloudflare();
    const mk = async () => {
      const dir = mkdtempSync(join(tmpdir(), 'vp-sub-multi-'));
      tempDirs.push(dir);
      const key = new MemoryMasterKey();
      const vault = new Vault(join(dir, 'vault.json'), key);
      await vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-multi');
      await vault.set(cloudflareSecretKeys.subscriptionToken, 'cf-tok-multi');
      return { dir, vault };
    };
    const a = await mk();
    const b = await mk();
    const cfgA = await initSubscription({
      dataDir: a.dir,
      vault: a.vault,
      domain: 'example.com',
      subdomain: 'sub-a',
      fetchImpl: cf.f,
    });
    const cfgB = await initSubscription({
      dataDir: b.dir,
      vault: b.vault,
      domain: 'example.com',
      subdomain: 'sub-b',
      fetchImpl: cf.f,
    });
    expect(cfgA.config.kvNamespaceId).not.toBe(cfgB.config.kvNamespaceId);
    expect(cfgA.config.kvTitle).not.toBe(cfgB.config.kvTitle);
    // Worker 脚本名也要按实例隔离：同名脚本会被整体覆盖，绑到另一台机器的 KV 上
    expect(cfgA.config.workerName).not.toBe(cfgB.config.workerName);
    const aWorker = cf.workers.get(cfgA.config.workerName);
    expect(aWorker?.metadata).toMatchObject({
      bindings: [{ name: 'SUB_KV', namespace_id: cfgA.config.kvNamespaceId }],
    });
    // 同一台机器重复 init：复用同一个 KV（幂等）
    const again = await initSubscription({
      dataDir: a.dir,
      vault: a.vault,
      domain: 'example.com',
      subdomain: 'sub-a',
      fetchImpl: cf.f,
    });
    expect(again.config.kvNamespaceId).toBe(cfgA.config.kvNamespaceId);
  });

  it('同一导出目录只有一个目标键：单角色计划与主机不产生两个键', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-same-dir');

    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.99',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    // 单角色计划：导出目录就是这台主机的目录
    env.plans.save(
      PlanSchema.parse({
        schemaVersion: 2,
        name: 'jp',
        topology: 'single',
        scheme: 'single-3xui',
        hosts: { main: 'lisa' },
      }),
    );
    writeExportOutputs(env.deployments.outputsDir('lisa', 'single-3xui'), ['vless://x#1']);

    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-one',
      fetchImpl: cf.f,
    });

    // 用主机名发布：应该命中该目录对应的规范目标（计划），而不是另造一个 host: 键
    await publishSubscription({
      dataDir: env.dir,
      vault: env.vault,
      target: 'lisa',
      fetchImpl: cf.f,
    });
    const cfg = new SubscriptionStore(env.dir).require();
    expect(Object.keys(cfg.published)).toEqual(['plan:jp']);
    const kv = cf.kvFor(cfg.kvNamespaceId);
    expect(await kv.get('target:plan:jp')).toBeTruthy();
    expect(await kv.get('target:host:lisa')).toBeNull();

    // 设备绑定也用同一个键
    const device = await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'iphone',
      fetchImpl: cf.f,
    });
    expect(device.device.target).toBe('plan:jp');
  });

  it('订阅专用 Token 优先：与 CDN 备用入口的 Token 分开存', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cdn-token');
    await env.vault.set(cloudflareSecretKeys.subscriptionToken, 'sub-token');

    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-token',
      fetchImpl: cf.f,
    });
    const authHeaders = cf.calls.map((c) => c.auth);
    expect(authHeaders.every((a) => a === 'Bearer sub-token')).toBe(true);
  });

  it('旧配置（没有 kvTitle / 固定脚本名）升级时沿用原 KV，不吊销已有设备', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-legacy');
    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.98',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    writeExportOutputs(env.deployments.outputsDir('lisa', 'single-3xui'), ['vless://x#1']);

    // 造一份旧格式的本地配置：没有 kvTitle，脚本名是旧的固定名
    const legacy = new SubscriptionStore(env.dir);
    legacy.save({
      version: 1,
      domain: 'example.com',
      hostname: 'sub-legacy.example.com',
      zoneId: 'zone1',
      accountId: 'acc1',
      kvNamespaceId: 'kv-legacy-1',
      workerName: 'vps-pilot-sub',
      createdAt: '2026-12-01T00:00:00.000Z',
      published: {},
      devices: [],
    });

    const r = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-legacy',
      fetchImpl: cf.f,
    });
    expect(r.config.kvNamespaceId).toBe('kv-legacy-1');
    expect(r.config.workerName).not.toBe('vps-pilot-sub');
    expect(r.revokedDevices).toEqual([]);
  });

  it('已发布的目标全部失效时：说清楚真实原因，不默默推别的目标', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-stale');
    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.97',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    writeExportOutputs(env.deployments.outputsDir('lisa', 'single-3xui'), ['vless://x#1']);
    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-stale',
      fetchImpl: cf.f,
    });
    // 手工把已发布记录改成不存在的计划名
    const store = new SubscriptionStore(env.dir);
    const cfg = store.require();
    store.save({ ...cfg, published: { 'plan:gone': { updatedAt: 'x', entryCount: 1 } } });

    await expect(
      publishSubscription({ dataDir: env.dir, vault: env.vault, fetchImpl: cf.f }),
    ).rejects.toThrow(/plan:gone/);
  });

  it('目标键改名时迁移已发布记录与设备绑定（设备不会静默停更）', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.96',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    writeExportOutputs(env.deployments.outputsDir('lisa', 'single-3xui'), ['vless://x#1']);
    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-move',
      fetchImpl: cf.f,
    });
    // 先按单机主机发布，设备也绑在 host:lisa 上
    await publishSubscription({
      dataDir: env.dir,
      vault: env.vault,
      target: 'host:lisa',
      fetchImpl: cf.f,
    });
    const device = await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'iphone',
      fetchImpl: cf.f,
    });
    expect(device.device.target).toBe('host:lisa');

    // 用户后来为同一台机器建了计划：规范目标变成 plan:jp
    env.plans.save(
      PlanSchema.parse({
        schemaVersion: 2,
        name: 'jp',
        topology: 'single',
        scheme: 'single-3xui',
        hosts: { main: 'lisa' },
      }),
    );

    const r = await publishSubscription({
      dataDir: env.dir,
      vault: env.vault,
      fetchImpl: cf.f,
    });
    // 已发布记录与设备绑定都迁移到新键，并给出提示
    const cfg = new SubscriptionStore(env.dir).require();
    expect(Object.keys(cfg.published)).toEqual(['plan:jp']);
    expect(cfg.devices[0]?.target).toBe('plan:jp');
    expect(r.warnings?.join('\n')).toContain('host:lisa → plan:jp');
    // 同一目标只推一次
    expect(r.published.map((x) => x.target)).toEqual(['plan:jp']);
  });

  it('旧配置升级（不传 --subdomain）：换新 hostname，不被旧脚本绑定卡住', async () => {
    const env = await createTempEnv();
    const legacy = new SubscriptionStore(env.dir);
    legacy.save({
      version: 1,
      domain: 'example.com',
      hostname: 'sub-legacy.example.com',
      zoneId: 'zone1',
      accountId: 'acc1',
      kvNamespaceId: 'kv-legacy-1',
      workerName: 'vps-pilot-sub',
      createdAt: '2026-12-01T00:00:00.000Z',
      published: {},
      devices: [],
    });
    // 假 Cloudflare 里：旧 hostname 绑着旧脚本
    const withOldBinding = fakeCloudflare({
      seedWorkerDomains: [
        { id: 'wd-old', hostname: 'sub-legacy.example.com', service: 'vps-pilot-sub' },
      ],
    });

    const r = await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      fetchImpl: withOldBinding.f,
    });
    expect(r.config.hostname).not.toBe('sub-legacy.example.com');
    expect(r.config.hostname).toMatch(/^sub-[0-9a-f]{8}\.example\.com$/);
    expect(r.config.workerName).not.toBe('vps-pilot-sub');
    expect(r.previousHostname).toBe('sub-legacy.example.com');
  });

  it('计划名与主机 id 同名时：两个目标各用各的键，都能单独发布与刷新', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    await env.vault.set(cloudflareSecretKeys.apiToken, 'cf-tok-same');

    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.97',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    env.hosts.upsert({
      id: 'hk-relay',
      address: '203.0.113.98',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    env.plans.save(
      PlanSchema.parse({
        schemaVersion: 2,
        name: 'lisa',
        topology: 'relay',
        scheme: 'relay-landing',
        hosts: { relay: 'hk-relay', landing: 'lisa' },
      }),
    );
    writeExportOutputs(env.deployments.outputsDir({ planName: 'lisa' }), ['vless://plan#1']);
    writeExportOutputs(env.deployments.outputsDir('lisa', 'single-3xui'), ['vless://host#1']);

    const targets = listDeployableTargets(env.dir).map((t) => `${t.kind}:${t.name}`);
    expect(targets.sort()).toEqual(['host:lisa', 'plan:lisa']);

    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-same',
      fetchImpl: cf.f,
    });

    // 两个目标都能按复合键单独发布，且互不覆盖
    await publishSubscription({
      dataDir: env.dir,
      vault: env.vault,
      target: 'host:lisa',
      fetchImpl: cf.f,
    });
    const cfg = new SubscriptionStore(env.dir).require();
    const kv = cf.kvFor(cfg.kvNamespaceId);
    const hostRaw = await kv.get('target:host:lisa');
    const planRaw = await kv.get('target:plan:lisa');
    expect(
      Buffer.from(
        (JSON.parse(hostRaw as string) as { linksBase64: string }).linksBase64,
        'base64',
      ).toString('utf8'),
    ).toContain('vless://host#1');
    expect(
      Buffer.from(
        (JSON.parse(planRaw as string) as { linksBase64: string }).linksBase64,
        'base64',
      ).toString('utf8'),
    ).toContain('vless://plan#1');
  });

  it('端到端：发布 Mihomo v3 与 sing-box 1.12+ 完整配置并按客户端分发；纯 CDN 无 sing-box.json 也可发布', async () => {
    const env = await createTempEnv();
    const cf = fakeCloudflare();
    env.hosts.upsert({
      id: 'h-v3',
      address: '203.0.113.100',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });

    const exits = buildClientExits([
      {
        id: 'main',
        name: 'lisa',
        reality: {
          name: 'lisa',
          server: '203.0.113.100',
          port: 443,
          uuid: '11111111-2222-4333-8444-555555555555',
          sni: 'www.apple.com',
          publicKey: 'PUBKEY123456',
          shortId: 'abcd1234',
        },
        hysteria2: {
          name: 'lisa',
          server: '203.0.113.100',
          port: 443,
          password: 'hy2-password-1234',
          sni: 'www.apple.com',
          pinSHA256: 'a'.repeat(64),
        },
        cdn: {
          name: 'lisa',
          cdnHost: 'cdn.example.com',
          port: 2087,
          uuid: '22222222-2222-4333-8444-555555555555',
          path: '/xhttp-path',
          fingerprint: 'chrome',
        },
      },
    ]);
    const rules = {
      repo: 'MetaCubeX/meta-rules-dat',
      commit: '1234567890abcdef1234567890abcdef12345678',
      singCommit: 'abcdef1234567890abcdef1234567890abcdef12',
      urlTemplate: 'https://cdn.jsdelivr.net/gh/{repo}@{commit}/{path}',
    };
    const mihomoText = mihomoConfigV2(exits, { rules });
    const singBoxText = singBoxConfigV2(exits, { rules });
    const linksText = exits.flatMap((e) => e.entries.map((x) => x.shareLink));

    const outDir = env.deployments.outputsDir('h-v3', 'single-3xui');
    writeExportOutputs(outDir, linksText, mihomoText);
    writeFileSync(join(outDir, 'sing-box.json'), singBoxText, { mode: 0o600 });

    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-v3',
      fetchImpl: cf.f,
    });
    const added = await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'phone',
      fetchImpl: cf.f,
    });

    const cfg = new SubscriptionStore(env.dir).require();
    const kv = cf.kvFor(cfg.kvNamespaceId);

    // Clash Verge -> Mihomo v3（含 dns 防泄漏、用途分组、CDN chrome 指纹）
    const clashRes = await handleSubscriptionRequest(
      new Request(added.url, { headers: { 'User-Agent': 'Clash-Verge/2.0.2' } }),
      kv,
    );
    expect(clashRes.status).toBe(200);
    const clashBody = await clashRes.text();
    expect(clashBody).toBe(mihomoText);
    expect(clashBody).toContain('ai_domain');
    expect(clashBody).toContain('client-fingerprint: chrome');

    // sing-box SFA -> 完整 sing-box 1.12+ 配置
    const sfaRes = await handleSubscriptionRequest(
      new Request(added.url, { headers: { 'User-Agent': 'SFA/1.12.0' } }),
      kv,
    );
    expect(sfaRes.status).toBe(200);
    expect(sfaRes.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    const sfaBody = await sfaRes.text();
    expect(sfaBody).toBe(singBoxText);
    expect(sfaBody).toContain('"inbounds"');
    expect(sfaBody).toContain('"default_domain_resolver"');

    // Shadowrocket -> Base64 分享链接（含 fp=chrome）
    const srRes = await handleSubscriptionRequest(
      new Request(added.url, { headers: { 'User-Agent': 'Shadowrocket/2.2' } }),
      kv,
    );
    expect(srRes.status).toBe(200);
    const decodedLinks = Buffer.from(await srRes.text(), 'base64').toString('utf8');
    expect(decodedLinks).toContain('fp=chrome');

    // 无 sing-box.json（如纯 CDN 导出目录）仍可成功发布，且 payload 不含 singBox
    env.hosts.upsert({
      id: 'h-cdn',
      address: '203.0.113.101',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    const cdnDir = env.deployments.outputsDir('h-cdn', 'single-3xui');
    writeExportOutputs(cdnDir, ['vless://cdn-only#cdn'], 'proxies:\n  - name: cdn\n');
    const pub = await publishSubscription({
      dataDir: env.dir,
      vault: env.vault,
      target: 'host:h-cdn',
      fetchImpl: cf.f,
    });
    expect(pub.published).toHaveLength(1);
    const cdnRaw = await kv.get('target:host:h-cdn');
    expect((JSON.parse(cdnRaw as string) as { singBox?: string }).singBox).toBeUndefined();
  });

  it('目标键迁移（host:lisa -> plan:jp）同步更新 KV 中的 tok:*，旧设备 Token 拉取返回 200', async () => {
    const env = await createTempEnv();
    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.10',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    const cf = fakeCloudflare();
    const outDir = env.deployments.outputsDir('lisa', 'single-3xui');
    writeExportOutputs(outDir, ['vless://v1#old'], 'proxies:\n  - name: old\n');

    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-mig',
      fetchImpl: cf.f,
    });
    const added = await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'ipad',
      target: 'host:lisa',
      fetchImpl: cf.f,
    });
    expect(added.device.target).toBe('host:lisa');

    // 同台机器新建单机计划（共享同一个 outputsDir）：规范键变为 plan:jp
    env.plans.save({
      schemaVersion: 2,
      name: 'jp',
      topology: 'single',
      scheme: 'single-3xui',
      features: { cdn: false, relayOwnNode: false },
      hosts: { main: 'lisa' },
      systemState: { lisa: 'fresh' },
      security: {
        sshKeyLogin: true,
        disablePassword: true,
        sshPort: 22,
        fail2ban: true,
        firewall: false,
      },
      inputs: { inboundPort: '24001', realityTarget: 'www.microsoft.com' },
      options: { agent: false, agentConfirm: true },
    });
    writeExportOutputs(outDir, ['vless://v2#new'], 'proxies:\n  - name: new\n');

    const res = await publishSubscription({
      dataDir: env.dir,
      vault: env.vault,
      fetchImpl: cf.f,
    });
    expect(res.warnings?.some((w) => w.includes('host:lisa → plan:jp'))).toBe(true);

    const cfg = new SubscriptionStore(env.dir).require();
    const kv = cf.kvFor(cfg.kvNamespaceId);
    expect(await kv.get('target:host:lisa')).toBeNull();
    expect(await kv.get('target:plan:jp')).not.toBeNull();

    const tokRaw = await kv.get(`tok:${added.device.tokenHash}`);
    expect((JSON.parse(tokRaw as string) as { target: string }).target).toBe('plan:jp');

    // 用旧设备订阅链接拉取应直接成功（200）且拿到新配置
    const pullRes = await handleSubscriptionRequest(
      new Request(added.url, { headers: { 'User-Agent': 'Clash-Verge/2.0.2' } }),
      kv,
    );
    expect(pullRes.status).toBe(200);
    expect(await pullRes.text()).toContain('name: new');
  });

  it('目标键迁移写新 target 失败时，不会提前删除 KV 里的旧 target 键', async () => {
    const env = await createTempEnv();
    env.hosts.upsert({
      id: 'lisa',
      address: '203.0.113.10',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    const cf = fakeCloudflare();
    const outDir = env.deployments.outputsDir('lisa', 'single-3xui');
    writeExportOutputs(outDir, ['vless://v1#old'], 'proxies:\n  - name: old\n');

    await initSubscription({
      dataDir: env.dir,
      vault: env.vault,
      domain: 'example.com',
      subdomain: 'sub-mig-fail',
      fetchImpl: cf.f,
    });
    const added = await addSubscriptionDevice({
      dataDir: env.dir,
      vault: env.vault,
      deviceName: 'mac',
      target: 'host:lisa',
      fetchImpl: cf.f,
    });
    env.plans.save({
      schemaVersion: 2,
      name: 'jp',
      topology: 'single',
      scheme: 'single-3xui',
      features: { cdn: false, relayOwnNode: false },
      hosts: { main: 'lisa' },
      systemState: { lisa: 'fresh' },
      security: {
        sshKeyLogin: true,
        disablePassword: true,
        sshPort: 22,
        fail2ban: true,
        firewall: false,
      },
      inputs: { inboundPort: '24001', realityTarget: 'www.microsoft.com' },
      options: { agent: false, agentConfirm: true },
    });

    const failingFetch: typeof cf.f = async (url, init) => {
      if (init?.method === 'PUT' && url.includes('/values/target%3Aplan%3Ajp')) {
        return new Response(
          JSON.stringify({ success: false, errors: [{ code: 500, message: 'KV write failed' }] }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return cf.f(url, init);
    };

    await expect(
      publishSubscription({ dataDir: env.dir, vault: env.vault, fetchImpl: failingFetch }),
    ).rejects.toThrow();

    const cfg = new SubscriptionStore(env.dir).require();
    const kv = cf.kvFor(cfg.kvNamespaceId);
    // 旧 target 仍在 KV 中，设备拉取依然正常
    expect(await kv.get('target:host:lisa')).not.toBeNull();
    const pullRes = await handleSubscriptionRequest(
      new Request(added.url, { headers: { 'User-Agent': 'Clash-Verge/2.0.2' } }),
      kv,
    );
    expect(pullRes.status).toBe(200);
  });
});
