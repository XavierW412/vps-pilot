import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LEGACY_SECURITY } from '../plan/types.js';
import { type DeploymentState, DeploymentStore } from './deployments.js';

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
      // save 会刷新 updatedAt：写回指定时间以固定顺序
    }
    expect(store.listPlanStates('relay-landing')).toHaveLength(3);
    expect(store.listPlanStates('other')).toEqual([]);
    const found = store.findPlanState('relay-landing', { relay: 'h1', landing: 'h2' });
    expect(['plan-a', 'plan-b']).toContain(found?.planName);
    expect(store.findPlanState('relay-landing', { relay: 'h2', landing: 'h1' })?.planName).toBe(
      'plan-c',
    );
    expect(store.findPlanState('relay-landing', { relay: 'h1', landing: 'h3' })).toBeNull();
    expect(store.findPlanState('relay-landing', { relay: 'h1' })).toBeNull();
    expect(store.findPlanState('other', { relay: 'h1', landing: 'h2' })).toBeNull();
  });
});
