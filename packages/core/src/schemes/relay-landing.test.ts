import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { playbooksDir } from '../app.js';
import { registerLocalAction } from '../engine/runner.js';
import { makeHarness } from '../engine/test-helpers.js';
import { readEntriesFile } from '../export/client.js';
import { type Plan, PlanSchema } from '../plan/types.js';
import { validatePlan } from '../plan/validate.js';
import { loadScheme } from '../playbook/loader.js';
import { buildOverview } from '../wizard/overview.js';
import { realityNode } from './single-3xui.js';

// 真实的 relay-landing 方案 + 假 SSH：检查编排、密钥隔离、端口参数与 finish 阶段（经中转）。

const HOSTS: Record<string, string> = { 'h-relay': '10.0.0.1', 'h-landing': '10.0.0.2' };
const PORTS = { relayPort: '24001', landingPort: '25001', relayOwnPort: '26001' };

// 探测的网络部分换成记录：只记下“客户端实际要连的地址和端口”，不做真实连接
const probes: Array<{ stepId: string; server: string; port: number; publicKey: string }> = [];
registerLocalAction('client-probe', async (ctx, step, withParams) => {
  const node = realityNode(ctx, withParams);
  probes.push({
    stepId: step.key,
    server: node.server,
    port: node.port,
    publicKey: node.publicKey,
  });
  return { status: 'ok', facts: { client_probe: 'ok' }, warnings: [], log: [] };
});

function relayPlan(relayOwnNode: boolean, over: Record<string, unknown> = {}): Plan {
  return PlanSchema.parse({
    schemaVersion: 2,
    name: 'rl-plan',
    topology: 'relay',
    scheme: 'relay-landing',
    hosts: { relay: 'h-relay', landing: 'h-landing' },
    systemState: { 'h-relay': 'fresh', 'h-landing': 'fresh' },
    // 不改 SSH 端口、不做密钥登录：跳过需要本机密钥和防失联确认的模块，专注本方案的步骤
    security: { sshKeyLogin: false, disablePassword: false, sshPort: 22, fail2ban: true },
    features: { cdn: false, relayOwnNode },
    inputs: { ...PORTS },
    options: { agent: false },
    ...over,
  });
}

async function setup() {
  const h = await makeHarness({ root: playbooksDir(), hosts: HOSTS });
  for (const host of Object.keys(HOSTS)) {
    h.net.rules[`${host}/common/probe/system`] = {
      out: ['::fact::os_family=apt', '::result::ok'],
      delayMs: 40,
    };
  }
  // 中转机的公网地址（探测）与出口地址（relay-forward 输出）会并入落地机的放行名单
  h.net.rules['h-relay/common/probe/network'] = {
    out: ['::fact::public_ipv4=10.0.0.1', '::result::ok'],
  };
  h.net.rules['h-relay/relay-landing/relay-forward'] = {
    out: ['::fact::relay_egress_ip=10.0.0.77', '::result::ok'],
  };
  probes.length = 0;
  return h;
}

const secretOf = async (h: Awaited<ReturnType<typeof setup>>, host: string, name: string) =>
  (await h.vault.get(`deploy/${host}/relay-landing/${name}`)) as string;

const scriptOf = (h: Awaited<ReturnType<typeof setup>>, host: string, stepId: string) =>
  h.net.scripts.find((s) => s.hostId === host && s.stepId === stepId)?.stdin ?? '';

/** 脚本里 base64 的入站 JSON */
function inboundOf(stdin: string): { port: number; tag: string; settings: string } {
  const b64 = /export SECRET_INBOUND_JSON_B64=(\S+)/.exec(stdin)?.[1] ?? '';
  return JSON.parse(Buffer.from(b64.replace(/'/g, ''), 'base64').toString('utf8'));
}

describe('relay-landing 方案：计划与总览', () => {
  const scheme = loadScheme('relay-landing');

  it('方案能加载；relayOwnNode 和 cdn 都在能力声明里（validatePlan 通过）', () => {
    const hosts = { get: (id: string) => ({ id }) as never };
    expect(validatePlan(relayPlan(false), scheme, hosts)).toEqual([]);
    expect(validatePlan(relayPlan(true), scheme, hosts)).toEqual([]);
    const cdn = relayPlan(false, {
      features: { cdn: true, relayOwnNode: false },
      cdn: { domain: 'example.com' },
      inputs: { ...PORTS, cdnPort: '2053' },
    });
    expect(validatePlan(cdn, scheme, hosts)).toEqual([]);
  });

  it('总览：prepare 两台并行（时间取最大），各阶段步骤与入口都在', () => {
    const hostRecords = Object.fromEntries(
      Object.entries(HOSTS).map(([id, address]) => [
        id,
        { id, address, sshPort: 22, username: 'root', auth: 'password' as const, createdAt: '' },
      ]),
    );
    const ov = buildOverview(relayPlan(true), scheme, hostRecords);
    const relay = ov.hosts.find((x) => x.role === 'relay');
    const landing = ov.hosts.find((x) => x.role === 'landing');
    // 中转机（relayOwnNode 开）：prepare + relay-own + relay-forward（forEach 展开带出口角色前缀）+ 本地步骤
    expect(relay?.steps.map((s) => s.key)).toContain('landing:relay-landing/relay-forward');
    expect(relay?.steps.map((s) => s.key)).toContain('single-3xui/add-inbound');
    expect(relay?.steps.map((s) => s.key)).toContain('common/exit-fingerprint/apply');
    expect(landing?.steps.map((s) => s.key)).toContain('relay-landing/landing-allow-relay');
    expect(ov.entries.map((e) => e.id)).toEqual([
      'landing-reality-via-relay',
      'landing-hysteria2-via-relay',
      'relay-reality-own',
      'relay-hysteria2-own',
    ]);
    // 入口：经中转的连中转机 relayPort，自有节点连 relayOwnPort（Hysteria2 与 Reality 同端口号，UDP）
    expect(ov.entries[0]).toMatchObject({ connectAddress: '10.0.0.1', port: '24001' });
    expect(ov.entries[1]).toMatchObject({ connectAddress: '10.0.0.1', port: '24001' });
    expect(ov.entries[2]).toMatchObject({ connectAddress: '10.0.0.1', port: '26001' });
    expect(ov.entries[3]).toMatchObject({ connectAddress: '10.0.0.1', port: '26001' });
    // 放行端口：中转机 UDP = relayPort + relayOwnPort；落地机 UDP = landingPort
    const udp = (role: string) => ov.openPorts.find((o) => o.role === role)?.udp;
    expect(udp('relay')).toEqual([24001, 26001]);
    expect(udp('landing')).toEqual([25001]);
    // 防火墙选项对本方案无效：总览提示
    const fw = buildOverview(
      relayPlan(false, {
        security: { sshKeyLogin: false, disablePassword: false, sshPort: 22, firewall: true },
      }),
      scheme,
      hostRecords,
    );
    expect(fw.userActions.join('\n')).toContain('不支持“启用防火墙”');
    expect(ov.userActions.join('\n')).not.toContain('不支持“启用防火墙”');
    // 并行：总时间小于两台各自时间之和
    expect(ov.estimateSec).toBeLessThan(ov.hosts.reduce((a, x) => a + x.estimateSec, 0));
    // relayOwnNode 关：中转机没有 add-inbound / 出口指纹
    const off = buildOverview(relayPlan(false), scheme, hostRecords);
    const offRelay = off.hosts.find((x) => x.role === 'relay');
    expect(offRelay?.steps.map((s) => s.key)).not.toContain('single-3xui/add-inbound');
    expect(offRelay?.steps.map((s) => s.key)).not.toContain('common/exit-fingerprint/apply');
    expect(off.entries.map((e) => e.id)).toEqual([
      'landing-reality-via-relay',
      'landing-hysteria2-via-relay',
    ]);
  });
});

describe('relay-landing 编排（假 SSH）：relayOwnNode 关', () => {
  it('两台 prepare 并行；落地机拿落地机的密钥和 landingPort；中转机没有落地机的密钥', async () => {
    const h = await setup();
    const res = await h.orch.run(relayPlan(false));
    expect(res.ok, res.message).toBe(true);

    // prepare 并行：两台的 probe 交错
    const ev = h.net.events;
    const startLanding = ev.indexOf('start h-landing/common/probe/system');
    const endRelay = ev.indexOf('end h-relay/common/probe/system');
    expect(startLanding).toBeGreaterThan(-1);
    expect(startLanding).toBeLessThan(endRelay);

    // 落地机 add-inbound：端口是 landingPort，密钥是落地机自己的
    const add = scriptOf(h, 'h-landing', 'single-3xui/add-inbound');
    expect(add).toMatch(/export WITH_INBOUND_PORT=25001\n/);
    expect(inboundOf(add)).toMatchObject({ port: 25001, tag: 'vps-pilot-25001' });
    const landUuid = await secretOf(h, 'h-landing', 'clientUuid');
    expect(add).toContain(landUuid);
    // install-3xui 没有 with.inboundPort，relay-landing 也没有 inboundPort 输入：不生成入站 JSON，也不报错
    expect(scriptOf(h, 'h-landing', 'single-3xui/install-3xui')).not.toContain(
      'SECRET_INBOUND_JSON_B64',
    );
    const hard = scriptOf(h, 'h-landing', 'single-3xui/xray-hardening');
    expect(hard).toMatch(/export WITH_INBOUND_PORT=25001\n/);
    // 落地机是出口：有出口指纹；探测 / 基线等通用步骤两台都有
    expect(h.net.calls.get('h-landing/common/exit-fingerprint/apply')).toBe(1);
    expect(h.net.calls.get('h-relay/common/exit-fingerprint/apply')).toBeUndefined();

    // 中转机：转发参数正确，没有 3x-ui 相关步骤
    const fwd = scriptOf(h, 'h-relay', 'relay-landing/relay-forward');
    expect(fwd).toMatch(/export WITH_LISTEN_PORT=24001\n/);
    expect(fwd).toMatch(/export WITH_LANDING_ADDRESS=10\.0\.0\.2\n/);
    expect(fwd).toMatch(/export WITH_LANDING_PORT=25001\n/);
    expect(h.net.calls.get('h-relay/single-3xui/add-inbound')).toBeUndefined();

    // 落地机放行名单：端口列表 + 中转机地址
    const allow = scriptOf(h, 'h-landing', 'relay-landing/landing-allow-relay');
    expect(allow).toMatch(/export WITH_RELAY_ADDRESS=10\.0\.0\.1\n/);
    expect(allow).toMatch(/export WITH_PORTS=25001\n/);
    expect(allow).toMatch(/export WITH_RELAY_PUBLIC_IP=10\.0\.0\.1\n/);
    expect(allow).toMatch(/export WITH_RELAY_EGRESS_IP=10\.0\.0\.77\n/);

    // 密钥隔离：中转机的每个脚本里都没有落地机的任何密钥值
    const landSecrets = await Promise.all(
      [
        'clientUuid',
        'realityPrivateKey',
        'realityPublicKey',
        'realityShortId',
        'panelPassword',
      ].map((n) => secretOf(h, 'h-landing', n)),
    );
    for (const v of landSecrets) expect(v.length).toBeGreaterThan(5);
    for (const stdin of h.net.scriptsOf('h-relay')) {
      for (const v of landSecrets) expect(stdin).not.toContain(v);
    }
    // 中转机没有生成过自己用的节点密钥以外的东西；两台各有各的一份（同名不同值）
    expect(await secretOf(h, 'h-relay', 'clientUuid')).not.toBe(landUuid);
    expect(landSecrets[3]).not.toBe(await secretOf(h, 'h-relay', 'realityShortId'));
    expect(res.state.secretNames).toContain('clientUuid');
    expect(new Set(res.state.secretNames).size).toBe(res.state.secretNames.length);
  });

  it('finish：探测地址是中转机 relayPort（密钥取落地机的）；只导出一个节点', async () => {
    const h = await setup();
    const res = await h.orch.run(relayPlan(false));
    expect(res.ok, res.message).toBe(true);
    const landPub = await secretOf(h, 'h-landing', 'realityPublicKey');
    expect(probes).toEqual([
      {
        stepId: 'relay-landing/client-probe',
        server: '10.0.0.1',
        port: 24001,
        publicKey: landPub,
      },
    ]);
    // relay-own 阶段、自有节点探测都被跳过
    expect(res.state.steps['relay:relay-landing/client-probe-own']?.status).toBe('skipped');
    expect(res.state.steps['relay:single-3xui/add-inbound']?.status).toBe('skipped');

    const link = readFileSync(join(res.outputsDir, 'share-links.txt'), 'utf8').trim();
    expect(link.startsWith('vless://')).toBe(true);
    expect(link).toContain('@10.0.0.1:24001?');
    expect(link).toContain(`pbk=${landPub}`);
    expect(link).toContain(await secretOf(h, 'h-landing', 'clientUuid'));
    const mihomo = parse(readFileSync(join(res.outputsDir, 'mihomo.yaml'), 'utf8')) as {
      proxies: Array<{ server: string; port: number }>;
    };
    expect(mihomo.proxies.map((p) => `${p.server}:${p.port}`)).toEqual(['10.0.0.1:24001']);
  });
});

describe('relay-landing 编排（假 SSH）：relayOwnNode 开', () => {
  it('中转机自己部署节点：用自己的密钥和 relayOwnPort，先于转发；中转机也有出口指纹', async () => {
    const h = await setup();
    const res = await h.orch.run(relayPlan(true));
    expect(res.ok, res.message).toBe(true);

    const add = scriptOf(h, 'h-relay', 'single-3xui/add-inbound');
    expect(add).toMatch(/export WITH_INBOUND_PORT=26001\n/);
    expect(inboundOf(add)).toMatchObject({ port: 26001, tag: 'vps-pilot-26001' });
    const relayUuid = await secretOf(h, 'h-relay', 'clientUuid');
    const landUuid = await secretOf(h, 'h-landing', 'clientUuid');
    expect(relayUuid).not.toBe(landUuid);
    expect(add).toContain(relayUuid);
    expect(add).not.toContain(landUuid);
    expect(scriptOf(h, 'h-relay', 'single-3xui/xray-hardening')).toMatch(
      /export WITH_INBOUND_PORT=26001\n/,
    );
    expect(h.net.calls.get('h-relay/common/exit-fingerprint/apply')).toBe(1);

    // 顺序：relay-own 的 add-inbound 在 relay-forward 之前
    const ev = h.net.events;
    expect(ev.indexOf('end h-relay/single-3xui/add-inbound')).toBeLessThan(
      ev.indexOf('start h-relay/relay-landing/relay-forward'),
    );

    // 中转机的所有脚本里都没有落地机的密钥（含自己部署节点时）
    const landSecrets = await Promise.all(
      [
        'clientUuid',
        'realityPrivateKey',
        'realityPublicKey',
        'realityShortId',
        'panelPassword',
      ].map((n) => secretOf(h, 'h-landing', n)),
    );
    for (const stdin of h.net.scriptsOf('h-relay')) {
      for (const v of landSecrets) expect(stdin).not.toContain(v);
    }
    // 落地机的脚本里也没有中转机的密钥
    const relaySecrets = await Promise.all(
      ['clientUuid', 'realityPrivateKey', 'panelPassword'].map((n) => secretOf(h, 'h-relay', n)),
    );
    for (const stdin of h.net.scriptsOf('h-landing')) {
      for (const v of relaySecrets) expect(stdin).not.toContain(v);
    }
  });

  it('finish：两次探测（经中转 / 中转自有），导出两个节点，文件区分', async () => {
    const h = await setup();
    const res = await h.orch.run(relayPlan(true));
    expect(res.ok, res.message).toBe(true);
    expect(probes.map((p) => [p.stepId, p.server, p.port])).toEqual([
      ['relay-landing/client-probe', '10.0.0.1', 24001],
      ['relay-landing/client-probe-own', '10.0.0.1', 26001],
    ]);
    // 自有节点的公钥取自中转机自己的密钥，经中转的取自落地机的
    expect(probes[0]?.publicKey).toBe(await secretOf(h, 'h-landing', 'realityPublicKey'));
    expect(probes[1]?.publicKey).toBe(await secretOf(h, 'h-relay', 'realityPublicKey'));

    const links = readFileSync(join(res.outputsDir, 'share-links.txt'), 'utf8').trim().split('\n');
    expect(links).toHaveLength(2);
    expect(links[0]).toContain('@10.0.0.1:24001?');
    expect(links[1]).toContain('@10.0.0.1:26001?');
    expect(links[1]).toContain(await secretOf(h, 'h-relay', 'clientUuid'));
    expect(links[1]).toContain(`pbk=${await secretOf(h, 'h-relay', 'realityPublicKey')}`);
    expect(links[1]).toContain(`#${encodeURIComponent('vps-pilot-relay-中转 · Reality')}`);
    const mihomo = parse(readFileSync(join(res.outputsDir, 'mihomo.yaml'), 'utf8')) as {
      proxies: Array<{ name: string; server: string; port: number }>;
    };
    expect(mihomo.proxies.map((p) => `${p.name}@${p.server}:${p.port}`)).toEqual([
      'vps-pilot-relay · Reality@10.0.0.1:24001',
      'vps-pilot-relay-中转 · Reality@10.0.0.1:26001',
    ]);
    const sb = JSON.parse(
      readFileSync(join(res.outputsDir, 'sing-box.json'), 'utf8')
        .split('\n')
        .filter((l) => !l.startsWith('//'))
        .join('\n'),
    ) as { outbounds: Array<{ type: string; tag: string }> };
    // 2 个出站 + 2 个出口 selector + PROXY selector + direct
    expect(sb.outbounds.map((o) => `${o.type}:${o.tag}`)).toEqual([
      'vless:vps-pilot-relay · Reality',
      'vless:vps-pilot-relay-中转 · Reality',
      'selector:vps-pilot-relay',
      'selector:vps-pilot-relay-中转',
      'selector:PROXY',
      'selector:AI',
      'selector:流媒体',
      'selector:Telegram',
      'direct:direct',
    ]);

    // 再跑一次关掉 relayOwnNode：中转自有出口消失
    const again = await h.orch.run(relayPlan(false));
    expect(again.ok, again.message).toBe(true);
    expect(
      readFileSync(join(res.outputsDir, 'share-links.txt'), 'utf8').trim().split('\n'),
    ).toHaveLength(1);
    const entries = readEntriesFile(res.outputsDir);
    expect(entries?.exits.map((e) => e.id)).toEqual(['landing']);
  });
});

describe('relay-landing：单独执行 lockdown（中转机的出口地址事实缺失）', () => {
  it('relay_egress_ip / public_ipv4 缺失时取空串，不报 E_TEMPLATE', async () => {
    const h = await setup();
    // 先完整跑一遍，再清掉中转机的这两个事实，只执行落地机的 lockdown 步骤
    const first = await h.orch.run(relayPlan(false));
    expect(first.ok, first.message).toBe(true);
    delete first.state.facts.relay?.relay_egress_ip;
    delete first.state.facts.relay?.public_ipv4;
    h.deployments.save(first.state);
    h.net.scripts.length = 0;
    const res = await h.orch.run(relayPlan(false), { only: 'landing:landing-allow-relay' });
    expect(res.ok, res.message).toBe(true);
    const allow = scriptOf(h, 'h-landing', 'relay-landing/landing-allow-relay');
    expect(allow).toMatch(/export WITH_RELAY_PUBLIC_IP=''\n/);
    expect(allow).toMatch(/export WITH_RELAY_EGRESS_IP=''\n/);
    expect(allow).toMatch(/export WITH_LANDING_ADDRESS=10\.0\.0\.2\n/);
  });
});

describe('密钥日志脱敏：同名密钥两个角色各一份', () => {
  it('两台机器的同名密钥都不会明文进日志', async () => {
    const h = await setup();
    // 步骤回显各自的面板密码
    for (const host of Object.keys(HOSTS)) {
      h.net.rules[`${host}/single-3xui/install-3xui`] = (stdin) => {
        const v = /export SECRET_PANEL_PASSWORD=(\S+)/.exec(stdin)?.[1] ?? 'none';
        return { out: [`echo ${v}`, '::result::ok'] };
      };
    }
    const res = await h.orch.run(relayPlan(true));
    expect(res.ok, res.message).toBe(true);
    const log = readFileSync(res.logFile as string, 'utf8');
    for (const host of Object.keys(HOSTS)) {
      expect(log).not.toContain(await secretOf(h, host, 'panelPassword'));
    }
    expect(log).toContain('{{secret:relay.panelPassword}}');
    expect(log).toContain('{{secret:landing.panelPassword}}');
  });
});

// Hysteria2：落地机与中转自有节点各有证书事实和密码
const pinOf = (byte: string) => (byte.repeat(32).toUpperCase().match(/../g) as string[]).join(':');
const hy2Rule = (byte: string, sni = 'www.microsoft.com') => ({
  out: [
    `::fact::hy2_pin_sha256=${pinOf(byte)}`,
    `::fact::hy2_cert_b64=${Buffer.from(`PEM-${byte}\n`).toString('base64')}`,
    `::fact::hy2_sni=${sni}`,
    '::result::ok',
  ],
});

describe('relay-landing：Hysteria2', () => {
  it('落地机 / 中转自有节点各自 add-hysteria2：端口、密码按角色隔离，不进对方脚本', async () => {
    const h = await setup();
    h.net.rules['h-landing/single-3xui/add-hysteria2'] = hy2Rule('aa');
    h.net.rules['h-relay/single-3xui/add-hysteria2'] = hy2Rule('bb');
    const res = await h.orch.run(relayPlan(true));
    expect(res.ok, res.message).toBe(true);

    const hy2Json = (stdin: string) => {
      const b64 = /export SECRET_HY2_INBOUND_JSON_B64=(\S+)/.exec(stdin)?.[1] ?? '';
      return JSON.parse(Buffer.from(b64.replace(/'/g, ''), 'base64').toString('utf8'));
    };
    const landScript = scriptOf(h, 'h-landing', 'single-3xui/add-hysteria2');
    const relayScript = scriptOf(h, 'h-relay', 'single-3xui/add-hysteria2');
    expect(landScript).toMatch(/export WITH_INBOUND_PORT=25001\n/);
    expect(relayScript).toMatch(/export WITH_INBOUND_PORT=26001\n/);
    expect(hy2Json(landScript)).toMatchObject({ port: 25001, tag: 'vps-pilot-hy2-25001' });
    expect(hy2Json(relayScript)).toMatchObject({ port: 26001, tag: 'vps-pilot-hy2-26001' });

    const landPw = await secretOf(h, 'h-landing', 'hy2Password');
    const relayPw = await secretOf(h, 'h-relay', 'hy2Password');
    expect(landPw).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(relayPw).not.toBe(landPw);
    expect(JSON.parse(hy2Json(landScript).settings).clients[0].auth).toBe(landPw);
    expect(JSON.parse(hy2Json(relayScript).settings).clients[0].auth).toBe(relayPw);
    // 隔离：落地机密码不进中转机的任何脚本，反之亦然
    for (const stdin of h.net.scriptsOf('h-relay')) expect(stdin).not.toContain(landPw);
    for (const stdin of h.net.scriptsOf('h-landing')) expect(stdin).not.toContain(relayPw);
    // 顺序：中转自有节点的 add-hysteria2 在 relay-forward 之前
    const ev = h.net.events;
    expect(ev.indexOf('end h-relay/single-3xui/add-hysteria2')).toBeLessThan(
      ev.indexOf('start h-relay/relay-landing/relay-forward'),
    );
    // 日志不含明文密码
    const log = readFileSync(res.logFile as string, 'utf8');
    expect(log).not.toContain(landPw);
    expect(log).not.toContain(relayPw);
  });

  it('relayOwnNode 关：中转机没有 add-hysteria2', async () => {
    const h = await setup();
    h.net.rules['h-landing/single-3xui/add-hysteria2'] = hy2Rule('aa');
    const res = await h.orch.run(relayPlan(false));
    expect(res.ok, res.message).toBe(true);
    expect(h.net.calls.get('h-relay/single-3xui/add-hysteria2')).toBeUndefined();
    expect(h.net.calls.get('h-landing/single-3xui/add-hysteria2')).toBe(1);
  });

  it('导出（经中转）：Hysteria2 地址 = 中转机、端口 = relayPort，指纹 / 密码取落地机', async () => {
    const h = await setup();
    h.net.rules['h-landing/single-3xui/add-hysteria2'] = hy2Rule('aa');
    const res = await h.orch.run(relayPlan(false));
    expect(res.ok, res.message).toBe(true);
    const landPw = await secretOf(h, 'h-landing', 'hy2Password');
    const links = readFileSync(join(res.outputsDir, 'share-links.txt'), 'utf8').trim().split('\n');
    expect(links).toHaveLength(2);
    expect(links[0]).toContain('@10.0.0.1:24001?');
    expect(links[1]).toBe(
      `hysteria2://${landPw}@10.0.0.1:24001/?sni=www.microsoft.com&insecure=0&pinSHA256=${pinOf('aa')}#${encodeURIComponent('vps-pilot-relay · Hysteria2')}`,
    );
    const mihomo = parse(readFileSync(join(res.outputsDir, 'mihomo.yaml'), 'utf8')) as {
      proxies: Array<{ name: string; server: string; port: number }>;
    };
    expect(mihomo.proxies.map((p) => `${p.name}@${p.server}:${p.port}`)).toEqual([
      'vps-pilot-relay · Reality@10.0.0.1:24001',
      'vps-pilot-relay · Hysteria2@10.0.0.1:24001',
    ]);
  });

  it('导出（relay + own）：四个节点，自有节点的 Hysteria2 用中转机的证书和密码、端口 relayOwnPort', async () => {
    const h = await setup();
    h.net.rules['h-landing/single-3xui/add-hysteria2'] = hy2Rule('aa');
    h.net.rules['h-relay/single-3xui/add-hysteria2'] = hy2Rule('bb');
    const res = await h.orch.run(relayPlan(true));
    expect(res.ok, res.message).toBe(true);
    const relayPw = await secretOf(h, 'h-relay', 'hy2Password');
    const landPw = await secretOf(h, 'h-landing', 'hy2Password');

    const links = readFileSync(join(res.outputsDir, 'share-links.txt'), 'utf8').trim().split('\n');
    expect(links.map((l) => l.split('://')[0])).toEqual([
      'vless',
      'hysteria2',
      'vless',
      'hysteria2',
    ]);
    expect(links[1]).toContain(`${landPw}@10.0.0.1:24001/`);
    expect(links[1]).toContain(
      `pinSHA256=${pinOf('aa')}#${encodeURIComponent('vps-pilot-relay · Hysteria2')}`,
    );
    expect(links[3]).toContain(`${relayPw}@10.0.0.1:26001/`);
    expect(links[3]).toContain(
      `pinSHA256=${pinOf('bb')}#${encodeURIComponent('vps-pilot-relay-中转 · Hysteria2')}`,
    );
    const sb = JSON.parse(
      readFileSync(join(res.outputsDir, 'sing-box.json'), 'utf8')
        .split('\n')
        .filter((l) => !l.startsWith('//'))
        .join('\n'),
    ) as {
      outbounds: Array<{
        type: string;
        tag: string;
        server_port: number;
        tls: { certificate?: string };
      }>;
    };
    const outs = sb.outbounds;
    expect(outs.slice(0, 4).map((o) => `${o.type}:${o.tag}:${o.server_port}`)).toEqual([
      'vless:vps-pilot-relay · Reality:24001',
      'hysteria2:vps-pilot-relay · Hysteria2:24001',
      'vless:vps-pilot-relay-中转 · Reality:26001',
      'hysteria2:vps-pilot-relay-中转 · Hysteria2:26001',
    ]);
    expect(outs[1]?.tls.certificate).toBe('PEM-aa\n');
    expect(outs[3]?.tls.certificate).toBe('PEM-bb\n');
    const mihomo = parse(readFileSync(join(res.outputsDir, 'mihomo.yaml'), 'utf8')) as {
      proxies: Array<{ name: string; fingerprint?: string }>;
    };
    expect(mihomo.proxies.map((p) => p.name)).toEqual([
      'vps-pilot-relay · Reality',
      'vps-pilot-relay · Hysteria2',
      'vps-pilot-relay-中转 · Reality',
      'vps-pilot-relay-中转 · Hysteria2',
    ]);
    expect(mihomo.proxies[1]?.fingerprint).toBe('aa'.repeat(32));
    expect(mihomo.proxies[3]?.fingerprint).toBe('bb'.repeat(32));
  });
});
