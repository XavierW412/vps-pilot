import { describe, expect, it } from 'vitest';
import type { UiEvent, UiEventBody } from '../types.js';
import {
  answerPending,
  answerRequest,
  applyEvent,
  initialRunState,
  RunStore,
  reduceEvents,
} from './run.js';

const base: UiEventBody[] = [
  { t: 'begin', roles: ['relay', 'landing'], plan: 'home' },
  { t: 'step_start', role: 'relay', step: 'base', title: '准备环境', index: 1, total: 2 },
  { t: 'step_log', role: 'relay', step: 'base', line: 'apt update' },
  { t: 'step_start', role: 'landing', step: 'base', title: '准备环境', index: 1, total: 1 },
  { t: 'step_end', role: 'relay', step: 'base', status: 'ok' },
  { t: 'step_end', role: 'landing', step: 'base', status: 'skipped' },
  { t: 'info', message: '全局提示' },
  { t: 'warn', role: 'relay', message: '角色提示' },
  { t: 'step_start', role: 'relay', step: 'ssh', title: '加固 SSH', index: 2, total: 2 },
  { t: 'confirm', requestId: 'r1', message: '继续吗？' },
];

/** 给事件依次编上 seq（从 1 开始）。 */
const S = (l: UiEventBody[]): UiEvent[] => l.map((e, i) => ({ ...e, seq: i + 1 }) as UiEvent);
const events = S(base);
const run = (l: UiEventBody[]) => reduceEvents(S(l));

describe('reduceEvents', () => {
  it('按角色分栏记录步骤状态与日志', () => {
    const s = run(base);
    expect(s.plan).toBe('home');
    expect(s.roles).toEqual(['relay', 'landing']);
    expect(s.lanes.relay?.steps.map((x) => [x.key, x.status])).toEqual([
      ['base', 'ok'],
      ['ssh', 'running'],
    ]);
    expect(s.lanes.relay?.steps[0]?.log).toEqual(['apt update']);
    expect(s.lanes.landing?.steps[0]?.status).toBe('skipped');
    expect(s.notices).toEqual([{ level: 'info', message: '全局提示' }]);
    expect(s.lanes.relay?.notices).toEqual([{ level: 'warn', message: '角色提示' }]);
  });

  it('无 role 的事件进入全局栏', () => {
    const s = run([
      { t: 'begin', roles: [], plan: 'p' },
      { t: 'step_start', step: 'a', title: 'A', index: 1, total: 1 },
    ]);
    expect(s.roles).toEqual(['']);
    expect(s.lanes['']?.steps).toHaveLength(1);
  });

  it('不修改传入的状态', () => {
    const s0 = initialRunState();
    applyEvent(s0, { t: 'begin', roles: ['a'], plan: 'p', seq: 1 });
    expect(s0.roles).toEqual([]);
  });

  it('步骤失败后重试：同一步骤复用并计数', () => {
    const s = run([
      { t: 'begin', roles: ['m'], plan: 'p' },
      { t: 'step_start', role: 'm', step: 'x', title: 'X', index: 1, total: 1 },
      { t: 'step_end', role: 'm', step: 'x', status: 'failed', code: 'E_X', message: '坏了' },
      { t: 'agent', role: 'm', kind: 'command', detail: 'ls' },
      { t: 'step_start', role: 'm', step: 'x', title: 'X', index: 1, total: 1 },
      { t: 'step_end', role: 'm', step: 'x', status: 'ok' },
    ]);
    const step = s.lanes.m?.steps[0];
    expect(s.lanes.m?.steps).toHaveLength(1);
    expect(step?.attempts).toBe(2);
    expect(step?.status).toBe('ok');
    expect(step?.message).toBeUndefined();
    expect(s.lanes.m?.agent).toEqual([{ kind: 'command', detail: 'ls' }]);
  });

  it('多出口 forEach 同名步骤：同一 relay 角色下两个不同出口独立建项，各自保留状态、日志与 warnings', () => {
    const s = run([
      { t: 'begin', roles: ['relay', 'landing:racknerd', 'landing:lisa'], plan: 'multi' },
      {
        t: 'step_start',
        role: 'relay',
        step: 'landing:racknerd:relay-landing/client-probe-direct',
        title: '从本机直连验证落地机的节点端口（失败只警告） · racknerd',
        index: 1,
        total: 2,
      },
      {
        t: 'step_log',
        role: 'relay',
        step: 'landing:racknerd:relay-landing/client-probe-direct',
        line: 'probe racknerd',
      },
      {
        t: 'step_end',
        role: 'relay',
        step: 'landing:racknerd:relay-landing/client-probe-direct',
        status: 'ok',
        warnings: ['racknerd 直连不通'],
      },
      {
        t: 'step_start',
        role: 'relay',
        step: 'landing:lisa:relay-landing/client-probe-direct',
        title: '从本机直连验证落地机的节点端口（失败只警告） · lisa',
        index: 2,
        total: 2,
      },
      {
        t: 'step_log',
        role: 'relay',
        step: 'landing:lisa:relay-landing/client-probe-direct',
        line: 'probe lisa',
      },
      {
        t: 'step_end',
        role: 'relay',
        step: 'landing:lisa:relay-landing/client-probe-direct',
        status: 'failed',
        code: 'E_PROBE',
        message: 'lisa 探测失败',
        warnings: ['lisa 告警'],
      },
    ]);
    const steps = s.lanes.relay?.steps ?? [];
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({
      key: 'landing:racknerd:relay-landing/client-probe-direct',
      title: '从本机直连验证落地机的节点端口（失败只警告） · racknerd',
      status: 'ok',
      attempts: 1,
      log: ['probe racknerd'],
      warnings: ['racknerd 直连不通'],
    });
    expect(steps[1]).toMatchObject({
      key: 'landing:lisa:relay-landing/client-probe-direct',
      title: '从本机直连验证落地机的节点端口（失败只警告） · lisa',
      status: 'failed',
      code: 'E_PROBE',
      message: 'lisa 探测失败',
      attempts: 1,
      log: ['probe lisa'],
      warnings: ['lisa 告警'],
    });
  });

  it('run_end 汇总结果并清空待回答请求', () => {
    const s = run([
      ...base,
      { t: 'incident', role: 'relay', id: 'i1', resolved: false, category: 'environment' },
      {
        t: 'run_end',
        ok: false,
        message: '失败',
        failedRole: 'relay',
        failedStep: 'ssh',
        userAction: '去放行端口',
        recoveries: [{ role: 'relay', step: 'ssh', verdict: 'needs_user', summary: 'x' }],
        outputsReady: false,
      },
    ]);
    expect(s.pending).toEqual([]);
    expect(s.incidents).toHaveLength(1);
    expect(s.result).toMatchObject({
      ok: false,
      failedRole: 'relay',
      failedStep: 'ssh',
      userAction: '去放行端口',
      outputsReady: false,
    });
    expect(s.result?.recoveries).toHaveLength(1);
  });
});

describe('待回答请求', () => {
  it('confirm 出现后在待回答列表，回答后移除', () => {
    const s = run(base);
    expect(s.pending).toEqual([{ kind: 'confirm', requestId: 'r1', message: '继续吗？' }]);
    expect(answerPending(s, 'r1').pending).toEqual([]);
    expect(answerPending(s, 'nope')).toBe(s);
  });

  it('同一 requestId 不重复入列', () => {
    const s = run([
      ...base,
      { t: 'confirm', requestId: 'r1', message: '继续吗？' },
      { t: 'ask', requestId: 'r2', question: '输入？' },
    ]);
    expect(s.pending.map((p) => p.requestId)).toEqual(['r1', 'r2']);
  });
});

describe('answered 事件', () => {
  it('回放含 answered 时不再弹窗', () => {
    const s = run([...base, { t: 'answered', requestId: 'r1' }]);
    expect(s.pending).toEqual([]);
    const live = run(base);
    expect(live.pending).toHaveLength(1);
  });
});

describe('RunStore 重连重放（按 seq 去重）', () => {
  it('重连后整体重放：重复事件被丢弃，不重复计入', () => {
    const store = new RunStore();
    for (const e of events) store.push(e);
    const first = store.state;
    for (const e of events) store.push(e);
    expect(store.state).toEqual(first);
    expect(store.state.lanes.relay?.steps[0]?.log).toEqual(['apt update']);
    expect(store.state.eventCount).toBe(events.length);
    expect(store.state.lastSeq).toBe(events.length);
  });

  it('按 Last-Event-ID 增量补发：只处理新事件', () => {
    const store = new RunStore();
    for (const e of events.slice(0, 5)) store.push(e);
    for (const e of events.slice(4)) store.push(e);
    expect(store.state.eventCount).toBe(events.length);
    expect(store.state.lanes.relay?.steps.map((x) => x.status)).toEqual(['ok', 'running']);
  });

  it('本页已回答的请求即使 confirm 事件晚到也不再弹窗', () => {
    const store = new RunStore();
    for (const e of events.slice(0, 9)) store.push(e);
    store.markAnswered('r1');
    store.push(events[9] as UiEvent);
    expect(store.state.pending).toEqual([]);
  });

  it('订阅者收到每次变化', () => {
    const store = new RunStore();
    const seen: number[] = [];
    const off = store.subscribe((s) => seen.push(s.eventCount));
    store.push(events[0] as UiEvent);
    store.reset();
    off();
    store.push(events[1] as UiEvent);
    expect(seen).toEqual([1, 0]);
  });
});

describe('answerRequest', () => {
  const toError = (e: unknown) => e as { code: string; message: string };
  const pendingStore = () => {
    const store = new RunStore();
    for (const e of events) store.push(e);
    return store;
  };

  it('成功后移除待回答请求', async () => {
    const store = pendingStore();
    expect(await answerRequest(store, async () => undefined, 'r1', toError)).toBeUndefined();
    expect(store.state.pending).toEqual([]);
  });

  it('E_REQUEST_GONE 静默移除', async () => {
    const store = pendingStore();
    const send = async () => {
      throw { code: 'E_REQUEST_GONE', message: '已回答' };
    };
    expect(await answerRequest(store, send, 'r1', toError)).toBeUndefined();
    expect(store.state.pending).toEqual([]);
  });

  it('其他错误保留弹窗并返回错误文案', async () => {
    const store = pendingStore();
    const send = async () => {
      throw { code: 'E_NETWORK', message: '无法连接' };
    };
    expect(await answerRequest(store, send, 'r1', toError)).toBe('无法连接');
    expect(store.state.pending).toHaveLength(1);
  });
});

describe('ask 的 secret 标记', () => {
  it('secret ask 进入待回答列表时保留 secret（运行页用密码框）', () => {
    const s = reduceEvents([
      { seq: 1, t: 'begin', roles: [], plan: 'p' },
      { seq: 2, t: 'ask', requestId: 'r1', question: 'Cloudflare API Token', secret: true },
    ]);
    expect(s.pending).toEqual([
      { kind: 'ask', requestId: 'r1', question: 'Cloudflare API Token', secret: true },
    ]);
  });
});

describe('步骤状态与还原结果（与 core / CLI 一致）', () => {
  it('statusLabel 照 CLI 的 STATUS_TEXT', async () => {
    const { statusLabel } = await import('./run.js');
    expect(statusLabel('ok')).toBe('完成');
    expect(statusLabel('satisfied')).toBe('已满足，跳过');
    expect(statusLabel('not_applicable')).toBe('不适用，跳过');
    expect(statusLabel('skipped')).toBe('未启用');
    expect(statusLabel('failed')).toBe('失败');
    expect(statusLabel('running')).toBe('进行中');
  });

  it('reset 运行：mode 从 begin / run_end 带到结果，标题是还原完成 / 还原失败', async () => {
    const { resultTitle } = await import('./run.js');
    const s = run([
      { t: 'begin', roles: [], plan: 'home', mode: 'reset' },
      { t: 'run_end', mode: 'reset', ok: true, outputsReady: false },
    ]);
    expect(s.mode).toBe('reset');
    expect(s.result?.mode).toBe('reset');
    expect(resultTitle(s.result?.mode, true)).toBe('还原完成');
    expect(resultTitle('reset', false)).toBe('还原失败');
    expect(resultTitle('deploy', true)).toBe('部署成功');
    expect(resultTitle(undefined, false)).toBe('部署失败');
  });
});
