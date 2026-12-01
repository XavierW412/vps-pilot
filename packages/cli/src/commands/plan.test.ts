import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadScheme, PlanSchema, PlanStore } from '@vps-pilot/core';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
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
    // 没开 cdn：cdnPort 用不到，不分配
    expect(done.inputs.cdnPort).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('inboundPort=');
    const saved = store.require('my-plan');
    expect(saved.inputs).toEqual(done.inputs);
    expect(readFileSync(store.path('my-plan'), 'utf8')).toContain('inboundPort');
  });

  it('用户已填的端口保留；没有缺失时不写文件、不提示', () => {
    const store = new PlanStore(mkdtempSync(join(tmpdir(), 'vp-cli-plan-')));
    const logs: string[] = [];
    const full = mk({ inboundPort: '443' });
    expect(completePlanPorts(store, full, scheme, (m) => logs.push(m))).toBe(full);
    expect(logs).toEqual([]);
    expect(store.names()).toEqual([]);
  });

  it('已部署过：缺的端口先沿用上次部署的 inputs，不重新随机，并写回', () => {
    const store = new PlanStore(mkdtempSync(join(tmpdir(), 'vp-cli-plan-')));
    const logs: string[] = [];
    const done = completePlanPorts(
      store,
      mk(),
      scheme,
      (m) => logs.push(m),
      () => 25000,
      {
        inboundPort: '443',
      },
    );
    expect(done.inputs.inboundPort).toBe('443');
    expect(store.require('my-plan').inputs.inboundPort).toBe('443');
    expect(logs).toHaveLength(1);
  });

  it('手写 v1 计划省略 inboundPort：迁移补回旧默认 443，plan run 不会换端口', () => {
    const store = new PlanStore(mkdtempSync(join(tmpdir(), 'vp-cli-plan-')));
    store.save(mk({ inboundPort: '1' }));
    writeFileSync(
      store.path('my-plan'),
      stringify({
        schemaVersion: 1,
        name: 'my-plan',
        scheme: 'single-3xui',
        hosts: { main: 'h1' },
        systemState: { h1: 'fresh' },
      }),
    );
    const loaded = store.require('my-plan');
    expect(loaded.inputs.inboundPort).toBe('443');
    const logs: string[] = [];
    expect(completePlanPorts(store, loaded, scheme, (m) => logs.push(m))).toBe(loaded);
    expect(logs).toEqual([]);
  });
});
