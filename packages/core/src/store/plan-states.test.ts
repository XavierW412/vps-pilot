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
      const updatedAt = s.updatedAt;
      store.save(s);
      // save 会把同一个对象的 updatedAt 刷新成当前时间：写回指定的时间，固定“最近更新”的顺序
      writeJson(join(store.deploymentDir({ planName: s.planName }), 'state.json'), {
        ...s,
        updatedAt,
      });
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

  it('otherSchemesOn：只统计已装上东西的记录（install-3xui / relay-forward 成功）；本方案和 reset 不算', () => {
    const store = new DeploymentStore(mkdtempSync(join(tmpdir(), 'vp-ps-')));
    const plan = state('plan-a', { relay: 'h1', landing: 'h2' }, '2026-01-01T00:00:00Z', '1');
    // probe 阶段就失败的旧部署不拦
    plan.steps['relay:common/probe/system'] = { status: 'failed', at: '' };
    store.save(plan);
    expect(store.otherSchemesOn('h1', 'single-3xui')).toEqual([]);
    plan.steps['relay:relay-landing/relay-forward'] = { status: 'ok', at: '' };
    plan.steps['landing:single-3xui/install-3xui'] = { status: 'satisfied', at: '' };
    store.save(plan);
    expect(store.otherSchemesOn('h1', 'single-3xui')).toEqual(['relay-landing']);
    expect(store.otherSchemesOn('h1', 'relay-landing')).toEqual([]);
    expect(store.otherSchemesOn('h9', 'single-3xui')).toEqual([]);
    const solo = {
      ...plan,
      schemeId: 'single-3xui',
      hosts: { main: 'h2' },
      planName: 'h2-single-3xui',
      steps: { 'main:single-3xui/install-3xui': { status: 'ok', at: '' } },
    };
    store.save(solo as DeploymentState);
    expect(store.otherSchemesOn('h2', 'relay-landing')).toEqual(['single-3xui']);
    expect(store.otherSchemesOn('h2', 'other')).toEqual(['relay-landing', 'single-3xui']);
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

  it('resetHostInPlans：只清该主机所在角色，其他角色保留；全部角色清完才删整个计划状态', () => {
    const store = new DeploymentStore(mkdtempSync(join(tmpdir(), 'vp-ps-')));
    const plan = state('plan-a', { relay: 'h1', landing: 'h2' }, '2026-01-01T00:00:00Z', '24001');
    plan.inputs.landingPort = '25001';
    plan.steps['relay:relay-landing/relay-forward'] = { status: 'ok', at: '' };
    plan.steps['landing:single-3xui/install-3xui'] = { status: 'ok', at: '' };
    plan.facts = { relay: { public_ipv4: '1.1.1.1' }, landing: { public_ipv4: '2.2.2.2' } };
    plan.completedAt = '2026-01-01T00:00:00Z';
    store.save(plan);

    // 只 reset 中转机：中转机不再算已部署；落地机仍判定为已部署 relay-landing，面板和端口沿用
    store.resetHostInPlans('h1');
    expect(store.otherSchemesOn('h1', 'single-3xui')).toEqual([]);
    expect(store.otherSchemesOn('h2', 'single-3xui')).toEqual(['relay-landing']);
    expect(store.panelSchemeOf('h2')).toBe('relay-landing');
    const kept = store.findPlanState('relay-landing', { relay: 'h1', landing: 'h2' });
    expect(kept?.inputs.landingPort).toBe('25001');
    expect(kept?.facts.relay).toEqual({});
    expect(kept?.facts.landing?.public_ipv4).toBe('2.2.2.2');
    expect(kept?.completedAt).toBeUndefined();
    expect(Object.keys(kept?.steps ?? {})).toEqual(['landing:single-3xui/install-3xui']);

    // 再 reset 落地机：所有角色都清完，整个计划状态删除
    store.resetHostInPlans('h2');
    expect(store.findPlanState('relay-landing', { relay: 'h1', landing: 'h2' })).toBeNull();
    // 与计划无关的主机：什么都不发生
    store.resetHostInPlans('h9');
  });
});
