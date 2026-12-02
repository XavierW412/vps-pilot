import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { playbooksDir } from '../app.js';
import { fakeCloudflare } from '../cloudflare/fake-cloudflare.js';
import { testKeygen } from '../cloudflare/test-fixtures.js';
import { registerLocalAction } from '../engine/runner.js';
import { makeHarness } from '../engine/test-helpers.js';
import { PlanSchema } from '../plan/types.js';
import { validatePlan } from '../plan/validate.js';
import { loadScheme } from '../playbook/loader.js';
import { cloudflareSecretKeys } from '../secrets/keys.js';
import { setCdnFetch, setCdnKeygen } from './cdn.js';

// single + cdn、relay + cdn：编排器级（假 SSH + 假 Cloudflare fetch），不访问真实网络。
// 检查：证书 / 私钥只进出口机的脚本、Token 不进日志与脚本、阶段顺序、导出里有 -cdn 分享链接。

const TOKEN = 'cf-token-SECRET-0123456789';

registerLocalAction('client-probe', async () => ({
  status: 'ok',
  facts: { client_probe: 'ok' },
  warnings: [],
  log: [],
}));

beforeEach(() => setCdnKeygen(testKeygen));
afterEach(() => {
  setCdnFetch(undefined);
  setCdnKeygen(undefined);
});

const noSsh = { sshKeyLogin: false, disablePassword: false, sshPort: 22, fail2ban: true };
const hosts = { get: (id: string) => ({ id }) as never };

describe('方案级校验', () => {
  it('single / relay + cdn 的计划通过 validatePlan 与 loader', () => {
    const single = PlanSchema.parse({
      schemaVersion: 2,
      name: 'p1',
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'solo' },
      systemState: { solo: 'fresh' },
      features: { cdn: true },
      cdn: { domain: 'example.com', setSslStrict: true },
      inputs: { inboundPort: '24680', cdnPort: '2053' },
    });
    expect(validatePlan(single, loadScheme('single-3xui'), hosts)).toEqual([]);
    const relay = PlanSchema.parse({
      schemaVersion: 2,
      name: 'p2',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'a', landing: 'b' },
      systemState: { a: 'fresh', b: 'fresh' },
      features: { cdn: true },
      cdn: { domain: 'example.com' },
      inputs: { relayPort: '24001', landingPort: '25001', cdnPort: '8443' },
    });
    expect(validatePlan(relay, loadScheme('relay-landing'), hosts)).toEqual([]);
    // cdnPort 必须是 Cloudflare 支持的端口
    const bad = { ...relay, inputs: { ...relay.inputs, cdnPort: '9999' } };
    expect(validatePlan(bad, loadScheme('relay-landing'), hosts).join()).toContain('Cloudflare');
  });
});

describe('single + cdn（假 SSH + 假 Cloudflare）', () => {
  it('跑通：证书只进主机脚本、DNS / 证书 / 入站 / 放行 / 探测 / 导出都发生；Token 不进日志', async () => {
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
    await h.vault.set(cloudflareSecretKeys.apiToken, TOKEN);
    h.net.rules['solo/common/probe/system'] = { out: ['::fact::os_family=apt', '::result::ok'] };
    h.net.rules['solo/common/probe/network'] = {
      out: ['::fact::public_ipv4=203.0.113.7', '::result::ok'],
    };
    const plan = PlanSchema.parse({
      schemaVersion: 2,
      name: 'cdn-single',
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'solo' },
      systemState: { solo: 'fresh' },
      security: noSsh,
      features: { cdn: true },
      cdn: { domain: 'example.com', subdomain: 'static-1a2b' },
      inputs: { inboundPort: '24680', cdnPort: '2053' },
      options: { agent: false },
    });
    const res = await h.orch.run(plan);
    expect(res.ok, res.message).toBe(true);

    // 步骤顺序
    const order = h.net.scripts.map((s) => s.stepId);
    const at = (k: string) => order.indexOf(k);
    expect(at('single-3xui/add-hysteria2')).toBeLessThan(at('common/cdn-allow/apply'));
    // 先只放行 Cloudflare 网段，再建 CDN 入站，最后才是 xray 加固
    expect(at('common/cdn-allow/apply')).toBeLessThan(at('single-3xui/add-cdn-inbound'));
    expect(at('single-3xui/add-cdn-inbound')).toBeLessThan(at('single-3xui/xray-hardening'));

    // add-cdn-inbound 拿到域名 / 端口 / 证书 / 私钥 / 入站 JSON
    const key = (await h.vault.get('deploy/solo/single-3xui/cdnKey')) as string;
    const cert = (await h.vault.get('deploy/solo/single-3xui/cdnCert')) as string;
    const add = h.net.scripts.find((s) => s.stepId === 'single-3xui/add-cdn-inbound')?.stdin ?? '';
    expect(add).toContain('export WITH_CDN_PORT=2053');
    expect(add).toContain('static-1a2b.example.com');
    expect(add).toContain('export SECRET_CDN_KEY=');
    expect(add).toContain(key.split('\n')[1] as string);
    const b64 = /export SECRET_CDN_INBOUND_JSON_B64=(\S+)/.exec(add)?.[1] ?? '';
    const inbound = JSON.parse(Buffer.from(b64.replace(/'/g, ''), 'base64').toString('utf8'));
    expect(inbound).toMatchObject({ port: 2053, tag: 'vps-pilot-cdn-2053', protocol: 'vless' });
    expect(JSON.parse(inbound.streamSettings).network).toBe('xhttp');
    // 其他不相关的步骤脚本里也许带着 SECRET_CDN_*（本角色密钥表），但绝不会有 Token
    for (const s of h.net.scripts) expect(s.stdin).not.toContain(TOKEN);

    // cdn-allow 参数：端口 + 锁定的 Cloudflare 网段
    const allow = h.net.scripts.find((s) => s.stepId === 'common/cdn-allow/apply')?.stdin ?? '';
    expect(allow).toContain('export WITH_PORTS=2053');
    expect(allow).toContain('173.245.48.0/20');

    // 导出：share-links.txt 里有 -cdn 节点；Mihomo / sing-box 不含 xhttp
    const links = readFileSync(join(res.outputsDir, 'share-links.txt'), 'utf8');
    expect(links).toContain('type=xhttp');
    expect(links).toContain('mode=packet-up');
    expect(links).toContain('@static-1a2b.example.com:2053?');
    expect(links).toContain(`#${encodeURIComponent('vps-pilot-reality · CDN 备用')}`);
    const mihomo = parse(readFileSync(join(res.outputsDir, 'mihomo.yaml'), 'utf8')) as {
      proxies: Array<Record<string, unknown>>;
      'proxy-groups': Array<{ name: string; proxies: string[] }>;
    };
    const cdnProxy = mihomo.proxies.find((p) => p.name === 'vps-pilot-reality · CDN 备用');
    expect(cdnProxy).toMatchObject({
      type: 'vless',
      server: 'static-1a2b.example.com',
      port: 2053,
      network: 'xhttp',
      tls: true,
      servername: 'static-1a2b.example.com',
      alpn: ['h2', 'http/1.1'],
    });
    expect(cdnProxy?.['xhttp-opts']).toMatchObject({ mode: 'packet-up' });
    // 备用 / 慢速：在出口组的最后，没有任何自动测速组
    const group = (n: string) => mihomo['proxy-groups'].find((g) => g.name === n)?.proxies;
    expect(group('vps-pilot-reality')?.at(-1)).toBe('vps-pilot-reality · CDN 备用');
    expect(group('AUTO')).toBeUndefined();
    expect(readFileSync(join(res.outputsDir, 'mihomo.yaml'), 'utf8')).toContain('v1.19.22');
    // sing-box 不支持 XHTTP：不导出
    expect(readFileSync(join(res.outputsDir, 'sing-box-outbounds.json'), 'utf8')).not.toContain(
      'xhttp',
    );
    expect(cert).toContain('BEGIN CERTIFICATE');

    // cdn-probe 经域名访问
    expect(cf.calls.some((c) => c.path.startsWith('PROBE static-1a2b.example.com:2053/'))).toBe(
      true,
    );

    // 日志 / 状态里没有 Token、私钥
    const log = readFileSync(res.logFile as string, 'utf8');
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain(key.split('\n')[1] as string);
    expect(JSON.stringify(res.state)).not.toContain(TOKEN);
  });

  it('续跑：重跑整个计划不重新申请证书、域名不变', async () => {
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
    await h.vault.set(cloudflareSecretKeys.apiToken, TOKEN);
    h.net.rules['solo/common/probe/system'] = { out: ['::fact::os_family=apt', '::result::ok'] };
    h.net.rules['solo/common/probe/network'] = {
      out: ['::fact::public_ipv4=203.0.113.7', '::result::ok'],
    };
    const plan = PlanSchema.parse({
      schemaVersion: 2,
      name: 'cdn-single2',
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'solo' },
      systemState: { solo: 'fresh' },
      security: noSsh,
      features: { cdn: true },
      cdn: { domain: 'example.com' },
      inputs: { inboundPort: '24680', cdnPort: '2053' },
      options: { agent: false },
    });
    const first = await h.orch.run(plan);
    expect(first.ok, first.message).toBe(true);
    const host = first.state.facts.main?.cdn_hostname as string;
    expect(host).toMatch(/^[a-z]+-[0-9a-f]{4}\.example\.com$/);
    const second = await h.orch.run(plan);
    expect(second.ok, second.message).toBe(true);
    expect(second.state.facts.main?.cdn_hostname).toBe(host);
    expect(cf.calls.filter((c) => c.path === '/certificates')).toHaveLength(1);
  });

  it('SSL 模式不是 strict：步骤失败并提示用户（不交给 agent），出口机不会被改动', async () => {
    setCdnFetch(fakeCloudflare({ ssl: 'full' }).f);
    const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
    await h.vault.set(cloudflareSecretKeys.apiToken, TOKEN);
    h.net.rules['solo/common/probe/system'] = { out: ['::fact::os_family=apt', '::result::ok'] };
    h.net.rules['solo/common/probe/network'] = {
      out: ['::fact::public_ipv4=203.0.113.7', '::result::ok'],
    };
    const plan = PlanSchema.parse({
      schemaVersion: 2,
      name: 'cdn-single3',
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'solo' },
      systemState: { solo: 'fresh' },
      security: noSsh,
      features: { cdn: true },
      cdn: { domain: 'example.com' },
      inputs: { inboundPort: '24680', cdnPort: '2053' },
      options: { agent: false },
    });
    const res = await h.orch.run(plan);
    expect(res.ok).toBe(false);
    expect(res.failedStep?.key).toBe('single-3xui/cdn-prepare');
    expect(res.userAction).toContain('Full (strict)');
    expect(h.net.scripts.some((s) => s.stepId === 'single-3xui/add-cdn-inbound')).toBe(false);
  });
});

describe('relay + cdn（假 SSH + 假 Cloudflare）', () => {
  it('证书 / 私钥 / CDN 密钥只进落地机的脚本，中转机的脚本里没有；落地机 CDN 入口不经中转', async () => {
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    const h = await makeHarness({
      root: playbooksDir(),
      hosts: { 'h-relay': '10.0.0.1', 'h-landing': '10.0.0.2' },
    });
    await h.vault.set(cloudflareSecretKeys.apiToken, TOKEN);
    for (const host of ['h-relay', 'h-landing']) {
      h.net.rules[`${host}/common/probe/system`] = {
        out: ['::fact::os_family=apt', '::result::ok'],
      };
    }
    h.net.rules['h-landing/common/probe/network'] = {
      out: ['::fact::public_ipv4=203.0.113.20', '::result::ok'],
    };
    const plan = PlanSchema.parse({
      schemaVersion: 2,
      name: 'cdn-relay',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'h-relay', landing: 'h-landing' },
      systemState: { 'h-relay': 'fresh', 'h-landing': 'fresh' },
      security: noSsh,
      features: { cdn: true },
      cdn: { domain: 'example.com', subdomain: 'img-00ff' },
      inputs: { relayPort: '24001', landingPort: '25001', cdnPort: '8443' },
      options: { agent: false },
    });
    const res = await h.orch.run(plan);
    expect(res.ok, res.message).toBe(true);

    const key = (await h.vault.get('deploy/h-landing/relay-landing/cdnKey')) as string;
    const keyBody = key.split('\n')[1] as string;
    const uuid = (await h.vault.get('deploy/h-landing/relay-landing/cdnClientUuid')) as string;
    const path = (await h.vault.get('deploy/h-landing/relay-landing/cdnPath')) as string;
    // 密钥只存在落地机的键下
    expect(await h.vault.get('deploy/h-relay/relay-landing/cdnKey')).toBeUndefined();
    expect(await h.vault.get('deploy/h-relay/relay-landing/cdnPath')).toBeUndefined();

    const landing = h.net.scriptsOf('h-landing').join('\n');
    expect(landing).toContain(keyBody);
    expect(landing).toContain(uuid);
    const relay = h.net.scriptsOf('h-relay').join('\n');
    for (const secret of [keyBody, uuid, path, 'cdnKey', 'CDN_CERT', 'CDN_KEY']) {
      expect(relay).not.toContain(secret);
    }
    // 中转机上没有任何 CDN 相关步骤
    expect(
      h.net.scripts
        .filter((s) => s.hostId === 'h-relay')
        .map((s) => s.stepId)
        .join(),
    ).not.toMatch(/cdn/);

    // 落地机：DNS 指向落地机的 IP；入站在落地机；cdn-allow 在落地机
    expect(cf.dns.get('img-00ff.example.com')?.content).toBe('203.0.113.20');
    const ids = h.net.scripts.filter((s) => s.hostId === 'h-landing').map((s) => s.stepId);
    expect(ids).toContain('single-3xui/add-cdn-inbound');
    expect(ids.indexOf('single-3xui/add-cdn-inbound')).toBeLessThan(
      ids.indexOf('single-3xui/xray-hardening'),
    );
    expect(ids).toContain('common/cdn-allow/apply');
    // 放行规则早于任何入站监听
    expect(ids.indexOf('common/cdn-allow/apply')).toBeLessThan(
      ids.indexOf('single-3xui/add-cdn-inbound'),
    );
    expect(ids.indexOf('common/cdn-allow/apply')).toBeLessThan(
      ids.indexOf('single-3xui/install-3xui'),
    );
    // landing-allow-relay 的端口列表不含 CDN 回源端口
    const lock =
      h.net.scripts.find((s) => s.stepId === 'relay-landing/landing-allow-relay')?.stdin ?? '';
    expect(lock).toContain('export WITH_PORTS=25001');
    expect(/export WITH_PORTS=(\S+)/.exec(lock)?.[1]).toBe('25001');

    // 导出：CDN 链接用落地机域名，不是中转机地址
    const links = readFileSync(join(res.outputsDir, 'share-links.txt'), 'utf8');
    expect(links).toContain('@img-00ff.example.com:8443?');
    expect(links).toContain(`path=%2F${path}`);
    // 探测走的是落地机的域名
    expect(cf.calls.some((c) => c.path.startsWith(`PROBE img-00ff.example.com:8443/${path}`))).toBe(
      true,
    );

    const log = readFileSync(res.logFile as string, 'utf8');
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain(keyBody);
  });

  it('不开 cdn：没有任何 CDN 步骤执行，Cloudflare 没被调用', async () => {
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    const h = await makeHarness({
      root: playbooksDir(),
      hosts: { 'h-relay': '10.0.0.1', 'h-landing': '10.0.0.2' },
    });
    for (const host of ['h-relay', 'h-landing']) {
      h.net.rules[`${host}/common/probe/system`] = {
        out: ['::fact::os_family=apt', '::result::ok'],
      };
    }
    const plan = PlanSchema.parse({
      schemaVersion: 2,
      name: 'nocdn-relay',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'h-relay', landing: 'h-landing' },
      systemState: { 'h-relay': 'fresh', 'h-landing': 'fresh' },
      security: noSsh,
      inputs: { relayPort: '24001', landingPort: '25001' },
      options: { agent: false },
    });
    const res = await h.orch.run(plan);
    expect(res.ok, res.message).toBe(true);
    expect(h.net.scripts.map((s) => s.stepId).join()).not.toMatch(/cdn/);
    expect(cf.calls).toEqual([]);
  });
});
