import { describe, expect, it } from 'vitest';
import {
  assertPlanNameFree,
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
