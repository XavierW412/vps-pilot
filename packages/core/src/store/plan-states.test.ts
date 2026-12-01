import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LEGACY_SECURITY } from '../plan/types.js';
import { type DeploymentState, DeploymentStore } from './deployments.js';
import { writeJson } from './json-file.js';

function state(planName: string, hosts: Record<string, string>, updatedAt: string, port: string) {
  return {
    version: 2,
    planName,
    schemeId: 'relay-landing',
    schemeVersion: '0.2.0',
    hosts,
    inputs: { relayPort: port },
    security: { ...LEGACY_SECURITY },
    facts: {},
    steps: {},
    secretNames: [],
    startedAt: updatedAt,
    updatedAt,
  } as DeploymentState;
}

describe('DeploymentStore：多主机计划状态按方案 + 主机组合查找', () => {
  it('完全一致的组合才匹配；多个时取最近更新的；方案不同不算', () => {
    const store = new DeploymentStore(mkdtempSync(join(tmpdir(), 'vp-ps-')));
    const a = state('plan-a', { relay: 'h1', landing: 'h2' }, '2026-01-01T00:00:00Z', '24001');
    const b = state('plan-b', { relay: 'h1', landing: 'h2' }, '2026-02-01T00:00:00Z', '24002');
    const c = state('plan-c', { relay: 'h2', landing: 'h1' }, '2026-03-01T00:00:00Z', '24003');
    for (const s of [a, b, c]) {
      store.save(s);
      // save 会把 updatedAt 刷新成当前时间：写回指定的时间，固定“最近更新”的顺序
      writeJson(join(store.deploymentDir({ planName: s.planName }), 'state.json'), s);
    }
    expect(store.listPlanStates('relay-landing')).toHaveLength(3);
    expect(store.listPlanStates('other')).toEqual([]);
    const found = store.findPlanState('relay-landing', { relay: 'h1', landing: 'h2' });
    expect(found?.planName).toBe('plan-b');
    expect(store.listPlanStates('relay-landing').map((x) => x.planName)).toEqual([
      'plan-c',
      'plan-b',
      'plan-a',
    ]);
    expect(store.findPlanState('relay-landing', { relay: 'h2', landing: 'h1' })?.planName).toBe(
      'plan-c',
    );
    expect(store.findPlanState('relay-landing', { relay: 'h1', landing: 'h3' })).toBeNull();
    expect(store.findPlanState('relay-landing', { relay: 'h1' })).toBeNull();
    expect(store.findPlanState('other', { relay: 'h1', landing: 'h2' })).toBeNull();
  });

  it('otherSchemesOn：单机状态与其他方案的计划状态都算，本方案和 reset 不算；clearPlansOn 清掉计划状态', () => {
    const store = new DeploymentStore(mkdtempSync(join(tmpdir(), 'vp-ps-')));
    const plan = state('plan-a', { relay: 'h1', landing: 'h2' }, '2026-01-01T00:00:00Z', '1');
    store.save(plan);
    expect(store.otherSchemesOn('h1', 'single-3xui')).toEqual(['relay-landing']);
    expect(store.otherSchemesOn('h1', 'relay-landing')).toEqual([]);
    expect(store.otherSchemesOn('h9', 'single-3xui')).toEqual([]);
    const solo = {
      ...plan,
      schemeId: 'single-3xui',
      hosts: { main: 'h2' },
      planName: 'h2-single-3xui',
    };
    store.save(solo as DeploymentState);
    expect(store.otherSchemesOn('h2', 'relay-landing')).toEqual(['single-3xui']);
    expect(store.otherSchemesOn('h2', 'other')).toEqual(['relay-landing', 'single-3xui']);
    store.clearPlansOn('h1');
    expect(store.otherSchemesOn('h1', 'single-3xui')).toEqual([]);
  });

  it('panelSchemeOf：单机装过面板 → single-3xui；计划里该角色 install-3xui 成功才算 relay-landing', () => {
    const store = new DeploymentStore(mkdtempSync(join(tmpdir(), 'vp-ps-')));
    const plan = state('plan-a', { relay: 'h1', landing: 'h2' }, '2026-01-01T00:00:00Z', '1');
    plan.steps['landing:single-3xui/install-3xui'] = { status: 'ok', at: '' };
    store.save(plan);
    expect(store.panelSchemeOf('h2')).toBe('relay-landing');
    // 中转机没有开自有节点：没装面板
    expect(store.panelSchemeOf('h1')).toBeUndefined();
    plan.steps['relay:single-3xui/install-3xui'] = { status: 'satisfied', at: '' };
    store.save(plan);
    expect(store.panelSchemeOf('h1')).toBe('relay-landing');
  });
});
