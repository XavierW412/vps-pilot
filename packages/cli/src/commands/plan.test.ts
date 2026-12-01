import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadScheme, PlanSchema, PlanStore } from '@vps-pilot/core';
import { describe, expect, it } from 'vitest';
import {
  assertPlanNameFree,
  completePlanPorts,
  isBlocked,
  needsPreflight,
  planStatusLabel,
  resolveNoAgent,
} from './plan.js';

describe('needsPreflight', () => {
  it('有 existing 主机就预检（与 resume / from / only 无关）', () => {
    expect(needsPreflight({ systemState: { h1: 'existing' } })).toBe(true);
    expect(needsPreflight({ systemState: { a: 'fresh', b: 'existing' } })).toBe(true);
    expect(needsPreflight({ systemState: { h1: 'fresh' } })).toBe(false);
  });
});

describe('isBlocked', () => {
  it('error 冲突或预检失败才阻塞，warn 不阻塞', () => {
    expect(isBlocked([], [])).toBe(false);
    expect(isBlocked([{ severity: 'warn' }], [])).toBe(false);
    expect(isBlocked([{ severity: 'warn' }, { severity: 'error' }], [])).toBe(true);
    expect(isBlocked([], [{ role: 'main' }])).toBe(true);
  });
});

describe('resolveNoAgent', () => {
  const plan = (agent: boolean) => ({ options: { agent, agentConfirm: true } });
  it('--no-agent 或计划 options.agent=false', () => {
    expect(resolveNoAgent({}, plan(true))).toBe(false);
    expect(resolveNoAgent({ agent: true }, plan(true))).toBe(false);
    expect(resolveNoAgent({ agent: false }, plan(true))).toBe(true);
    expect(resolveNoAgent({}, plan(false))).toBe(true);
  });
});

describe('assertPlanNameFree', () => {
  it('文件已存在则拒绝', () => {
    expect(() => assertPlanNameFree(true, 'p')).toThrow('已存在');
    expect(() => assertPlanNameFree(false, 'p')).not.toThrow();
  });
});

describe('planStatusLabel', () => {
  const base = { planName: 'h1-single-3xui', steps: {} } as never;
  it('说明是“这台主机上（方案 X）”并带计划名', () => {
    expect(planStatusLabel(null)).toBe('未运行');
    expect(planStatusLabel(base)).toContain('这台主机上（方案 h1-single-3xui）未完成');
    expect(planStatusLabel({ ...base, steps: { a: { status: 'failed' } } })).toContain('失败');
    expect(planStatusLabel({ ...base, completedAt: '2026-01-02T03:04:05Z' })).toContain(
      '已完成（2026-01-02 03:04）',
    );
  });
});

describe('completePlanPorts（plan run 自动补端口并写回）', () => {
  const scheme = loadScheme('single-3xui');
  const mk = (inputs: Record<string, string> = {}) =>
    PlanSchema.parse({
      schemaVersion: 2,
      name: 'my-plan',
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'h1' },
      systemState: { h1: 'fresh' },
      security: { sshPort: 12345 },
      inputs,
    });

  it('缺端口：补齐、写回计划文件、打印一行提示；再次读取已有端口', () => {
    const store = new PlanStore(mkdtempSync(join(tmpdir(), 'vp-cli-plan-')));
    const logs: string[] = [];
    const done = completePlanPorts(store, mk(), scheme, (m) => logs.push(m));
    expect(done.inputs.inboundPort).toMatch(/^2\d{4}$/);
    expect(done.inputs.cdnPort).toBeDefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('inboundPort=');
    const saved = store.require('my-plan');
    expect(saved.inputs).toEqual(done.inputs);
    expect(readFileSync(store.path('my-plan'), 'utf8')).toContain('inboundPort');
  });

  it('用户已填的端口保留；没有缺失时不写文件、不提示', () => {
    const store = new PlanStore(mkdtempSync(join(tmpdir(), 'vp-cli-plan-')));
    const logs: string[] = [];
    const partial = completePlanPorts(store, mk({ inboundPort: '443' }), scheme, (m) =>
      logs.push(m),
    );
    expect(partial.inputs.inboundPort).toBe('443');
    expect(logs[0]).not.toContain('inboundPort=');
    const full = mk({ inboundPort: '443', cdnPort: '2053' });
    const store2 = new PlanStore(mkdtempSync(join(tmpdir(), 'vp-cli-plan-')));
    const logs2: string[] = [];
    expect(completePlanPorts(store2, full, scheme, (m) => logs2.push(m))).toBe(full);
    expect(logs2).toEqual([]);
    expect(store2.names()).toEqual([]);
  });
});
