import { describe, expect, it } from 'vitest';
import { withAllCapabilities } from '../engine/test-helpers.js';
import { type Conflict, detectConflicts } from '../plan/conflicts.js';
import { type Plan, PlanSchema } from '../plan/types.js';
import { loadScheme } from '../playbook/loader.js';
import type { LoadedScheme } from '../playbook/types.js';
import type { HostRecord } from '../store/hosts.js';
import { deployedByUs } from './deployed.js';
import { buildOverview } from './overview.js';

const single = loadScheme('single-3xui');
const host: HostRecord = {
  id: 'h1',
  address: '1.2.3.4',
  sshPort: 22,
  username: 'root',
  auth: 'password',
  createdAt: '2026-01-01T00:00:00Z',
};
const hosts = { h1: host };
// 真实方案目前只声明 reality；用声明全部能力的拷贝测试 hysteria2 / cdn 入口
const allSingle = withAllCapabilities(single);

const plan = (over: Record<string, unknown> = {}): Plan =>
  PlanSchema.parse({
    schemaVersion: 2,
    topology: 'single',
    name: 'p',
    scheme: 'single-3xui',
    hosts: { main: 'h1' },
    systemState: { h1: 'fresh' },
    inputs: { inboundPort: '23456', cdnPort: '2053' },
    ...over,
  });

describe('buildOverview', () => {
  it('when 静态求值：disablePassword=false 时没有 sshd-harden；改端口才有 ssh-port', () => {
    const keys = (p: Plan) =>
      buildOverview(p, single, hosts).hosts[0]?.steps.map((s) => s.key) ?? [];
    expect(keys(plan())).toContain('common/sshd-harden/disable-password');
    expect(
      keys(plan({ security: { disablePassword: false } })).some((k) => k.includes('sshd-harden')),
    ).toBe(false);
    expect(keys(plan()).some((k) => k.includes('ssh-port'))).toBe(false);
    expect(keys(plan({ security: { sshPort: 2222 } })).some((k) => k.includes('ssh-port'))).toBe(
      true,
    );
    expect(
      keys(plan({ security: { fail2ban: false } })).some((k) => k.includes('common/security')),
    ).toBe(false);
    expect(
      keys(plan({ security: { sshKeyLogin: false, disablePassword: false } })).some((k) =>
        k.includes('ssh-key'),
      ),
    ).toBe(false);
  });

  it('dangerous 步骤标注为有自动回滚保护', () => {
    const o = buildOverview(plan({ security: { sshPort: 2222 } }), single, hosts);
    const steps = o.hosts[0]?.steps ?? [];
    const dangerous = steps.filter((s) => s.risk === 'dangerous');
    expect(dangerous.length).toBeGreaterThan(0);
    expect(dangerous.every((s) => s.protected)).toBe(true);
    expect(steps.filter((s) => s.risk !== 'dangerous').every((s) => !s.protected)).toBe(true);
  });

  it('估时：缺省 30 秒；单机各步骤相加', () => {
    const o = buildOverview(plan(), single, hosts);
    const expected = (o.hosts[0]?.steps ?? []).reduce((sum, s) => {
      const step = single.steps.find((x) => x.key === s.key) as { estimateSec?: number };
      return sum + (step.estimateSec ?? 30);
    }, 0);
    expect(o.hosts[0]?.estimateSec).toBe(expected);
    expect(o.estimateSec).toBe(expected);
    expect(o.hosts[0]).toMatchObject({
      role: 'main',
      hostId: 'h1',
      address: '1.2.3.4',
      systemState: 'fresh',
    });
  });

  it('估时：stage 之间相加，同一 stage 内各角色取最大', () => {
    const mk = (id: string, sec: number | undefined, whenRaw?: string) => ({
      key: id,
      title: id,
      kind: 'remote' as const,
      risk: 'normal' as const,
      timeoutSec: 1,
      osAdapter: false,
      withRaw: {},
      whenRaw,
      estimateSec: sec,
      origin: { id: 'x', version: '1' },
    });
    const fake = {
      def: {
        id: 'fake',
        hosts: ['a', 'b'],
        inputs: {},
        capabilities: { features: [], protocols: ['reality'] },
      },
      lock: {},
      stages: [
        { id: 's1', on: ['a', 'b'], steps: [mk('a1', 10), mk('a2', 20)] },
        { id: 's2', on: ['a'], steps: [mk('only-a', undefined)] },
        { id: 's3', on: 'local', steps: [mk('loc', 5)] },
        { id: 's4', on: ['b'], whenRaw: '${security.firewall}', steps: [mk('fw', 1000)] },
        { id: 's5', on: ['a'], steps: [mk('maybe', 7, '${facts.x}')] },
      ],
    } as unknown as LoadedScheme;
    const p = PlanSchema.parse({
      schemaVersion: 2,
      topology: 'relay',
      name: 'p',
      scheme: 'fake',
      hosts: { a: 'h1', b: 'h2' },
      systemState: { h1: 'fresh', h2: 'fresh' },
    });
    const o = buildOverview(p, fake, { h1: host, h2: { ...host, id: 'h2' } });
    // s1: a=30、b=30 → 30；s2: 30；s3: 5；s4 被 firewall=false 排除；s5 可能执行 7
    expect(o.estimateSec).toBe(30 + 30 + 5 + 7);
    const a = o.hosts.find((h) => h.role === 'a');
    expect(a?.estimateSec).toBe(30 + 30 + 5 + 7);
    expect(a?.steps.find((s) => s.key === 'maybe')?.maybe).toBe(true);
    expect(a?.steps.find((s) => s.key === 'a1')?.maybe).toBe(false);
    expect(o.hosts.find((h) => h.role === 'b')?.steps.map((s) => s.key)).toEqual(['a1', 'a2']);
  });

  it('userActions', () => {
    const o = buildOverview(
      plan({ security: { sshPort: 2222 }, systemState: { h1: 'existing' } }),
      single,
      hosts,
    );
    expect(o.userActions.join('\n')).toContain('TCP 2222');
    expect(o.userActions.join('\n')).toContain('ssh -p 2222');
    expect(o.userActions.join('\n')).toContain('host export-key h1');
    expect(o.userActions.join('\n')).toContain('已做加强备份');
    const none = buildOverview(plan({ security: { disablePassword: false } }), single, hosts);
    expect(none.userActions).toEqual([]);
  });

  it('blocking：error 级冲突或预检失败；warn 不阻塞', () => {
    const c = (severity: 'error' | 'warn'): Conflict => ({
      role: 'main',
      hostId: 'h1',
      severity,
      code: 'X',
      message: 'm',
    });
    expect(buildOverview(plan(), single, hosts).blocking).toBe(false);
    expect(buildOverview(plan(), single, hosts, [c('warn')]).blocking).toBe(false);
    expect(buildOverview(plan(), single, hosts, [c('warn'), c('error')]).blocking).toBe(true);
    const o = buildOverview(
      plan(),
      single,
      hosts,
      [],
      [{ role: 'main', step: 'connect', message: '超时' }],
    );
    expect(o.blocking).toBe(true);
    expect(o.preflightFailures).toHaveLength(1);
  });
});

describe('deployedByUs', () => {
  const state = (steps: Record<string, string>, over: Record<string, unknown> = {}) =>
    ({
      schemeId: 'single-3xui',
      steps: Object.fromEntries(Object.entries(steps).map(([k, status]) => [k, { status }])),
      ...over,
    }) as never;
  const mk = (s: unknown) => ({ load: () => s as never });
  const key = 'main:single-3xui/install-3xui';

  it('install-3xui 曾为 ok / satisfied 即算（不要求 completedAt）', () => {
    expect(deployedByUs(plan(), single, mk(state({ [key]: 'ok' })))).toEqual({ main: true });
    expect(deployedByUs(plan(), single, mk(state({ [key]: 'satisfied' })))).toEqual({
      main: true,
    });
  });

  it('没有 install-3xui 成功记录、别的方案、没有状态都不算', () => {
    expect(deployedByUs(plan(), single, mk(state({ [key]: 'failed' })))).toEqual({ main: false });
    expect(deployedByUs(plan(), single, mk(state({ 'main:common/baseline': 'ok' })))).toEqual({
      main: false,
    });
    expect(deployedByUs(plan(), single, mk(state({ 'other:x/install-3xui': 'ok' })))).toEqual({
      main: false,
    });
    expect(deployedByUs(plan(), single, mk(state({ [key]: 'ok' }, { schemeId: 'other' })))).toEqual(
      { main: false },
    );
    expect(deployedByUs(plan(), single, mk(null))).toEqual({ main: false });
  });

  it('部分完成后续跑 / --only 之后再跑：自己的 3x-ui 与端口不报冲突', () => {
    const facts = {
      main: {
        inv_3xui: '1',
        inv_3xui_ours: '1',
        inv_tcp_ports: '22,443',
        inv_tcp_owners: '22:sshd,443:xray-linux-amd6',
      },
    };
    const p = plan({ systemState: { h1: 'existing' } });
    const partial = state({ [key]: 'ok' }, { completedAt: undefined });
    const ours = deployedByUs(p, single, mk(partial));
    expect(detectConflicts(p, single, facts, { deployedByUs: ours })).toEqual([]);
    const none = deployedByUs(p, single, mk(null));
    // 没有本地记录时，远端安装标记（inv_3xui_ours）仍能识别出是自己的
    expect(detectConflicts(p, single, facts, { deployedByUs: none })).toEqual([]);
    // 两者都没有：报冲突
    const foreign = { main: { ...facts.main, inv_3xui_ours: '0' } };
    expect(detectConflicts(p, single, foreign, { deployedByUs: none }).length).toBeGreaterThan(0);
  });
});

describe('buildOverview：入口与需要放行的端口', () => {
  it('single：Reality + Hysteria2 连接主机地址与节点端口；放行 SSH + 节点端口', () => {
    const o = buildOverview(plan({ security: { sshPort: 12345 } }), allSingle, hosts);
    expect(o.entries.map((e) => [e.label, e.connectAddress, e.port, e.transport])).toEqual([
      ['Reality（直连）', '1.2.3.4', '23456', 'tcp'],
      ['Hysteria2（直连）', '1.2.3.4', '23456', 'udp'],
    ]);
    expect(o.openPorts).toEqual([
      {
        role: 'main',
        hostId: 'h1',
        address: '1.2.3.4',
        tcp: [12345, 23456],
        udp: [23456],
        cloudflareOnly: [],
      },
    ]);
  });

  it('single + cdn：CDN 入口连接端口与回源端口同为 cdnPort，只对 Cloudflare 开放', () => {
    const o = buildOverview(
      plan({ features: { cdn: true }, cdn: { domain: 'example.com' } }),
      allSingle,
      hosts,
    );
    const cdn = o.entries.find((e) => e.protocol === 'cdn-xhttp');
    expect(cdn).toMatchObject({
      connectRole: 'cdn',
      connectAddress: 'example.com',
      port: '2053',
    });
    expect(cdn).not.toHaveProperty('originPort');
    expect(o.openPorts[0]?.cloudflareOnly).toEqual([2053]);
    expect(o.userActions.join('\n')).toContain('Cloudflare');
  });

  it('改端口提示用该主机的端口', () => {
    const p = plan({ security: { sshPort: 12345, sshPorts: { h1: 12345 } } });
    const o = buildOverview(p, single, hosts);
    expect(o.userActions[0]).toContain('TCP 12345');
    expect(o.userActions[1]).toContain('ssh -p 12345');
  });

  it('改端口的 when 条件按当前主机的端口求值（sshPorts 为 22 时不改）', () => {
    const keys = (p: Plan) =>
      buildOverview(p, single, hosts).hosts[0]?.steps.map((s) => s.key) ?? [];
    expect(
      keys(plan({ security: { sshPort: 2222, sshPorts: { h1: 22 } } })).some((k) =>
        k.includes('ssh-port'),
      ),
    ).toBe(false);
    expect(
      keys(plan({ security: { sshPort: 22, sshPorts: { h1: 2222 } } })).some((k) =>
        k.includes('ssh-port'),
      ),
    ).toBe(true);
  });
});

describe('buildOverview：只显示方案声明支持的入口', () => {
  it('single-3xui 有 Reality、Hysteria2（UDP 同端口）和 CDN 入口', () => {
    const o = buildOverview(
      plan({
        features: { cdn: true },
        cdn: { domain: 'example.com' },
        security: { sshPort: 12345 },
      }),
      single,
      hosts,
    );
    expect(o.entries.map((e) => e.protocol)).toEqual(['reality', 'hysteria2', 'cdn-xhttp']);
    expect(o.openPorts[0]?.udp).toEqual([23456]);
    // 2053 是 CDN 回源端口（只需对 Cloudflare 开放）
    expect(o.openPorts[0]?.tcp).toEqual([2053, 12345, 23456]);
  });
});

describe('buildOverview：多出口 relay-landing', () => {
  const relayScheme = loadScheme('relay-landing');
  const relayHosts: Record<string, HostRecord> = {
    'h-relay': { ...host, id: 'h-relay', address: '198.51.100.1' },
    'h-rack': { ...host, id: 'h-rack', address: '203.0.113.10' },
    'h-lisa': { ...host, id: 'h-lisa', address: '203.0.113.20' },
  };

  it('显式 exits 只有 1 个出口（开 direct + cdn）：openPorts 与直连入口 connectHostId / connectAddress 正确', () => {
    const p = PlanSchema.parse({
      schemaVersion: 2,
      name: 'one-exit',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'h-relay' },
      exits: [{ id: 'rack', host: 'h-rack', relayPort: '24001', direct: 'true', cdn: 'true' }],
      systemState: { 'h-relay': 'fresh', 'h-rack': 'fresh' },
      security: { sshPort: 10001, sshPorts: { 'h-relay': 10001, 'h-rack': 10002 } },
      features: { cdn: true, relayOwnNode: false },
      cdn: { domain: 'example.com' },
      inputs: { landingPort: '25001', cdnPort: '2087' },
    });
    const o = buildOverview(p, relayScheme, relayHosts);
    const landingPorts = o.openPorts.find((x) => x.role === 'landing:rack');
    expect(landingPorts).toEqual({
      role: 'landing:rack',
      hostId: 'h-rack',
      address: '203.0.113.10',
      tcp: [2087, 10002, 25001],
      udp: [25001],
      cloudflareOnly: [2087],
    });
    const directEntries = o.entries.filter((e) => e.id.includes('-direct'));
    expect(directEntries).toHaveLength(2);
    for (const d of directEntries) {
      expect(d.connectRole).toBe('landing:rack');
      expect(d.connectHostId).toBe('h-rack');
      expect(d.connectAddress).toBe('203.0.113.10');
      expect(d.port).toBe('25001');
    }
  });

  it('展开 stage.forEach：按出口统计 relay-forward 与各探测步骤，关闭 direct/cdn 时不误报 maybe', () => {
    const p = PlanSchema.parse({
      schemaVersion: 2,
      name: 'two-exits',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'h-relay' },
      exits: [
        { id: 'rack', host: 'h-rack', relayPort: '24001', direct: 'true', cdn: 'true' },
        { id: 'lisa', host: 'h-lisa', relayPort: '24002', direct: 'false', cdn: 'false' },
      ],
      systemState: { 'h-relay': 'fresh', 'h-rack': 'fresh', 'h-lisa': 'fresh' },
      security: { sshKeyLogin: false, disablePassword: false, sshPort: 22 },
      features: { cdn: true, relayOwnNode: false },
      cdn: { domain: 'example.com' },
      inputs: { landingPort: '25001', cdnPort: '2087' },
    });
    const o = buildOverview(p, relayScheme, relayHosts);
    const relaySteps = o.hosts.find((h) => h.role === 'relay')?.steps ?? [];
    // 多出口 forEach 展开后每个步骤 key 带 exitRole 前缀，全局无重复键（避免前端 key={s.key} 冲突）
    const relayStepKeys = relaySteps.map((s) => s.key);
    expect(new Set(relayStepKeys).size).toBe(relayStepKeys.length);

    const byKey = (k: string) => relaySteps.find((s) => s.key === k);
    expect(byKey('landing:rack:relay-landing/relay-forward')?.title).toBe(
      '配置 nftables 转发到落地机（TCP + UDP） · rack',
    );
    expect(byKey('landing:lisa:relay-landing/relay-forward')?.title).toBe(
      '配置 nftables 转发到落地机（TCP + UDP） · lisa',
    );
    expect(byKey('landing:rack:relay-landing/client-probe')?.title).toBe(
      '从本机经中转机验证连通性（rack）',
    );
    expect(byKey('landing:lisa:relay-landing/client-probe')?.title).toBe(
      '从本机经中转机验证连通性（lisa）',
    );
    expect(byKey('landing:rack:relay-landing/client-probe-direct')?.title).toBe(
      '从本机直连验证落地机的节点端口（失败只警告） · rack',
    );
    expect(byKey('landing:rack:relay-landing/cdn-probe')?.title).toBe(
      '从本机经 Cloudflare 验证落地机的 CDN 入口（rack）',
    );

    const count = (suffix: string) => relaySteps.filter((s) => s.key.endsWith(suffix));
    expect(count('/relay-forward')).toHaveLength(2);
    expect(count('/client-probe')).toHaveLength(2);
    expect(count('/client-probe-direct')).toHaveLength(1);
    expect(count('/client-probe-direct')[0]?.maybe).toBe(false);
    expect(count('/cdn-probe')).toHaveLength(1);
    expect(count('/cdn-probe')[0]?.maybe).toBe(false);

    // 非 forEach 阶段（例如 finish 阶段的 export 与 prepare 阶段步骤）保持原样不加前缀
    expect(relayStepKeys).toContain('relay-landing/export');
    expect(byKey('relay-landing/export')?.title).toBe('导出客户端配置（地址为中转机）');

    // 两个出口都不开 direct / cdn：不应包含 client-probe-direct 与 cdn-probe（无 maybe 误报）
    const pOff = PlanSchema.parse({
      ...p,
      exits: [
        { id: 'rack', host: 'h-rack', relayPort: '24001', direct: 'false', cdn: 'false' },
        { id: 'lisa', host: 'h-lisa', relayPort: '24002', direct: 'false', cdn: 'false' },
      ],
      features: { cdn: false, relayOwnNode: false },
      cdn: undefined,
    });
    const oOff = buildOverview(pOff, relayScheme, relayHosts);
    const offSteps = oOff.hosts.find((h) => h.role === 'relay')?.steps ?? [];
    expect(offSteps.filter((s) => s.key.endsWith('/relay-forward'))).toHaveLength(2);
    expect(offSteps.filter((s) => s.key.endsWith('/client-probe'))).toHaveLength(2);
    expect(offSteps.filter((s) => s.key.endsWith('/client-probe-direct'))).toHaveLength(0);
    expect(offSteps.filter((s) => s.key.endsWith('/cdn-probe'))).toHaveLength(0);
  });
});
