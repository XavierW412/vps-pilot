import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { playbooksDir } from '../app.js';
import { registerLocalAction } from '../engine/runner.js';
import { makeHarness } from '../engine/test-helpers.js';
import { PlanSchema } from '../plan/types.js';
import { exportNodes, realityNode, udpProbeNote } from './single-3xui.js';

// single-3xui：参数化之后单机行为不变（端口来自 with.inboundPort，导出格式不变）。

const probes: Array<{ server: string; port: number }> = [];
registerLocalAction('client-probe', async (ctx, _step, withParams) => {
  const node = realityNode(ctx, withParams);
  probes.push({ server: node.server, port: node.port });
  return { status: 'ok', facts: {}, warnings: [], log: [] };
});

describe('single-3xui（假 SSH）', () => {
  it('入站端口通过 with.inboundPort 传给脚本和钩子；探测与导出沿用单机格式', async () => {
    const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
    h.net.rules['solo/common/probe/system'] = { out: ['::fact::os_family=apt', '::result::ok'] };
    probes.length = 0;
    const plan = PlanSchema.parse({
      schemaVersion: 2,
      name: 'solo-plan',
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'solo' },
      systemState: { solo: 'fresh' },
      security: { sshKeyLogin: false, disablePassword: false, sshPort: 22 },
      inputs: { inboundPort: '24680' },
      options: { agent: false },
    });
    const res = await h.orch.run(plan);
    expect(res.ok, res.message).toBe(true);

    const add = h.net.scripts.find((s) => s.stepId === 'single-3xui/add-inbound')?.stdin ?? '';
    expect(add).toMatch(/export WITH_INBOUND_PORT=24680\n/);
    const b64 = /export SECRET_INBOUND_JSON_B64=(\S+)/.exec(add)?.[1] ?? '';
    const inbound = JSON.parse(Buffer.from(b64.replace(/'/g, ''), 'base64').toString('utf8'));
    expect(inbound).toMatchObject({ port: 24680, tag: 'vps-pilot-24680' });
    const hard = h.net.scripts.find((s) => s.stepId === 'single-3xui/xray-hardening')?.stdin ?? '';
    expect(hard).toMatch(/export WITH_INBOUND_PORT=24680\n/);
    expect(probes).toEqual([{ server: '10.0.0.9', port: 24680 }]);
    const link = readFileSync(join(res.outputsDir, 'share-links.txt'), 'utf8').trim();
    expect(link).toContain('@10.0.0.9:24680?');
    expect(link).toContain('#vps-pilot-reality');
  });

  it('realityNode：with.port / with.server 优先；没有端口信息时端口为 NaN（调用方报错）', async () => {
    const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
    const ctx = {
      role: 'main',
      host: { address: '10.0.0.9' },
      state: { inputs: { remark: 'r', realityTarget: 'www.example.com', fingerprint: 'chrome' } },
      secrets: { clientUuid: 'u', realityPublicKey: 'pk', realityShortId: 'sid' },
      roleHosts: {},
    } as never;
    expect(h).toBeTruthy();
    expect(Number.isNaN(realityNode(ctx).port)).toBe(true);
    expect(realityNode(ctx, { inboundPort: '1234' }).port).toBe(1234);
    expect(
      realityNode(ctx, { inboundPort: '1234', port: '5678', server: 'relay.example' }),
    ).toMatchObject({
      port: 5678,
      server: 'relay.example',
    });
    expect(exportNodes(ctx, { inboundPort: '1234' })).toHaveLength(1);
    expect(() => exportNodes(ctx, { inboundPort: '1234', ownEnabled: 'true' })).toThrow(/ownRole/);
  });
});

// Hysteria2：钩子生成入站 JSON、导出节点集合
const PIN = ('ab'.repeat(32).toUpperCase().match(/../g) as string[]).join(':');
const PEM = '-----BEGIN CERTIFICATE-----\nMIIBsolo\n-----END CERTIFICATE-----\n';
const hy2Facts = [
  `::fact::hy2_pin_sha256=${PIN}`,
  `::fact::hy2_cert_b64=${Buffer.from(PEM).toString('base64')}`,
  '::fact::hy2_sni=www.microsoft.com',
  '::result::ok',
];

function soloPlan() {
  return PlanSchema.parse({
    schemaVersion: 2,
    name: 'solo-plan',
    topology: 'single',
    scheme: 'single-3xui',
    hosts: { main: 'solo' },
    systemState: { solo: 'fresh' },
    security: { sshKeyLogin: false, disablePassword: false, sshPort: 22 },
    inputs: { inboundPort: '24680' },
    options: { agent: false },
  });
}

describe('single-3xui：Hysteria2', () => {
  it('add-hysteria2：with.inboundPort、hy2 入站 JSON（含 hy2 密码、不含 Reality 私钥）；add-inbound 不带 hy2 JSON', async () => {
    const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
    h.net.rules['solo/common/probe/system'] = { out: ['::fact::os_family=apt', '::result::ok'] };
    h.net.rules['solo/single-3xui/add-hysteria2'] = { out: hy2Facts };
    const res = await h.orch.run(soloPlan());
    expect(res.ok, res.message).toBe(true);

    const script = (id: string) => h.net.scripts.find((x) => x.stepId === id)?.stdin ?? '';
    const hy2 = script('single-3xui/add-hysteria2');
    expect(hy2).toMatch(/export WITH_INBOUND_PORT=24680\n/);
    const b64 = /export SECRET_HY2_INBOUND_JSON_B64=(\S+)/.exec(hy2)?.[1] ?? '';
    const inbound = JSON.parse(Buffer.from(b64.replace(/'/g, ''), 'base64').toString('utf8'));
    expect(inbound).toMatchObject({
      protocol: 'hysteria',
      port: 24680,
      tag: 'vps-pilot-hy2-24680',
    });
    const password = (await h.vault.get('deploy/solo/single-3xui/hy2Password')) as string;
    expect(password).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(JSON.parse(inbound.settings).clients[0].auth).toBe(password);
    expect(JSON.parse(inbound.streamSettings).hysteriaSettings.masquerade.url).toBe(
      'https://www.microsoft.com',
    );
    // hy2 步骤里不带 Reality 入站 JSON；Reality 的 add-inbound 里不带 hy2 JSON
    expect(hy2).not.toContain('SECRET_INBOUND_JSON_B64');
    expect(script('single-3xui/add-inbound')).not.toContain('SECRET_HY2_INBOUND_JSON_B64');
    // 顺序：add-inbound -> add-hysteria2 -> xray-hardening
    const ev = h.net.events;
    expect(ev.indexOf('end solo/single-3xui/add-inbound')).toBeLessThan(
      ev.indexOf('start solo/single-3xui/add-hysteria2'),
    );
    expect(ev.indexOf('end solo/single-3xui/add-hysteria2')).toBeLessThan(
      ev.indexOf('start solo/single-3xui/xray-hardening'),
    );
  });

  it('导出：Reality + Hysteria2 都在 share-links / mihomo / sing-box 里', async () => {
    const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
    h.net.rules['solo/common/probe/system'] = { out: ['::fact::os_family=apt', '::result::ok'] };
    h.net.rules['solo/single-3xui/add-hysteria2'] = { out: hy2Facts };
    const res = await h.orch.run(soloPlan());
    expect(res.ok, res.message).toBe(true);
    const password = (await h.vault.get('deploy/solo/single-3xui/hy2Password')) as string;

    const links = readFileSync(join(res.outputsDir, 'share-links.txt'), 'utf8').trim().split('\n');
    expect(links).toHaveLength(2);
    expect(links[0]?.startsWith('vless://')).toBe(true);
    expect(links[1]).toBe(
      `hysteria2://${password}@10.0.0.9:24680/?sni=www.microsoft.com&insecure=0&pinSHA256=${PIN}#${encodeURIComponent('vps-pilot-reality · Hysteria2')}`,
    );

    const mihomo = parse(readFileSync(join(res.outputsDir, 'mihomo.yaml'), 'utf8')) as {
      proxies: Array<Record<string, unknown>>;
    };
    expect(mihomo.proxies.map((p) => `${p.name}:${p.type}:${p.server}:${p.port}`)).toEqual([
      'vps-pilot-reality · Reality:vless:10.0.0.9:24680',
      'vps-pilot-reality · Hysteria2:hysteria2:10.0.0.9:24680',
    ]);
    expect(mihomo.proxies[1]).toMatchObject({
      fingerprint: 'ab'.repeat(32),
      'skip-cert-verify': false,
      password,
    });
    const sbRaw = readFileSync(join(res.outputsDir, 'sing-box.json'), 'utf8')
      .split('\n')
      .filter((l) => !l.startsWith('//'))
      .join('\n');
    const sb = JSON.parse(sbRaw) as {
      outbounds: Array<{ type: string; tls?: { certificate?: string } }>;
    };
    expect(sb.outbounds.map((o) => o.type)).toEqual([
      'vless',
      'hysteria2',
      'selector',
      'selector',
      'selector',
      'selector',
      'selector',
      'direct',
    ]);
    expect(sb.outbounds[1]?.tls?.certificate).toBe(PEM);
  });

  it('导出文件齐全（0600），entries.json 按出口分组，不再写碎片文件', async () => {
    const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
    h.net.rules['solo/common/probe/system'] = { out: ['::fact::os_family=apt', '::result::ok'] };
    h.net.rules['solo/single-3xui/add-hysteria2'] = { out: hy2Facts };
    const res = await h.orch.run(soloPlan());
    expect(res.ok, res.message).toBe(true);
    const files = [
      'share-links.txt',
      'entries.json',
      'mihomo.yaml',
      'sing-box.json',
      'shadowrocket.conf',
      'README.md',
    ];
    for (const f of files) {
      expect(existsSync(join(res.outputsDir, f)), f).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(join(res.outputsDir, f)).mode & 0o777, f).toBe(0o600);
      }
    }
    for (const legacy of ['share-link.txt', 'sing-box-outbounds.json', 'sing-box-outbound.json']) {
      expect(existsSync(join(res.outputsDir, legacy)), legacy).toBe(false);
    }
    const entries = JSON.parse(readFileSync(join(res.outputsDir, 'entries.json'), 'utf8'));
    expect(entries.exits).toHaveLength(1);
    expect(entries.exits[0]).toMatchObject({ id: 'main', name: 'vps-pilot-reality' });
    expect(
      entries.exits[0].entries.map((e: { kind: string; backup: boolean }) => [e.kind, e.backup]),
    ).toEqual([
      ['reality', false],
      ['hysteria2', false],
    ]);
    const mihomo = readFileSync(join(res.outputsDir, 'mihomo.yaml'), 'utf8');
    expect(mihomo).toContain('RULE-SET,cn_domain,DIRECT');
    expect(mihomo).toContain('@d937cf3145c4e086d941df59fe718ae4b583e2a8/geo/geosite/cn.mrs');
    expect(mihomo).not.toContain('url-test');
  });

  it('缺 Hysteria2 事实：只导出 Reality，并给出警告（不失败）', async () => {
    const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
    h.net.rules['solo/common/probe/system'] = { out: ['::fact::os_family=apt', '::result::ok'] };
    const res = await h.orch.run(soloPlan());
    expect(res.ok, res.message).toBe(true);
    expect(
      readFileSync(join(res.outputsDir, 'share-links.txt'), 'utf8').trim().split('\n'),
    ).toHaveLength(1);
    const mihomo = parse(readFileSync(join(res.outputsDir, 'mihomo.yaml'), 'utf8')) as {
      proxies: unknown[];
    };
    expect(mihomo.proxies).toHaveLength(1);
  });

  it('client-probe 日志注明 Hysteria2（UDP）未从本机探测', async () => {
    const ctx = (protocols: string[]) =>
      ({ scheme: { def: { capabilities: { protocols } } } }) as never;
    expect(udpProbeNote(ctx(['reality', 'hysteria2']))).toEqual([
      'Hysteria2（UDP）未从本机探测，服务端已确认在监听',
    ]);
    expect(udpProbeNote(ctx(['reality']))).toEqual([]);
  });
});
