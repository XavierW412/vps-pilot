import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { loadScheme } from '../playbook/loader.js';
import { entriesFor, openPorts } from './entries.js';
import { allocatePorts, parseHopRange } from './ports.js';
import { PlanSchema } from './types.js';
import { validatePlan } from './validate.js';

const load = (id: string) => loadScheme(id, playbooksDir());

const hostsStub = {
  get: (id: string) =>
    id
      ? {
          id,
          address: id === 'relay' ? '1.1.1.1' : '2.2.2.2',
          sshPort: 22,
          username: 'root',
          auth: 'password' as const,
          createdAt: '2026-01-01T00:00:00Z',
        }
      : undefined,
};

describe('N5-2 Hysteria2 端口跳跃计划与端口分配', () => {
  it('parseHopRange 校验格式、范围（20000-59999）与宽度（10-10000）', () => {
    expect(parseHopRange('30000-30999')).toEqual({ start: 30000, end: 30999, text: '30000-30999' });
    expect(parseHopRange('20000-20009')).toEqual({ start: 20000, end: 20009, text: '20000-20009' });
    expect(parseHopRange('30000-30008')).toBeUndefined(); // 宽度 9 < 10
    expect(parseHopRange('20000-30000')).toBeUndefined(); // 宽度 10001 > 10000
    expect(parseHopRange('19999-20010')).toBeUndefined(); // < 20000
    expect(parseHopRange('59990-60000')).toBeUndefined(); // > 59999
    expect(parseHopRange('30999-30000')).toBeUndefined();
    expect(parseHopRange('abc')).toBeUndefined();
  });

  it('单机开启 hy2PortHopping 自动在 30000-39999 分配连续 1000 端口段并反映到 openPorts', () => {
    const scheme = load('single-3xui');
    const plan = PlanSchema.parse({
      schemaVersion: 2,
      name: 's1',
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'vps1' },
      systemState: { vps1: 'fresh' },
      features: { cdn: false, relayOwnNode: false, hy2PortHopping: true },
      inputs: { inboundPort: '24000' },
    });
    const res = allocatePorts(plan, scheme, { random: (min) => min });
    expect(res.plan.hy2HopRange).toBe('30000-30999');
    expect(res.allocated.hy2HopRange).toBe('30000-30999');

    const entries = entriesFor(res.plan, scheme.def.capabilities.protocols);
    const hy2 = entries.find((e) => e.protocol === 'hysteria2');
    expect(hy2?.hopRange).toBe('30000-30999');

    const open = openPorts(res.plan, res.plan.inputs, scheme.def.capabilities.protocols);
    expect(open.main?.udpRanges).toEqual(['30000-30999']);
  });

  it('多出口开启 hy2PortHopping：各出口在中转机分配互不重叠的跳跃段，仅直连落地机开放 udpRanges', () => {
    const scheme = load('relay-landing');
    const plan = PlanSchema.parse({
      schemaVersion: 2,
      name: 'r1',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'relay' },
      exits: [
        { id: 'jp', host: 'jp1', relayPort: '25001', direct: 'false', cdn: 'false' },
        { id: 'us', host: 'us1', relayPort: '25002', direct: 'true', cdn: 'false' },
      ],
      systemState: { relay: 'fresh', jp1: 'fresh', us1: 'fresh' },
      features: { cdn: false, relayOwnNode: true, hy2PortHopping: true },
      inputs: { landingPort: '24000', relayOwnPort: '24001' },
    });
    const res = allocatePorts(plan, scheme, { random: (min) => min });
    const r0 = res.plan.exits?.[0]?.hy2HopRange;
    const r1 = res.plan.exits?.[1]?.hy2HopRange;
    const rOwn = res.plan.hy2HopRange;
    expect(r0).toBe('30000-30999');
    expect(r1).toBe('31000-31999');
    expect(rOwn).toBe('32000-32999');
    expect(validatePlan(res.plan, scheme, hostsStub)).toEqual([]);

    const open = openPorts(res.plan, res.plan.inputs, scheme.def.capabilities.protocols);
    expect(open.relay?.udpRanges).toEqual(['30000-30999', '31000-31999', '32000-32999']);
    // jp 未开启 direct：落地机无需开放跳跃端口段
    expect(open['landing:jp']?.udpRanges).toBeUndefined();
    // us 开启 direct：落地机需开放其跳跃端口段
    expect(open['landing:us']?.udpRanges).toEqual(['31000-31999']);
  });

  it('validatePlan 拦截非法跳跃区间以及与单端口 / 其他跳跃区间重叠', () => {
    const scheme = load('single-3xui');
    const badFormat = PlanSchema.parse({
      schemaVersion: 2,
      name: 's1',
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'vps1' },
      systemState: { vps1: 'fresh' },
      features: { cdn: false, relayOwnNode: false, hy2PortHopping: true },
      hy2HopRange: '1000-2000',
      inputs: { inboundPort: '24000' },
    });
    expect(validatePlan(badFormat, scheme, hostsStub).join('\n')).toContain('不合法');

    const overlapSingle = PlanSchema.parse({
      schemaVersion: 2,
      name: 's1',
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'vps1' },
      systemState: { vps1: 'fresh' },
      features: { cdn: false, relayOwnNode: false, hy2PortHopping: true },
      hy2HopRange: '24000-24999',
      inputs: { inboundPort: '24500' },
    });
    expect(validatePlan(overlapSingle, scheme, hostsStub).join('\n')).toContain('重叠');

    const relayScheme = load('relay-landing');
    const overlapExits = PlanSchema.parse({
      schemaVersion: 2,
      name: 'r1',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'relay' },
      exits: [
        { id: 'jp', host: 'jp1', relayPort: '25001', hy2HopRange: '30000-30999' },
        { id: 'us', host: 'us1', relayPort: '25002', hy2HopRange: '30500-31499' },
      ],
      systemState: { relay: 'fresh', jp1: 'fresh', us1: 'fresh' },
      features: { cdn: false, relayOwnNode: false, hy2PortHopping: true },
      inputs: { landingPort: '24000' },
    });
    expect(validatePlan(overlapExits, relayScheme, hostsStub).join('\n')).toContain('重叠');
  });
});
