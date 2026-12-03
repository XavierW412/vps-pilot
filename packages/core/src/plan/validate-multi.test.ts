import { describe, expect, it } from 'vitest';
import { exitsOf, layoutFor } from '../engine/roles.js';
import { nodePortUses, resolvePlanInputs } from '../plan/ports.js';
import { type Plan, PlanSchema } from '../plan/types.js';
import { validatePlan } from '../plan/validate.js';
import { loadScheme } from '../playbook/loader.js';

// 多出口计划的校验：端口冲突、角色展开、危险组合。

const scheme = loadScheme('relay-landing');
const known = new Set(['h-relay', 'h-rack', 'h-lisa']);
const hosts = { get: (id: string) => (known.has(id) ? ({ id } as never) : undefined) };

function plan(over: Record<string, unknown> = {}): Plan {
  return PlanSchema.parse({
    schemaVersion: 2,
    name: 'multi',
    topology: 'relay',
    scheme: 'relay-landing',
    hosts: { relay: 'h-relay' },
    exits: [
      { id: 'rack', host: 'h-rack', relayPort: '24001', direct: 'true', cdn: 'true' },
      { id: 'lisa', host: 'h-lisa', relayPort: '24002', direct: 'false', cdn: 'false' },
    ],
    systemState: { 'h-relay': 'fresh', 'h-rack': 'fresh', 'h-lisa': 'fresh' },
    security: { sshKeyLogin: false, disablePassword: false, sshPort: 22, fail2ban: true },
    features: { cdn: true, relayOwnNode: true },
    cdn: { domain: 'example.com' },
    inputs: { landingPort: '25001', relayOwnPort: '26001', cdnPort: '2087' },
    options: { agent: false },
    ...over,
  });
}

describe('多出口计划：角色展开', () => {
  it('角色 = 中转机 + 每个落地机；落地机各有密钥与事实', () => {
    const l = layoutFor(plan());
    expect(l.roles).toEqual(['relay', 'landing:rack', 'landing:lisa']);
    expect(l.hosts).toEqual({
      relay: 'h-relay',
      'landing:rack': 'h-rack',
      'landing:lisa': 'h-lisa',
    });
    expect(l.groups.landing).toEqual(['landing:rack', 'landing:lisa']);
    expect(l.relayRole).toBe('relay');
  });

  it('老格式（hosts 里直接写 landing）仍是一个落地机', () => {
    const p = PlanSchema.parse({
      schemaVersion: 2,
      name: 'legacy',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'h-relay', landing: 'h-lisa' },
      systemState: { 'h-relay': 'fresh', 'h-lisa': 'fresh' },
      security: { sshKeyLogin: false, disablePassword: false, sshPort: 22 },
      features: { cdn: false, relayOwnNode: false },
      inputs: { relayPort: '24001', landingPort: '25001' },
    });
    const l = layoutFor(p);
    expect(l.roles).toEqual(['relay', 'landing']);
    expect(exitsOf(p).map((e) => e.host)).toEqual(['h-lisa']);
  });
});

describe('多出口计划：端口校验', () => {
  it('中转端口与中转机的 SSH 端口相同时报错（否则 SSH 流量会被 DNAT 走）', () => {
    const p = plan({ security: { sshKeyLogin: false, disablePassword: false, sshPort: 24001 } });
    expect(validatePlan(p, scheme, hosts).join()).toMatch(/SSH 端口不能与节点端口相同/);
  });

  it('两个出口用同一个中转端口时报错', () => {
    const p = plan({
      exits: [
        { id: 'rack', host: 'h-rack', relayPort: '24001', direct: 'false', cdn: 'false' },
        { id: 'lisa', host: 'h-lisa', relayPort: '24001', direct: 'false', cdn: 'false' },
      ],
    });
    expect(validatePlan(p, scheme, hosts).join()).toMatch(/中转端口/);
  });

  it('中转端口与中转机自己的节点端口相同时报错', () => {
    const p = plan({
      exits: [{ id: 'rack', host: 'h-rack', relayPort: '26001', direct: 'false', cdn: 'false' }],
    });
    expect(validatePlan(p, scheme, hosts).join()).toMatch(/端口/);
  });

  it('中转端口出现在中转机的端口占用检查里', () => {
    const p = plan();
    const inputs = resolvePlanInputs(p, scheme, p.inputs);
    const uses = nodePortUses(p, scheme, inputs);
    const relay = uses.filter((u) => u.hostId === 'h-relay');
    expect(relay.map((u) => u.port)).toContain(24001);
    expect(relay.map((u) => u.port)).toContain(24002);
  });
});

describe('多出口计划：危险组合', () => {
  it('落地机与中转机是同一台时报错', () => {
    const p = plan({
      exits: [{ id: 'rack', host: 'h-relay', relayPort: '24001', direct: 'false', cdn: 'false' }],
    });
    expect(validatePlan(p, scheme, hosts).join()).toMatch(/不能是中转机自己/);
  });

  it('出口 id 重复时报错', () => {
    const p = plan({
      exits: [
        { id: 'rack', host: 'h-rack', relayPort: '24001', direct: 'false', cdn: 'false' },
        { id: 'rack', host: 'h-lisa', relayPort: '24002', direct: 'false', cdn: 'false' },
      ],
    });
    expect(validatePlan(p, scheme, hosts).join()).toMatch(/出口 id 重复/);
  });

  it('出口开了 CDN 但没打开 features.cdn / 没填域名时报错', () => {
    const p = plan({ features: { cdn: false, relayOwnNode: true }, cdn: undefined });
    expect(validatePlan(p, scheme, hosts).join()).toMatch(/features\.cdn/);
    const p2 = plan({ cdn: undefined });
    expect(validatePlan(p2, scheme, hosts).join()).toMatch(/cdn\.domain/);
  });

  it('缺中转机时给出可读的错误（不是抛异常）', () => {
    const p = plan({ hosts: {} });
    expect(validatePlan(p, scheme, hosts).join()).toMatch(/中转机/);
  });

  it('同时写了 hosts.landing 和 exits 时报错', () => {
    const p = plan({ hosts: { relay: 'h-relay', landing: 'h-lisa' } });
    expect(validatePlan(p, scheme, hosts).join()).toMatch(/只写一种/);
  });

  it('开启 relayOwnNode 时出口 id 与中转机主机名相同则报错', () => {
    const p = plan({
      exits: [{ id: 'h-relay', host: 'h-rack', relayPort: '24001', direct: 'false', cdn: 'false' }],
      systemState: { 'h-relay': 'fresh', 'h-rack': 'fresh' },
      features: { cdn: false, relayOwnNode: true },
      cdn: undefined,
    });
    expect(validatePlan(p, scheme, hosts).join()).toMatch(/不能与中转机主机名（h-relay）相同/);
  });

  it('多个出口都开 CDN 且固定 cdn.subdomain 时只报一条错误（不重复报错）', () => {
    const p = plan({
      exits: [
        { id: 'rack', host: 'h-rack', relayPort: '24001', direct: 'false', cdn: 'true' },
        { id: 'lisa', host: 'h-lisa', relayPort: '24002', direct: 'false', cdn: 'true' },
      ],
      cdn: { domain: 'example.com', subdomain: 'static-1234' },
    });
    const subErrors = validatePlan(p, scheme, hosts).filter((e) => e.includes('cdn.subdomain'));
    expect(subErrors).toHaveLength(1);
  });
});
