import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { relayEnabledRoot, withAllCapabilities } from '../engine/test-helpers.js';
import { resolveInputs } from '../playbook/inputs.js';
import { loadScheme } from '../playbook/loader.js';
import { resolveTemplate } from '../playbook/template.js';
import { CapabilitiesSchema, InputDefSchema } from '../playbook/types.js';
import { migrateState } from '../store/deployments.js';
import type { HostRecord } from '../store/hosts.js';
import { entriesFor, openPorts } from './entries.js';
import { allocatePorts, missingPortInputs, resolvePlanInputs } from './ports.js';
import { PlanStore } from './store.js';
import {
  featuresTemplateValues,
  LEGACY_SECURITY,
  migratePlan,
  type Plan,
  PlanSchema,
  schemeForTopology,
  securityTemplateValues,
  sshPortFor,
} from './types.js';
import { validatePlan } from './validate.js';

const realSingle = loadScheme('single-3xui');
const realRelay = loadScheme('relay-landing', relayEnabledRoot());
// 真实方案的剧本还没实现 cdn / hysteria2：这里用声明了全部能力的拷贝覆盖这些分支
const single = withAllCapabilities(realSingle);
const relay = withAllCapabilities(realRelay);
const known = new Set(['h1', 'h2', 'h3']);
const hosts = { get: (id: string) => (known.has(id) ? ({ id } as HostRecord) : undefined) };

function singlePlan(over: Record<string, unknown> = {}): Plan {
  return PlanSchema.parse({
    schemaVersion: 2,
    name: 'p',
    topology: 'single',
    scheme: 'single-3xui',
    hosts: { main: 'h1' },
    systemState: { h1: 'fresh' },
    ...over,
  });
}

function relayPlan(over: Record<string, unknown> = {}): Plan {
  return PlanSchema.parse({
    schemaVersion: 2,
    name: 'r',
    topology: 'relay',
    scheme: 'relay-landing',
    hosts: { relay: 'h1', landing: 'h2' },
    systemState: { h1: 'fresh', h2: 'fresh' },
    ...over,
  });
}

/** 依次返回给定值的“随机数”，用完后返回 min。 */
const seq = (...values: number[]) => {
  let i = 0;
  return (min: number) => values[i++] ?? min;
};

describe('schemeForTopology / PlanSchema v2', () => {
  it('方案由拓扑决定', () => {
    expect(schemeForTopology('single')).toBe('single-3xui');
    expect(schemeForTopology('relay')).toBe('relay-landing');
  });

  it('features 省略时全关；拒绝未知 feature；域名格式', () => {
    expect(singlePlan().features).toEqual({ cdn: false, relayOwnNode: false });
    expect(() => singlePlan({ features: { nope: true } })).toThrow();
    expect(singlePlan({ cdn: { domain: 'example.com', subdomain: 'node-1' } }).cdn?.domain).toBe(
      'example.com',
    );
    expect(() => singlePlan({ cdn: { domain: 'Bad_Domain' } })).toThrow();
    expect(() => singlePlan({ cdn: { domain: 'nodot' } })).toThrow();
  });
});

describe('PlanStore：schemaVersion 1 自动迁移为 2', () => {
  const v1 = (over: Record<string, unknown>) => ({
    schemaVersion: 1,
    name: 'old',
    scheme: 'single-3xui',
    hosts: { main: 'h1' },
    systemState: { h1: 'fresh' },
    security: { sshPort: 2222 },
    inputs: { inboundPort: '443' },
    ...over,
  });

  it('single：topology=single，features 全关；保存时写 2', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-mig-'));
    const store = new PlanStore(dir);
    store.save(singlePlan({ name: 'old' })); // 先建 plans 目录
    writeFileSync(store.path('old'), stringify(v1({})));
    const plan = store.require('old');
    expect(plan.schemaVersion).toBe(2);
    expect(plan.topology).toBe('single');
    expect(plan.features).toEqual({ cdn: false, relayOwnNode: false });
    expect(plan.security.sshPort).toBe(2222);
    expect(plan.security.sshPorts).toEqual({});
    expect(plan.inputs).toEqual({ inboundPort: '443' });
    expect(store.list().map((p) => p.schemaVersion)).toEqual([2]);
    store.save(plan);
    expect(readFileSync(store.path('old'), 'utf8')).toContain('schemaVersion: 2');
  });

  it('relay-landing 方案或两个角色：topology=relay', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-mig-'));
    const store = new PlanStore(dir);
    store.save(singlePlan({ name: 'seed' }));
    writeFileSync(
      store.path('old'),
      stringify(v1({ scheme: 'relay-landing', hosts: { relay: 'h1', landing: 'h2' } })),
    );
    expect(store.require('old').topology).toBe('relay');
    writeFileSync(
      store.path('old'),
      stringify(v1({ scheme: 'custom', hosts: { a: 'h1', b: 'h2' } })),
    );
    expect(store.require('old').topology).toBe('relay');
    writeFileSync(store.path('old'), stringify(v1({ scheme: 'reset' })));
    expect(store.require('old').topology).toBe('single');
  });
});

describe('每台主机单独的 SSH 端口与模板作用域', () => {
  it('sshPorts[hostId] 优先于 sshPort；securityTemplateValues 按主机输出', () => {
    const sec = singlePlan({ security: { sshPort: 2222, sshPorts: { h2: 3333 } } }).security;
    expect(sshPortFor(sec, 'h1')).toBe(2222);
    expect(sshPortFor(sec, 'h2')).toBe(3333);
    expect(securityTemplateValues(sec, 'h2')).toMatchObject({
      sshPort: '3333',
      sshPortChanged: 'true',
    });
    const keep = singlePlan({ security: { sshPort: 22, sshPorts: { h2: 3333 } } }).security;
    expect(securityTemplateValues(keep, 'h1')).toMatchObject({
      sshPort: '22',
      sshPortChanged: 'false',
    });
  });

  it('旧状态里的 security 没有 sshPorts 时按空处理', () => {
    expect(sshPortFor({ sshPort: 2200 } as never, 'h1')).toBe(2200);
  });

  it('模板 ${features.x} 取 true / false；没有提供时报错', () => {
    const ctx = {
      inputs: {},
      facts: {},
      lock: {},
      features: featuresTemplateValues({ cdn: true, relayOwnNode: false }),
    };
    expect(resolveTemplate('${features.cdn}', ctx)).toBe('true');
    expect(resolveTemplate('${features.relayOwnNode}', ctx)).toBe('false');
    expect(() => resolveTemplate('${features.cdn}', { inputs: {}, facts: {}, lock: {} })).toThrow(
      '模板变量没有值',
    );
  });
});

describe('InputDef random / choices 与 resolveInputs', () => {
  it('random / choices 只能用于 port，且二选一', () => {
    const base = { title: 't' };
    expect(
      InputDefSchema.safeParse({ ...base, type: 'port', random: { min: 1, max: 2 } }).success,
    ).toBe(true);
    expect(
      InputDefSchema.safeParse({ ...base, type: 'string', random: { min: 1, max: 2 } }).success,
    ).toBe(false);
    expect(
      InputDefSchema.safeParse({
        ...base,
        type: 'port',
        random: { min: 1, max: 2 },
        choices: ['1'],
      }).success,
    ).toBe(false);
    expect(
      InputDefSchema.safeParse({ ...base, type: 'port', random: { min: 5, max: 2 } }).success,
    ).toBe(false);
  });

  it('随机端口缺值时报“缺少端口”，不在这里随机', () => {
    expect(() => resolveInputs(single, {})).toThrow(/缺少端口：节点端口（inboundPort）/);
    expect(() => resolveInputs(single, { inboundPort: '23456' })).toThrow(/缺少端口.*cdnPort/);
    expect(resolveInputs(single, { inboundPort: '23456', cdnPort: '2053' }).inboundPort).toBe(
      '23456',
    );
  });
});

describe('只要求当前会用到的端口（旧部署缺 cdnPort 也能续跑）', () => {
  it('resolvePlanInputs：没开 cdn 时缺 cdnPort 不报错；开了才要求', () => {
    const p = singlePlan({ inputs: { inboundPort: '443' } });
    expect(resolvePlanInputs(p, single, p.inputs)).toEqual(
      expect.objectContaining({ inboundPort: '443' }),
    );
    expect(resolvePlanInputs(p, single, p.inputs).cdnPort).toBeUndefined();
    const cdn = singlePlan({ inputs: { inboundPort: '443' }, features: { cdn: true } });
    expect(() => resolvePlanInputs(cdn, single, cdn.inputs)).toThrow(/缺少端口.*cdnPort/);
    expect(missingPortInputs(p, single)).toEqual([]);
    expect(missingPortInputs(cdn, single)).toEqual(['cdnPort']);
  });

  it('validatePlan：缺 cdnPort 且没开 cdn 通过；开了 cdn 缺 cdnPort 只报缺少端口（不多报 0 不是 CF 端口）', () => {
    const base = singlePlan({ inputs: { inboundPort: '443' } });
    expect(validatePlan(base, single, hosts)).toEqual([]);
    const cdn = singlePlan({
      inputs: { inboundPort: '443' },
      features: { cdn: true },
      cdn: { domain: 'example.com' },
    });
    const errors = validatePlan(cdn, single, hosts);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/缺少端口/);
  });

  it('allocatePorts 只给适用的端口分配', () => {
    const r = allocatePorts(singlePlan({ inputs: { inboundPort: '443' } }), single);
    expect(r.allocated).toEqual({});
    const rel = allocatePorts(relayPlan(), relay, { random: seq(20000, 20000) });
    expect(Object.keys(rel.allocated).sort()).toEqual(['landingPort', 'relayPort']);
  });

  it('allocatePorts：沿用上次部署的端口（只填缺的，用户值优先），没有才随机', () => {
    const p = singlePlan({ security: { sshPort: 12345 } });
    const kept = allocatePorts(p, single, { previous: { inboundPort: '443' }, random: seq(25000) });
    expect(kept.plan.inputs.inboundPort).toBe('443');
    const user = allocatePorts(singlePlan({ inputs: { inboundPort: '8443' } }), single, {
      previous: { inboundPort: '443' },
    });
    expect(user.plan.inputs.inboundPort).toBe('8443');
    expect(user.allocated).toEqual({});
    // 上次的端口是不适用（没开 cdn）的 cdnPort：忽略
    const ignored = allocatePorts(p, single, {
      previous: { inboundPort: '443', cdnPort: '2053' },
    });
    expect(ignored.plan.inputs.cdnPort).toBeUndefined();
    // 上次的端口与本机 SSH 端口冲突：不沿用，重新随机
    const clash = allocatePorts(singlePlan({ security: { sshPort: 443 } }), single, {
      previous: { inboundPort: '443' },
      random: seq(25000),
    });
    expect(clash.plan.inputs.inboundPort).toBe('25000');
  });
});

describe('能力声明 capabilities', () => {
  it('loader 解析：真实方案声明 reality + hysteria2；relay-landing 开了 relayOwnNode；省略时默认空', () => {
    expect(realSingle.def.capabilities).toEqual({
      features: ['cdn', 'hy2PortHopping', 'ipv6'],
      protocols: ['reality', 'hysteria2', 'cdn-xhttp'],
    });
    expect(realRelay.def.capabilities).toEqual({
      features: ['cdn', 'relayOwnNode', 'hy2PortHopping', 'ipv6'],
      protocols: ['reality', 'hysteria2', 'cdn-xhttp'],
    });
    expect(CapabilitiesSchema.parse({})).toEqual({ features: [], protocols: [] });
    expect(CapabilitiesSchema.safeParse({ protocols: ['nope'] }).success).toBe(false);
  });

  it('entriesFor 只生成方案声明的协议', () => {
    const p = singlePlan({ features: { cdn: true } });
    expect(entriesFor(p, ['reality']).map((e) => e.protocol)).toEqual(['reality']);
    expect(entriesFor(p, ['reality', 'hysteria2']).map((e) => e.protocol)).toEqual([
      'reality',
      'hysteria2',
    ]);
    expect(entriesFor(p).map((e) => e.protocol)).toHaveLength(3);
    const open = openPorts(p, { inboundPort: '23456', cdnPort: '2053' }, ['reality']);
    expect(open.main?.udp).toEqual([]);
    expect(open.main?.tcp).toEqual([22, 23456]);
  });

  it('validatePlan：方案没声明的可选配置被拒绝', () => {
    const p = singlePlan({
      inputs: { inboundPort: '443', cdnPort: '2053' },
      features: { cdn: true },
      cdn: { domain: 'example.com' },
    });
    // 真实方案已声明 cdn；没声明 cdn 的方案（省略 capabilities）仍然拒绝
    expect(validatePlan(p, realSingle, hosts)).toEqual([]);
    const noCdn = {
      ...realSingle,
      def: { ...realSingle.def, capabilities: { features: [], protocols: [] } },
    };
    expect(validatePlan(p, noCdn, hosts).join()).toMatch(/暂不支持可选配置 cdn/);
    expect(validatePlan(p, single, hosts)).toEqual([]);
  });
});

describe('v1 计划迁移：single-3xui 省略 inboundPort 补回旧默认 443', () => {
  it('migratePlan', () => {
    const v1 = {
      schemaVersion: 1,
      name: 'x',
      scheme: 'single-3xui',
      hosts: { main: 'h1' },
      systemState: { h1: 'fresh' },
    };
    expect((migratePlan(v1) as { inputs: object }).inputs).toEqual({ inboundPort: '443' });
    const keep = migratePlan({ ...v1, inputs: { inboundPort: '8443', remark: 'a' } }) as {
      inputs: object;
    };
    expect(keep.inputs).toEqual({ inboundPort: '8443', remark: 'a' });
    const other = migratePlan({ ...v1, scheme: 'reset' }) as { inputs?: object };
    expect(other.inputs).toBeUndefined();
  });
});

describe('旧部署状态', () => {
  it('v2 状态的 security 没有 sshPorts：规范化后补 {}', () => {
    const st = migrateState({
      version: 2,
      planName: 'a',
      schemeId: 'single-3xui',
      schemeVersion: '1',
      hosts: { main: 'h1' },
      inputs: { inboundPort: '443' },
      security: {
        sshKeyLogin: true,
        disablePassword: true,
        sshPort: 2222,
        fail2ban: true,
        firewall: false,
      },
      facts: {},
      steps: {},
      secretNames: [],
      startedAt: '',
      updatedAt: '',
    } as never);
    expect(st.security.sshPorts).toEqual({});
    expect(st.security.sshPort).toBe(2222);
    expect(migrateState({ ...st, security: undefined } as never).security).toEqual(LEGACY_SECURITY);
  });
});

describe('entriesFor', () => {
  const ids = (p: Plan) => entriesFor(p).map((e) => e.id);

  it('single：Reality + Hysteria2 同端口号', () => {
    const es = entriesFor(singlePlan());
    expect(es.map((e) => [e.protocol, e.transport, e.portInput])).toEqual([
      ['reality', 'tcp', 'inboundPort'],
      ['hysteria2', 'udp', 'inboundPort'],
    ]);
    expect(es.every((e) => e.exitRole === 'main' && e.connectRole === 'main')).toBe(true);
  });

  it('single + cdn：多一个 CDN 入口（出口 main，连接 cdn）', () => {
    const es = entriesFor(singlePlan({ features: { cdn: true } }));
    expect(es).toHaveLength(3);
    expect(es[2]).toMatchObject({
      protocol: 'cdn-xhttp',
      exitRole: 'main',
      connectRole: 'cdn',
      portInput: 'cdnPort',
    });
  });

  it('relay：经中转的 Reality + Hysteria2（连中转、出口落地）', () => {
    const es = entriesFor(relayPlan());
    expect(ids(relayPlan())).toEqual(['landing-reality-via-relay', 'landing-hysteria2-via-relay']);
    expect(es.every((e) => e.exitRole === 'landing' && e.connectRole === 'relay')).toBe(true);
    expect(
      es.every((e) => e.portInput === 'relayPort' && e.serverPortInput === 'landingPort'),
    ).toBe(true);
  });

  it('relay + 中转自有节点 + cdn：共 5 个入口', () => {
    const p = relayPlan({ features: { cdn: true, relayOwnNode: true } });
    expect(ids(p)).toEqual([
      'landing-reality-via-relay',
      'landing-hysteria2-via-relay',
      'landing-cdn-xhttp',
      'relay-reality-own',
      'relay-hysteria2-own',
    ]);
    const cdn = entriesFor(p).find((e) => e.id === 'landing-cdn-xhttp');
    expect(cdn).toMatchObject({ exitRole: 'landing', connectRole: 'cdn' });
    const own = entriesFor(p).filter((e) => e.id.startsWith('relay-'));
    expect(own.every((e) => e.exitRole === 'relay' && e.portInput === 'relayOwnPort')).toBe(true);
  });
});

describe('openPorts', () => {
  it('single：SSH + 节点端口 TCP/UDP 分开；cdn 回源端口标注只对 Cloudflare 开放', () => {
    const inputs = { inboundPort: '23456', cdnPort: '2053' };
    const plain = openPorts(singlePlan({ security: { sshPort: 12345 } }), inputs);
    expect(plain.main).toEqual({ tcp: [12345, 23456], udp: [23456], cloudflareOnly: [] });
    const cdn = openPorts(
      singlePlan({ security: { sshPort: 12345 }, features: { cdn: true } }),
      inputs,
    );
    expect(cdn.main).toEqual({ tcp: [2053, 12345, 23456], udp: [23456], cloudflareOnly: [2053] });
  });

  it('relay：中转机放行对外端口，落地机放行落地端口；SSH 端口按主机', () => {
    const inputs = {
      relayPort: '21000',
      landingPort: '22000',
      relayOwnPort: '23000',
      cdnPort: '8443',
    };
    const p = relayPlan({
      security: { sshPort: 10001, sshPorts: { h1: 10001, h2: 10002 } },
      features: { cdn: true, relayOwnNode: true },
    });
    const o = openPorts(p, inputs);
    expect(o.relay).toEqual({
      tcp: [10001, 21000, 23000],
      udp: [21000, 23000],
      cloudflareOnly: [],
    });
    expect(o.landing).toEqual({
      tcp: [8443, 10002, 22000],
      udp: [22000],
      cloudflareOnly: [8443],
    });
  });

  it('缺值的端口被忽略', () => {
    expect(openPorts(singlePlan(), {}).main?.tcp).toEqual([22]);
  });

  it('多出口格式且只有 1 个出口（开 direct + cdn）：openPorts 包含落地机节点端口与 CDN 回源端口', () => {
    const p = PlanSchema.parse({
      schemaVersion: 2,
      name: 'single-exit-relay',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'h1' },
      exits: [{ id: 'rack', host: 'h2', relayPort: '24001', direct: 'true', cdn: 'true' }],
      systemState: { h1: 'fresh', h2: 'fresh' },
      security: { sshPort: 10001, sshPorts: { h1: 10001, h2: 10002 } },
      features: { cdn: true, relayOwnNode: false },
      cdn: { domain: 'example.com' },
      inputs: { landingPort: '25001', cdnPort: '2087' },
    });
    const o = openPorts(p, p.inputs);
    expect(o.relay).toEqual({
      tcp: [10001, 24001],
      udp: [24001],
      cloudflareOnly: [],
    });
    expect(o['landing:rack']).toEqual({
      tcp: [2087, 10002, 25001],
      udp: [25001],
      cloudflareOnly: [2087],
    });
  });
});

describe('allocatePorts', () => {
  it('补齐缺失的端口：random 在范围内，choices 在候选里；返回 allocated', () => {
    const { plan, allocated } = allocatePorts(
      singlePlan({ security: { sshPort: 12345 }, features: { cdn: true } }),
      single,
      { random: seq(25000, 2) },
    );
    expect(plan.inputs).toEqual({ inboundPort: '25000', cdnPort: '2087' });
    expect(allocated).toEqual(plan.inputs);
    expect(missingPortInputs(plan, single)).toEqual([]);
  });

  it('用户已填的端口保留，只补缺的；没有缺失时不改动', () => {
    const p = singlePlan({ inputs: { inboundPort: '443' }, features: { cdn: true } });
    const r = allocatePorts(p, single, { random: seq(0) });
    expect(r.plan.inputs.inboundPort).toBe('443');
    expect(Object.keys(r.allocated)).toEqual(['cdnPort']);
    const full = singlePlan({ inputs: { inboundPort: '443' } });
    expect(allocatePorts(full, single).allocated).toEqual({});
  });

  it('同机冲突在范围内顺延：撞上 SSH 端口、用户端口；random 到 max 后回绕', () => {
    // 随机数撞上该主机的 SSH 端口 20000 → 顺延到 20001
    const a = allocatePorts(singlePlan({ security: { sshPort: 20000 } }), single, {
      random: seq(20000, 0),
    });
    expect(a.plan.inputs.inboundPort).toBe('20001');
    // 用户填了 cdnPort 2053，choices 第一个就是 2053 → 顺延到 2083
    const b = allocatePorts(
      singlePlan({ inputs: { cdnPort: '2053' }, features: { cdn: true } }),
      single,
      {
        random: seq(25000, 0),
      },
    );
    expect(b.plan.inputs.cdnPort).toBe('2053');
    // 回绕：29999 被占用 → 回到 20000
    const c = allocatePorts(singlePlan({ security: { sshPort: 29999 } }), single, {
      random: seq(29999, 0),
    });
    expect(c.plan.inputs.inboundPort).toBe('20000');
  });

  it('relay：同一台中转机上的 relayPort 与 relayOwnPort 不同；不同机器不互相避让', () => {
    const p = relayPlan({
      security: { sshPort: 10001, sshPorts: { h1: 10001, h2: 10002 } },
      features: { cdn: true, relayOwnNode: true },
    });
    // relayPort=20500, landingPort=20500（另一台机器，可以相同）, relayOwnPort 撞上 20500 → 20501, cdnPort
    const r = allocatePorts(p, relay, { random: seq(20500, 20500, 20500, 1) });
    expect(r.plan.inputs).toMatchObject({
      relayPort: '20500',
      landingPort: '20500',
      relayOwnPort: '20501',
      cdnPort: '2083',
    });
  });

  it('多出口 relay：relayOwnPort 避开已有 exits[].relayPort；landingPort / cdnPort 避开全部落地机的 SSH 端口', () => {
    const p = PlanSchema.parse({
      schemaVersion: 2,
      name: 'multi-alloc',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'h1' },
      exits: [
        { id: 'rack', host: 'h2', relayPort: '24001', direct: 'false', cdn: 'true' },
        { id: 'lisa', host: 'h3', relayPort: '24002', direct: 'false', cdn: 'true' },
      ],
      systemState: { h1: 'fresh', h2: 'fresh', h3: 'fresh' },
      security: {
        sshPort: 10001,
        // 落地机 1 的 SSH 端口是 25000，落地机 2 的 SSH 端口是 25001（顺延后撞上）和 2053（CDN 候选首个）
        sshPorts: { h1: 10001, h2: 25000, h3: 25001 },
      },
      features: { cdn: true, relayOwnNode: true },
      cdn: { domain: 'example.com' },
      inputs: {},
    });
    // 顺序：landingPort(随机 25000 → 撞 h2 的 25000、再撞 h3 的 25001 → 25002)，
    // relayOwnPort(随机 24001 → 撞 exits[0] 24001、再撞 exits[1] 24002 → 24003)，cdnPort(下标 0 → 2053)
    const r = allocatePorts(p, relay, { random: seq(25000, 24001, 0) });
    expect(r.plan.inputs.landingPort).toBe('25002');
    expect(r.plan.inputs.relayOwnPort).toBe('24003');
    expect(r.plan.inputs.cdnPort).toBe('2053');
    // 多出口不分配全局 relayPort
    expect(r.plan.inputs.relayPort).toBeUndefined();

    // 若落地机 2 的 SSH 端口恰好占用了 2053，cdnPort 也必须避开它
    const p2 = PlanSchema.parse({
      ...p,
      security: { sshPort: 10001, sshPorts: { h1: 10001, h2: 10002, h3: 2053 } },
      inputs: { landingPort: '25005', relayOwnPort: '26005' },
    });
    const r2 = allocatePorts(p2, relay, { random: seq(0) });
    expect(r2.plan.inputs.cdnPort).toBe('2083');
  });

  it('CDN choices：全部候选都被占用时报错', () => {
    const p = singlePlan({ inputs: { inboundPort: '2053' }, features: { cdn: true } });
    const only = {
      ...single,
      def: {
        ...single.def,
        inputs: {
          ...single.def.inputs,
          cdnPort: { ...single.def.inputs.cdnPort, choices: ['2053'] },
        },
      },
    } as typeof single;
    expect(() => allocatePorts(p, only)).toThrow(/没有可用的端口/);
  });

  it('确定性：同一组随机数得到同一结果；默认随机也落在合法范围', () => {
    const run = () => allocatePorts(singlePlan(), single, { random: seq(23456, 3) }).plan.inputs;
    expect(run()).toEqual(run());
    for (let i = 0; i < 50; i++) {
      const { plan } = allocatePorts(
        singlePlan({ security: { sshPort: 12000 }, features: { cdn: true } }),
        single,
      );
      const n = Number(plan.inputs.inboundPort);
      expect(n).toBeGreaterThanOrEqual(20000);
      expect(n).toBeLessThanOrEqual(29999);
      expect([2053, 2083, 2087, 2096, 8443]).toContain(Number(plan.inputs.cdnPort));
    }
  });
});

describe('validatePlan：新规则', () => {
  const ports = { inboundPort: '23456', cdnPort: '2053' };
  const relayPorts = {
    relayPort: '21000',
    landingPort: '22000',
    relayOwnPort: '23000',
    cdnPort: '2053',
  };
  const sp = (over: Record<string, unknown> = {}) => singlePlan({ inputs: ports, ...over });
  const rp = (over: Record<string, unknown> = {}) =>
    relayPlan({
      inputs: relayPorts,
      security: { sshPort: 10001, sshPorts: { h1: 10001, h2: 10002 } },
      ...over,
    });
  const errs = (p: Plan, s = single) => validatePlan(p, s, hosts).join('\n');

  it('合法的 single / relay 计划', () => {
    expect(validatePlan(sp(), single, hosts)).toEqual([]);
    expect(validatePlan(rp(), relay, hosts)).toEqual([]);
    expect(
      validatePlan(
        rp({ features: { cdn: true, relayOwnNode: true }, cdn: { domain: 'example.com' } }),
        relay,
        hosts,
      ),
    ).toEqual([]);
  });

  it('拓扑与方案必须一致', () => {
    expect(errs(sp({ topology: 'relay' }))).toMatch(/拓扑 relay 需要 2 台主机/);
    expect(errs(rp({ topology: 'single' }), relay)).toMatch(/拓扑 single 需要 1 台主机/);
    // 角色数相同但方案 id 与拓扑不对应
    const wrong = { ...single, def: { ...single.def, id: 'relay-landing' } } as typeof single;
    expect(errs(sp({ scheme: 'relay-landing' }), wrong)).toMatch(/对应的方案是 single-3xui/);
  });

  it('relayOwnNode 只能用于 relay；cdn 需要域名', () => {
    expect(errs(sp({ features: { relayOwnNode: true } }))).toMatch(/只能用于中转/);
    expect(errs(sp({ features: { cdn: true } }))).toMatch(/需要填写域名/);
    expect(errs(sp({ features: { cdn: true }, cdn: { domain: 'example.com' } }))).toBe('');
  });

  it('同机端口互不相同；端口与 SSH 端口不同；不同机器可以相同', () => {
    expect(
      errs(
        sp({
          inputs: { ...ports, cdnPort: '23456' },
          features: { cdn: true },
          cdn: { domain: 'a.com' },
        }),
      ),
    ).toMatch(/端口 23456 被多个用途占用/);
    expect(errs(sp({ security: { sshPort: 23456 } }))).toMatch(/SSH 端口不能与节点端口相同/);
    // 没开启 cdn 时 cdnPort 不占用端口
    expect(errs(sp({ inputs: { ...ports, cdnPort: '23456' } }))).toBe('');
    // 中转自有节点端口与中转对外端口相同
    expect(
      errs(
        rp({ features: { relayOwnNode: true }, inputs: { ...relayPorts, relayOwnPort: '21000' } }),
        relay,
      ),
    ).toMatch(/主机 h1 上的端口 21000 被多个用途占用/);
    // 落地机与中转机端口相同：允许
    expect(errs(rp({ inputs: { ...relayPorts, landingPort: '21000' } }), relay)).toBe('');
    // 每台主机用各自的 SSH 端口比较：h2 的 SSH 端口等于落地端口
    expect(
      errs(rp({ security: { sshPort: 10001, sshPorts: { h1: 10001, h2: 22000 } } }), relay),
    ).toMatch(/SSH 端口不能与节点端口相同（22000，主机 h2）/);
  });

  it('cdnPort 必须是 Cloudflare 支持的端口（开启 cdn 时）', () => {
    const cdn = { features: { cdn: true }, cdn: { domain: 'example.com' } };
    expect(errs(sp({ ...cdn, inputs: { ...ports, cdnPort: '9999' } }))).toMatch(
      /不是 Cloudflare 支持/,
    );
    expect(errs(sp({ ...cdn, inputs: { ...ports, cdnPort: '8443' } }))).toBe('');
    expect(errs(sp({ inputs: { ...ports, cdnPort: '9999' } }))).toBe('');
  });

  it('每台主机的 SSH 端口：改端口要求密钥登录；sshPorts 不能含计划之外的主机', () => {
    expect(
      errs(
        rp({
          security: {
            sshKeyLogin: false,
            disablePassword: false,
            sshPort: 22,
            sshPorts: { h2: 2222 },
          },
        }),
        relay,
      ),
    ).toMatch(/修改 SSH 端口/);
    expect(errs(rp({ security: { sshPort: 22, sshPorts: { h3: 2222 } } }), relay)).toMatch(
      /sshPorts 里有计划之外的主机：h3/,
    );
  });

  it('缺随机端口时报“缺少端口”', () => {
    expect(errs(singlePlan())).toMatch(/缺少端口/);
  });
});
