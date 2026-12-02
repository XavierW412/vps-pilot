import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunRecorder } from '../store/deployments.js';
import { buildRunSummary, collectRunSummaries, parseEvents } from './run-summary.js';

function record(
  dir: string,
  runId: string,
  fail: boolean,
  opts: { hosts?: Record<string, string>; unfinished?: boolean; messageWithSecret?: boolean } = {},
) {
  const r = new RunRecorder(dir, runId);
  r.event({
    type: 'run_start',
    scheme: 'single-3xui',
    schemeVersion: '0.1.0',
    host: 'tokyo-1',
    plan: 'my-secret-plan',
    hosts: opts.hosts ?? { main: 'tokyo-1' },
    options: { inputs: { domain: 'cdn.example.com' } },
  });
  r.event({ type: 'step_start', step: 'common/init', role: 'main', index: 1, total: 2 });
  r.event({ type: 'step_end', step: 'common/init', role: 'main', status: 'ok' });
  r.event({ type: 'step_start', step: 'xui/install', role: 'main', index: 2, total: 2 });
  r.event({
    type: 'step_end',
    step: 'xui/install',
    role: 'main',
    status: fail ? 'failed' : 'ok',
    ...(fail ? { code: 'E_DOWNLOAD' } : {}),
    message: opts.messageWithSecret ? 'failed to reach 203.0.113.7' : 'ok',
  });
  if (!opts.unfinished) r.event({ type: 'run_end', ok: !fail, message: 'host tokyo-1 done' });
  return r;
}

const eventsOf = (r: RunRecorder) => parseEvents(readFileSync(r.paths.events, 'utf8'));

describe('buildRunSummary', () => {
  it('从事件流生成摘要：方案、步骤状态、失败步骤和错误码，不含主机 / 计划 / 报错文本', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rs-'));
    const r = record(dir, '2026-12-01T00-00-00-000Z-ab12', true, { messageWithSecret: true });
    const s = buildRunSummary(eventsOf(r), {
      topology: 'single',
      features: { cdn: true },
      os: { id: 'ubuntu', version: '24.04', arch: 'x86_64', virt: 'kvm' },
    });
    expect(s).toBeDefined();
    expect(s).toMatchObject({
      scheme: { id: 'single-3xui', version: '0.1.0' },
      topology: 'single',
      features: { cdn: true },
      roles: 1,
      ok: false,
      failedStep: 'main:xui/install',
      errorCode: 'E_DOWNLOAD',
      os: { id: 'ubuntu', version: '24.04', arch: 'x86_64', virt: 'kvm' },
    });
    expect(s?.steps.map((x) => [x.key, x.status, x.code])).toEqual([
      ['main:common/init', 'ok', undefined],
      ['main:xui/install', 'failed', 'E_DOWNLOAD'],
    ]);
    expect(s?.runId).toMatch(/^r-[0-9a-f]{20}$/);
    const json = JSON.stringify(s);
    for (const leak of [
      'tokyo-1',
      'my-secret-plan',
      '203.0.113.7',
      'example.com',
      '2026-12-01T00-00',
    ]) {
      expect(json).not.toContain(leak);
    }
  });

  it('runId 稳定（用于服务端去重）但不是原 id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rs-'));
    const r = record(dir, 'run-1', false);
    const events = eventsOf(r);
    expect(buildRunSummary(events)?.runId).toBe(buildRunSummary(events)?.runId);
    expect(buildRunSummary(events)?.runId).not.toContain('run-1');
  });

  describe('步骤失败后恢复', () => {
    const ev = (o: Record<string, unknown>, i: number) =>
      ({ ts: `2026-12-01T00:00:${String(i).padStart(2, '0')}.000Z`, ...o }) as never;
    const base = [
      { type: 'run_start', runId: 'x1', scheme: 'single-3xui', schemeVersion: '0.1.0' },
    ];
    const end = (step: string, status: string, code?: string) => ({
      type: 'step_end',
      step,
      role: 'main',
      status,
      ...(code ? { code } : {}),
    });

    it('失败后同一步骤恢复成功、整体成功：不带 failedStep / errorCode', () => {
      const events = [
        ...base,
        end('a/one', 'failed', 'E_SSH_DISCONNECTED'),
        end('a/one', 'ok'),
        { type: 'run_end', ok: true },
      ].map(ev);
      const s = buildRunSummary(events);
      expect(s?.ok).toBe(true);
      expect(s?.failedStep).toBeUndefined();
      expect(s?.errorCode).toBeUndefined();
    });

    it('前步恢复、后步失败：归因到最终失败的后一步', () => {
      const events = [
        ...base,
        end('a/one', 'failed', 'E_APT_LOCK'),
        end('a/one', 'ok'),
        end('b/two', 'failed', 'E_DOWNLOAD'),
        { type: 'run_end', ok: false },
      ].map(ev);
      const s = buildRunSummary(events);
      expect(s?.ok).toBe(false);
      expect(s?.failedStep).toBe('main:b/two');
      expect(s?.errorCode).toBe('E_DOWNLOAD');
    });
  });

  it('没有 run_end（被中断）或不是运行事件：不生成', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rs-'));
    const r = record(dir, 'run-2', false, { unfinished: true });
    const events = eventsOf(r);
    expect(buildRunSummary(events)).toBeUndefined();
    expect(buildRunSummary([])).toBeUndefined();
  });

  it('多角色计算 roles；拓扑可从方案 id 推出', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rs-'));
    const r = record(dir, 'run-3', false, { hosts: { relay: 'a1', landing: 'b2' } });
    const events = eventsOf(r);
    const s = buildRunSummary(events);
    expect(s?.roles).toBe(2);
    expect(s?.topology).toBe('single');
  });

  it('字段里有疑似敏感内容时丢弃该字段', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rs-'));
    const r = new RunRecorder(dir, 'run-4');
    r.event({
      type: 'run_start',
      scheme: 'single-3xui',
      schemeVersion: '0.1.0',
      host: 'h',
      options: {},
    });
    r.event({ type: 'step_end', step: 'a/b', status: 'failed', code: 'E_x@example.com' });
    r.event({ type: 'run_end', ok: false });
    const s = buildRunSummary(eventsOf(r), { os: { id: '203.0.113.9', version: '24.04' } });
    expect(s?.steps[0]).toEqual({ key: 'a/b', status: 'failed' });
    expect(s?.errorCode).toBeUndefined();
    expect(s?.os).toEqual({ version: '24.04' });
  });

  it('parseEvents 忽略损坏的行', () => {
    expect(parseEvents('{"ts":"t","type":"x"}\n{broken\n\n')).toHaveLength(1);
  });
});

describe('collectRunSummaries', () => {
  it('扫描单机和多主机计划目录，跳过预检和未结束的运行，支持 since 和 lookup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rs-'));
    const single = join(dir, 'deployments', 'tokyo-1', 'single-3xui', 'logs');
    const planDir = join(dir, 'deployments', '_plans', 'my-secret-plan', 'logs');
    mkdirSync(single, { recursive: true });
    record(single, 'a-1', false);
    record(single, 'a-2', true, { unfinished: true });
    record(planDir, 'b-1', true);
    writeFileSync(join(single, 'preflight-x.events.jsonl'), '{"ts":"t","type":"run_start"}\n');
    const seen: Array<string | undefined> = [];
    const all = collectRunSummaries({
      dir,
      lookup: (st) => {
        seen.push(st.plan);
        return { topology: 'relay', features: { cdn: false } };
      },
    });
    expect(all).toHaveLength(2);
    expect(all.every((s) => s.topology === 'relay')).toBe(true);
    expect(seen).toContain('my-secret-plan');
    expect(collectRunSummaries({ dir, since: '2999-01-01T00:00:00.000Z' })).toHaveLength(0);
    expect(collectRunSummaries({ dir: join(dir, 'nope') })).toEqual([]);
  });
});
