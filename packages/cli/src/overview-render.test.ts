import type { Overview } from '@vps-pilot/core';
import { describe, expect, it } from 'vitest';
import { planStatusLabel } from './commands/plan.js';
import { formatDuration, renderOverview } from './overview-render.js';
import { optionView } from './wizard.js';

const base: Overview = {
  hosts: [
    {
      role: 'main',
      hostId: 'h1',
      address: '1.2.3.4',
      systemState: 'existing',
      estimateSec: 90,
      steps: [
        { key: 'a', title: '普通步骤', risk: 'normal', protected: false, maybe: false },
        { key: 'b', title: '改端口', risk: 'dangerous', protected: true, maybe: true },
      ],
    },
  ],
  entries: [],
  openPorts: [],
  userActions: ['在云厂商安全组放行 TCP 2222'],
  conflicts: [
    {
      role: 'main',
      hostId: 'h1',
      severity: 'error',
      code: 'E',
      message: '端口被占用',
      suggestion: '换端口',
    },
    { role: 'main', hostId: 'h1', severity: 'warn', code: 'W', message: '已有 nginx' },
  ],
  preflightFailures: [{ role: 'main', step: 'connect', message: '连接超时' }],
  estimateSec: 90,
  blocking: true,
};

describe('renderOverview', () => {
  it('包含主机、步骤、回滚保护、耗时、用户动作、冲突与预检失败', () => {
    const t = renderOverview(base);
    expect(t).toContain('h1（main）');
    expect(t).toContain('普通步骤');
    expect(t).toContain('自动回滚保护');
    expect(t).toContain('视现状而定');
    expect(t).toContain('1 分 30 秒');
    expect(t).toContain('放行 TCP 2222');
    expect(t).toContain('端口被占用');
    expect(t).toContain('建议：换端口');
    expect(t).toContain('已有 nginx');
    expect(t).toContain('预检失败的主机');
    expect(t).toContain('连接超时');
    expect(t).toContain('不能执行');
  });
  it('无阻塞时不出现“不能执行”', () => {
    const t = renderOverview({ ...base, conflicts: [], preflightFailures: [], blocking: false });
    expect(t).not.toContain('不能执行');
  });
  it('入口区块与按机器列出的放行端口（CDN 回源端口标注只对 Cloudflare 开放）', () => {
    const t = renderOverview({
      ...base,
      conflicts: [],
      preflightFailures: [],
      blocking: false,
      entries: [
        {
          id: 'a',
          label: 'Reality（直连）',
          protocol: 'reality',
          transport: 'tcp',
          exitRole: 'main',
          connectRole: 'main',
          connectHostId: 'h1',
          connectAddress: '1.2.3.4',
          port: '23456',
        },
        {
          id: 'b',
          label: 'CDN XHTTP（备用入口）',
          protocol: 'cdn-xhttp',
          transport: 'tcp',
          exitRole: 'main',
          connectRole: 'cdn',
          connectAddress: 'example.com',
          port: '443',
          originPort: '2053',
        },
      ],
      openPorts: [
        {
          role: 'main',
          hostId: 'h1',
          address: '1.2.3.4',
          tcp: [12345, 23456, 2053],
          udp: [23456],
          cloudflareOnly: [2053],
        },
      ],
    });
    expect(t).toContain('入口');
    expect(t).toContain('Reality（直连）');
    expect(t).toContain('1.2.3.4:23456');
    expect(t).toContain('example.com:443');
    expect(t).toContain('回源到 :2053');
    expect(t).toContain('需要在云厂商安全组放行的端口');
    expect(t).toContain('TCP 12345, 23456, 2053');
    expect(t).toContain('2053 只需对 Cloudflare 开放');
    expect(t).toContain('UDP 23456');
  });
  it('formatDuration', () => {
    expect(formatDuration(45)).toBe('45 秒');
    expect(formatDuration(120)).toBe('2 分钟');
  });
});

describe('planStatusLabel', () => {
  it('未运行 / 已完成 / 失败 / 未完成', () => {
    expect(planStatusLabel(null)).toBe('未运行');
    const st = (over: object) => ({ steps: {}, ...over }) as never;
    expect(planStatusLabel(st({ completedAt: '2026-01-02T03:04:05Z' }))).toContain('已完成');
    expect(planStatusLabel(st({ steps: { x: { status: 'failed' } } }))).toContain('失败');
    expect(planStatusLabel(st({}))).toContain('未完成');
  });
});

describe('optionView', () => {
  it('推荐项加后缀；禁用项显示原因', () => {
    expect(optionView({ value: 'a', label: '甲', recommended: true }).label).toBe('甲（推荐）');
    const d = optionView({ value: 'b', label: '乙', disabled: 'M3 提供' });
    expect(d.disabled).toBe(true);
    expect(d.hint).toContain('M3 提供');
  });
});
