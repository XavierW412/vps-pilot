import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Plan, PlanSchema } from '../plan/types.js';
import { addScheme, baseTestRoot, makeHarness, STEP } from './test-helpers.js';

function root(): string {
  const r = baseTestRoot();
  mkdirSync(join(r, 'common', 'probe'), { recursive: true });
  writeFileSync(join(r, 'common', 'probe', 'probe.sh'), STEP);
  writeFileSync(join(r, 'common', 'probe', 'inventory.sh'), STEP);
  writeFileSync(
    join(r, 'common', 'probe', 'module.yaml'),
    `id: common/probe
version: 1.0.0
title: probe
osAdapter: false
steps:
  - { id: probe, title: 探测, script: probe.sh }
  - { id: inventory, title: 盘点, script: inventory.sh }
`,
  );
  addScheme(
    r,
    'pre',
    `id: pre
version: 0.0.1
title: 预检
hosts: [relay, landing]
secrets:
  tok: { generate: token, length: 12, on: landing }
pipeline:
  - stage: prepare
    on: [relay, landing]
    modules:
      - module: common/probe
      - module: tmod/probe
    steps:
      - { step: other, title: 其他, script: steps/other.sh }
`,
    ['other'],
  );
  return r;
}

const plan = (): Plan =>
  PlanSchema.parse({
    schemaVersion: 2,
    topology: 'relay',
    name: 'pre-plan',
    scheme: 'pre',
    hosts: { relay: 'h-relay', landing: 'h-landing' },
    systemState: { 'h-relay': 'existing', 'h-landing': 'existing' },
  });

const HOSTS = { 'h-relay': '10.0.0.1', 'h-landing': '10.0.0.2' };

describe('Orchestrator.preflight', () => {
  it('只执行 common/probe 的步骤，返回事实，不落盘状态也不生成密钥', async () => {
    const h = await makeHarness({ root: root(), hosts: HOSTS });
    h.net.rules['h-relay/common/probe/inventory'] = {
      out: ['::fact::inv_3xui=1', '::result::ok'],
    };
    const res = await h.orch.preflight(plan());
    expect(res.failures).toEqual([]);
    expect(res.facts.relay?.inv_3xui).toBe('1');
    expect(res.facts.relay?.system_state).toBe('existing');
    expect(res.facts.landing?.inv_3xui).toBeUndefined();
    const ids = [...new Set(h.net.scripts.map((s) => s.stepId))].sort();
    expect(ids).toEqual(['common/probe/inventory', 'common/probe/probe']);
    const dir = h.deployments.deploymentDir({ planName: 'pre-plan' });
    expect(existsSync(join(dir, 'state.json'))).toBe(false);
    expect(await h.vault.get('deploy/h-landing/pre/tok')).toBeUndefined();
    expect(readdirSync(join(dir, 'logs')).some((f) => f.startsWith('preflight-'))).toBe(true);
    expect(h.net.connects).toBe(2);
    expect(h.incidents.list()).toEqual([]);
  });

  it('某角色连接失败进入 failures，不抛错，另一角色照常', async () => {
    const h = await makeHarness({ root: root(), hosts: HOSTS });
    h.net.rejectConnect = (t) => (t.host === '10.0.0.1' ? 'connection refused' : undefined);
    const res = await h.orch.preflight(plan());
    expect(res.failures).toHaveLength(1);
    expect(res.failures[0]).toMatchObject({ role: 'relay', step: 'connect' });
    expect(res.failures[0]?.message).toContain('connection refused');
    expect(h.net.scriptsOf('h-landing')).toHaveLength(2);
  });

  it('步骤失败进入 failures，不抛错、不调用 agent', async () => {
    let agentCalls = 0;
    const h = await makeHarness({
      root: root(),
      hosts: HOSTS,
      agent: async () => {
        agentCalls++;
        return null;
      },
    });
    h.net.rules['h-landing/common/probe/inventory'] = {
      code: 1,
      out: ['::error::E_BOOM::boom'],
    };
    const res = await h.orch.preflight(plan());
    expect(res.failures).toHaveLength(1);
    expect(res.failures[0]).toMatchObject({ role: 'landing', step: 'common/probe/inventory' });
    expect(res.failures[0]?.message).toContain('E_BOOM');
    expect(agentCalls).toBe(0);
    expect(h.incidents.list()).toEqual([]);
    expect(h.deployments.load({ planName: 'pre-plan' })).toBeNull();
  });

  it('计划不合法时抛错', async () => {
    const h = await makeHarness({ root: root(), hosts: HOSTS });
    const bad = { ...plan(), hosts: { relay: 'h-relay' } };
    await expect(h.orch.preflight(bad)).rejects.toThrow('部署计划不合法');
  });
});
