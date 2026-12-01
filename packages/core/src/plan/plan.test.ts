import { copyFileSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadScheme } from '../playbook/loader.js';
import type { HostRecord } from '../store/hosts.js';
import { avoidPorts, defaultSshPort } from './ssh-port.js';
import { PlanStore } from './store.js';
import {
  LEGACY_SECURITY,
  type Plan,
  PlanSchema,
  randomSshPort,
  recommendedSecurity,
  securityTemplateValues,
} from './types.js';
import { validatePlan } from './validate.js';

const scheme = loadScheme('single-3xui');

function plan(over: Partial<Plan> = {}): Plan {
  return PlanSchema.parse({
    schemaVersion: 2,
    topology: 'single',
    name: 'my-plan',
    scheme: 'single-3xui',
    hosts: { main: 'h1' },
    systemState: { h1: 'fresh' },
    inputs: { inboundPort: '23456', cdnPort: '2053' },
    ...over,
  });
}

const known = new Set(['h1', 'h2']);
const hosts = { get: (id: string) => (known.has(id) ? ({ id } as HostRecord) : undefined) };

describe('PlanSchema', () => {
  it('省略 security / options 时得到推荐值', () => {
    const p = plan();
    expect(p.security).toEqual(LEGACY_SECURITY);
    expect(p.options).toEqual({ agent: true, agentConfirm: true });
    expect(p.features).toEqual({ cdn: false, relayOwnNode: false });
    expect(p.cdn).toBeUndefined();
  });

  it('security 部分字段时其余取默认值', () => {
    expect(plan({ security: { sshPort: 2222 } as Plan['security'] }).security.sshPort).toBe(2222);
    expect(
      PlanSchema.parse({
        schemaVersion: 2,
        topology: 'single',
        name: 'a',
        scheme: 's',
        hosts: {},
        security: { sshPort: 2200 },
      }).security,
    ).toEqual({ ...LEGACY_SECURITY, sshPort: 2200 });
  });

  it('拒绝未知字段和非法 name', () => {
    expect(() => PlanSchema.parse({ ...plan(), extra: 1 })).toThrow();
    expect(() => PlanSchema.parse({ ...plan(), name: 'Bad Name' })).toThrow();
  });

  it('securityTemplateValues', () => {
    expect(securityTemplateValues(LEGACY_SECURITY, 'h1')).toEqual({
      sshKeyLogin: 'true',
      disablePassword: 'true',
      sshPort: '22',
      fail2ban: 'true',
      firewall: 'false',
      sshPortChanged: 'false',
    });
    expect(securityTemplateValues({ ...LEGACY_SECURITY, sshPort: 2222 }, 'h1').sshPortChanged).toBe(
      'true',
    );
  });
});

describe('randomSshPort / recommendedSecurity', () => {
  it('随机端口在 10000-19999，且不与面板端口范围重叠', () => {
    for (let i = 0; i < 200; i++) {
      const n = randomSshPort();
      expect(n).toBeGreaterThanOrEqual(10000);
      expect(n).toBeLessThanOrEqual(19999);
    }
  });
  it('recommendedSecurity 除端口外与固定值一致', () => {
    const s = recommendedSecurity();
    expect({ ...s, sshPort: 22 }).toEqual(LEGACY_SECURITY);
    expect(s.sshPort).toBeGreaterThanOrEqual(10000);
  });
});

describe('PlanStore', () => {
  const mk = () => new PlanStore(mkdtempSync(join(tmpdir(), 'vp-plan-')));

  it('往返、权限 0600、list 排序、remove', () => {
    const store = mk();
    expect(store.load('b-plan')).toBeNull();
    expect(() => store.require('b-plan')).toThrow(/找不到/);
    store.save(plan({ name: 'b-plan' }));
    store.save(plan({ name: 'a-plan', inputs: { inboundPort: '8443' } }));
    expect(store.require('a-plan').inputs).toEqual({ inboundPort: '8443' });
    expect(store.load('b-plan')).toEqual(plan({ name: 'b-plan' }));
    expect(store.list().map((p) => p.name)).toEqual(['a-plan', 'b-plan']);
    if (process.platform !== 'win32') {
      expect(statSync(store.path('a-plan')).mode & 0o777).toBe(0o600);
    }
    store.remove('a-plan');
    store.remove('a-plan');
    expect(store.list().map((p) => p.name)).toEqual(['b-plan']);
  });

  it('文件名与 name 不一致', () => {
    const store = mk();
    store.save(plan({ name: 'one' }));
    copyFileSync(store.path('one'), store.path('two'));
    expect(() => store.load('two')).toThrow(/不一致/);
    expect(store.list().map((p) => p.name)).toEqual(['one']);
  });

  it('list 跳过损坏文件；save 拒绝非法计划', () => {
    const store = mk();
    store.save(plan());
    writeFileSync(store.path('broken'), 'not: [valid');
    expect(store.list().map((p) => p.name)).toEqual(['my-plan']);
    expect(() => store.save({ ...plan(), schemeVersion: 2 } as unknown as Plan)).toThrow();
    expect(() => store.path('../evil')).toThrow();
  });

  it('names 包含损坏或文件名与 name 不一致的 .yaml（用于计划名去重）', () => {
    const store = mk();
    expect(store.names()).toEqual([]);
    store.save(plan({ name: 'good' }));
    writeFileSync(store.path('broken'), 'not: [valid');
    writeFileSync(`${store.path('good')}.tmp`, 'x');
    expect(store.names()).toEqual(['broken', 'good']);
  });
});

describe('validatePlan：SSH 端口与节点端口', () => {
  const single = loadScheme('single-3xui');
  it('SSH 端口等于节点端口时报错；22 或不同端口通过', () => {
    const mk = (security: Record<string, unknown>, inputs: Record<string, string> = {}) =>
      PlanSchema.parse({
        schemaVersion: 2,
        topology: 'single',
        name: 'p',
        scheme: 'single-3xui',
        hosts: { main: 'h1' },
        systemState: { h1: 'fresh' },
        security,
        inputs: { inboundPort: '443', cdnPort: '2053', ...inputs },
      });
    expect(validatePlan(mk({ sshPort: 443 }), single, hosts).join()).toMatch(/不能与节点端口相同/);
    expect(
      validatePlan(mk({ sshPort: 8443 }, { inboundPort: '8443' }), single, hosts).join(),
    ).toMatch(/不能与节点端口相同/);
    expect(validatePlan(mk({ sshPort: 12345 }), single, hosts)).toEqual([]);
    expect(validatePlan(mk({ sshPort: 22 }), single, hosts)).toEqual([]);
  });
});

describe('defaultSshPort', () => {
  it('顺序：主机现有端口 → 上次部署端口 → 随机（避开节点端口）', () => {
    expect(defaultSshPort({ hostPorts: [12345], previousPort: 15000, random: 11000 })).toBe(12345);
    expect(defaultSshPort({ hostPorts: [22], previousPort: 15000, random: 11000 })).toBe(15000);
    expect(defaultSshPort({ hostPorts: [22], random: 11000 })).toBe(11000);
    expect(defaultSshPort({ hostPorts: [22], random: 11000, taken: [11000] })).toBe(11001);
    const r = defaultSshPort({ hostPorts: [22] });
    expect(r).toBeGreaterThanOrEqual(10000);
    expect(avoidPorts(19999, [19999])).toBe(10000);
  });
});

describe('validatePlan', () => {
  it('合法计划无错误', () => {
    expect(validatePlan(plan(), scheme, hosts)).toEqual([]);
  });

  it('方案不一致', () => {
    expect(validatePlan(plan({ scheme: 'other' }), scheme, hosts).join()).toMatch(/不一致/);
  });

  it('角色缺失与多余', () => {
    const e = validatePlan(plan({ hosts: { relay: 'h1' } }), scheme, hosts).join();
    expect(e).toMatch(/缺少角色的主机：main/);
    expect(e).toMatch(/没有这个角色：relay/);
  });

  it('主机不存在、一机两角', () => {
    expect(
      validatePlan(
        plan({ hosts: { main: 'zz' }, systemState: { zz: 'fresh' } }),
        scheme,
        hosts,
      ).join(),
    ).toMatch(/找不到主机：zz/);
    const two = validatePlan(plan({ hosts: { main: 'h1', other: 'h1' } }), scheme, hosts).join();
    expect(two).toMatch(/不能同时担任两个角色/);
  });

  it('systemState 覆盖', () => {
    expect(validatePlan(plan({ systemState: {} }), scheme, hosts).join()).toMatch(
      /缺少主机的系统状态.*h1/,
    );
    expect(
      validatePlan(plan({ systemState: { h1: 'fresh', h2: 'existing' } }), scheme, hosts).join(),
    ).toMatch(/计划之外的主机：h2/);
  });

  it('安全选项依赖', () => {
    const sec = (o: Partial<Plan['security']>): Plan['security'] => ({
      ...LEGACY_SECURITY,
      ...o,
    });
    expect(
      validatePlan(plan({ security: sec({ sshKeyLogin: false }) }), scheme, hosts).join(),
    ).toMatch(/禁用密码登录/);
    expect(
      validatePlan(
        plan({ security: sec({ sshKeyLogin: false, disablePassword: false }) }),
        scheme,
        hosts,
      ),
    ).toEqual([]);
    expect(
      validatePlan(
        plan({ security: sec({ sshKeyLogin: false, disablePassword: false, sshPort: 2222 }) }),
        scheme,
        hosts,
      ).join(),
    ).toMatch(/修改 SSH 端口/);
    expect(validatePlan(plan({ security: sec({ sshPort: 2222 }) }), scheme, hosts)).toEqual([]);
  });

  it('未声明的输入键报错', () => {
    expect(validatePlan(plan({ inputs: { nope: '1' } }), scheme, hosts).join()).toMatch(
      /方案没有这个输入：nope/,
    );
  });

  it('inputs 非法时报错', () => {
    expect(validatePlan(plan({ inputs: { inboundPort: '99999' } }), scheme, hosts).join()).toMatch(
      /合法端口/,
    );
  });
});
