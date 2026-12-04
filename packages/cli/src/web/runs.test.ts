import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cloudflareSecretKeys } from '@vps-pilot/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunManager, RunSession, type UiEvent } from './runs.js';
import {
  commandAgent,
  duoPlan,
  FAIL,
  type RunHarness,
  readSse,
  runHarness,
  unoPlan,
  waitFor,
} from './test-helpers.js';

const harnesses: RunHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.client.srv.close();
});

async function harness(agent?: Parameters<typeof runHarness>[0]) {
  const h = await runHarness(agent);
  harnesses.push(h);
  return h;
}

const startRun = async (h: RunHarness, plan: string, action = 'deploy') => {
  const r = await h.client.api('/api/runs', { method: 'POST', json: { plan, action } });
  return r;
};

const events = (h: RunHarness, runId: string): UiEvent[] =>
  h.client.srv.deps.runs.get(runId)?.events ?? [];

describe('运行（两个角色）', () => {
  it('SSE 收到 begin / step_start / step_end / run_end；seq 从 1 连续，id 与 seq 相同；结束后可整体重放', async () => {
    const h = await harness();
    h.env.plans.save(duoPlan());
    const r = await startRun(h, 'duo-plan');
    expect(r.status).toBe(200);
    const { runId } = (await r.json()) as { runId: string };

    const res = await h.client.api(`/api/runs/${runId}/events`);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const { events: evs, ids } = await readSse(res);
    expect(evs.map((e) => e.seq)).toEqual(evs.map((_, i) => i + 1));
    expect(ids).toEqual(evs.map((e) => String(e.seq)));
    const begin = evs.find((e) => e.t === 'begin');
    expect(begin).toMatchObject({ t: 'begin', roles: ['relay', 'landing'], plan: 'duo-plan' });
    const starts = evs.filter((e) => e.t === 'step_start');
    expect(new Set(starts.map((e) => (e as { role?: string }).role))).toEqual(
      new Set(['relay', 'landing']),
    );
    expect(
      evs.filter((e) => e.t === 'step_end').every((e) => (e as { status: string }).status === 'ok'),
    ).toBe(true);
    const end = evs[evs.length - 1];
    expect(end).toMatchObject({ t: 'run_end', ok: true, outputsReady: false });
    // begin 在最前，run_end 在最后且只有一个
    expect(evs.findIndex((e) => e.t === 'begin')).toBeLessThan(
      evs.findIndex((e) => e.t === 'step_start'),
    );
    expect(evs.filter((e) => e.t === 'run_end')).toHaveLength(1);

    // 运行结束后再连：整体重放并以 run_end 结束
    const again = await readSse(await h.client.api(`/api/runs/${runId}/events`));
    expect(again.events).toEqual(evs);

    // Last-Event-ID：只补发之后的事件
    const partial = await readSse(
      await h.client.api(`/api/runs/${runId}/events`, { headers: { 'last-event-id': '3' } }),
    );
    expect(partial.events.map((e) => e.seq)).toEqual(evs.slice(3).map((e) => e.seq));

    // 历史日志可以用同一个 runId 读（运行 id 与编排器的日志文件一致）
    const log = (await (await h.client.api(`/api/runs/${runId}/log`)).json()) as {
      events: { type: string }[];
    };
    expect(log.events.some((e) => e.type === 'run_end')).toBe(true);

    // 状态：运行结束后 activeRun 为 null，计划已部署
    const state = (await (await h.client.api('/api/state')).json()) as {
      activeRun: unknown;
      plans: { status: string }[];
    };
    expect(state.activeRun).toBeNull();
    expect(state.plans[0]?.status).toBe('deployed');
  });

  it('不存在的计划 404；action 非法 400；缺字段 400', async () => {
    const h = await harness();
    expect((await startRun(h, 'none')).status).toBe(404);
    h.env.plans.save(unoPlan());
    expect((await startRun(h, 'solo-plan', 'explode')).status).toBe(400);
    const missing = await h.client.api('/api/runs', { method: 'POST', json: {} });
    expect(missing.status).toBe(400);
  });
});

describe('confirm / 重连 / 中止 / 并发', () => {
  async function pendingRun() {
    const h = await harness(async () => commandAgent('ufw disable'));
    h.env.plans.save(unoPlan());
    h.net.rules['solo/tmod/probe/probe'] = FAIL;
    const { runId } = (await (await startRun(h, 'solo-plan')).json()) as { runId: string };
    await waitFor(() => events(h, runId).some((e) => e.t === 'confirm'));
    return { h, runId };
  }

  it('confirm 暂停运行；重连 SSE 补发（seq 连续不重复）；回答后继续；已回答再回答 409', async () => {
    const { h, runId } = await pendingRun();
    const before = events(h, runId);
    const confirm = before.find((e) => e.t === 'confirm') as Extract<UiEvent, { t: 'confirm' }>;
    expect(confirm.message).toContain('ufw disable');
    expect(h.client.srv.deps.runs.activeRun()?.runId).toBe(runId);

    // 第一次连接：读到 confirm 就断开
    const idx = before.findIndex((e) => e.t === 'confirm') + 1;
    const first = await readSse(await h.client.api(`/api/runs/${runId}/events`), idx);
    expect(first.events.map((e) => e.seq)).toEqual(before.slice(0, idx).map((e) => e.seq));
    // 重连：补发缓冲里的全部事件，包含未回答的 confirm；seq 连续
    const second = await readSse(await h.client.api(`/api/runs/${runId}/events`), before.length);
    expect(second.events.map((e) => e.seq)).toEqual(before.map((e) => e.seq));
    expect(second.events.map((e) => e.seq)).toEqual(second.events.map((_, i) => i + 1));
    expect(second.events.some((e) => e.t === 'confirm')).toBe(true);

    // 此时再开第二个运行 → 409
    const conflict = await startRun(h, 'solo-plan');
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: { code: string } }).error.code).toBe(
      'E_RUN_ACTIVE',
    );
    const st = (await (await h.client.api('/api/state')).json()) as {
      activeRun: { runId: string; plan: string };
      plans: { status: string }[];
    };
    expect(st.activeRun).toEqual({ runId, plan: 'solo-plan' });
    expect(st.plans[0]?.status).toBe('running');

    // 回答
    const reply = await h.client.api(`/api/runs/${runId}/reply`, {
      method: 'POST',
      json: { requestId: confirm.requestId, value: true },
    });
    expect(reply.status).toBe(204);
    const again = await h.client.api(`/api/runs/${runId}/reply`, {
      method: 'POST',
      json: { requestId: confirm.requestId, value: true },
    });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe('E_REQUEST_GONE');
    const ghost = await h.client.api(`/api/runs/${runId}/reply`, {
      method: 'POST',
      json: { requestId: 'nope', value: true },
    });
    expect(ghost.status).toBe(409);

    const done = await readSse(await h.client.api(`/api/runs/${runId}/events`));
    const answeredAt = done.events.findIndex((e) => e.t === 'answered');
    expect(answeredAt).toBeGreaterThan(done.events.findIndex((e) => e.t === 'confirm'));
    expect(done.events.map((e) => e.seq)).toEqual(done.events.map((_, i) => i + 1));
    const end = done.events[done.events.length - 1] as Extract<UiEvent, { t: 'run_end' }>;
    expect(end.t).toBe('run_end');
    expect(end.ok).toBe(false);
    expect(end.failedStep).toBe('tmod/probe/probe');
    expect(end.recoveries?.[0]).toMatchObject({ verdict: 'needs_user' });
    expect(end.userAction).toContain('u');
    // 运行结束后可以开始新的运行
    expect(h.client.srv.deps.runs.activeRun()).toBeUndefined();
  });

  it('中止：待回答的 confirm 作废并推 answered；运行以 run_end ok=false 结束', async () => {
    const { h, runId } = await pendingRun();
    const abort = await h.client.api(`/api/runs/${runId}/abort`, { method: 'POST', json: {} });
    expect(abort.status).toBe(202);
    await waitFor(() => events(h, runId).some((e) => e.t === 'run_end'));
    const evs = events(h, runId);
    const confirm = evs.find((e) => e.t === 'confirm') as Extract<UiEvent, { t: 'confirm' }>;
    expect(
      evs.some(
        (e) => e.t === 'answered' && (e as { requestId: string }).requestId === confirm.requestId,
      ),
    ).toBe(true);
    const end = evs[evs.length - 1] as Extract<UiEvent, { t: 'run_end' }>;
    expect(end).toMatchObject({ t: 'run_end', ok: false });
    // 作废后再回答 → 409
    const late = await h.client.api(`/api/runs/${runId}/reply`, {
      method: 'POST',
      json: { requestId: confirm.requestId, value: true },
    });
    expect(late.status).toBe(409);
    // 对已结束的运行再次 abort 也不报错
    expect(
      (await h.client.api(`/api/runs/${runId}/abort`, { method: 'POST', json: {} })).status,
    ).toBe(202);
    expect((await h.client.api('/api/runs/none/abort', { method: 'POST', json: {} })).status).toBe(
      404,
    );
  });

  it('SSE 周期性发送 : ping 注释行', async () => {
    const { h, runId } = await pendingRun();
    const res = await h.client.api(`/api/runs/${runId}/events`);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let raw = '';
    const start = Date.now();
    while (!raw.includes(': ping') && Date.now() - start < 3000) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += dec.decode(value, { stream: true });
    }
    await reader.cancel();
    expect(raw).toContain(': ping');
    await h.client.api(`/api/runs/${runId}/abort`, { method: 'POST', json: {} });
  });
});

describe('预检失败 / reset / resume', () => {
  it('有必须先解决的问题（主机上已有别的方案）：run_end ok=false 并带原因，不执行部署', async () => {
    const h = await harness();
    h.env.plans.save(unoPlan('blocked'));
    const now = new Date().toISOString();
    h.env.deployments.save({
      version: 2,
      planName: 'solo-other',
      schemeId: 'other',
      schemeVersion: '1',
      hosts: { main: 'solo' },
      inputs: {},
      security: unoPlan().security,
      facts: { main: {} },
      steps: { 'main:other/install-3xui': { status: 'ok', at: now } },
      secretNames: [],
      startedAt: now,
      updatedAt: now,
    });
    const { runId } = (await (await startRun(h, 'blocked')).json()) as { runId: string };
    const { events: evs } = await readSse(await h.client.api(`/api/runs/${runId}/events`));
    const end = evs[evs.length - 1] as Extract<UiEvent, { t: 'run_end' }>;
    expect(end).toMatchObject({ t: 'run_end', ok: false });
    expect(end.message).toContain('不能执行');
    expect(evs.some((e) => e.t === 'warn')).toBe(true);
    expect(h.net.calls.get('solo/uno2/hello')).toBeUndefined();
  });

  it('resume：没有旧记录也能运行；reset：执行还原并清除部署记录', async () => {
    const h = await harness();
    h.env.plans.save(unoPlan());
    const run = async (action: string) => {
      const { runId } = (await (await startRun(h, 'solo-plan', action)).json()) as {
        runId: string;
      };
      const { events: evs } = await readSse(await h.client.api(`/api/runs/${runId}/events`));
      return evs[evs.length - 1] as Extract<UiEvent, { t: 'run_end' }>;
    };
    expect(await run('resume')).toMatchObject({ ok: true });
    expect(h.env.deployments.load('solo', 'uno2')?.completedAt).toBeDefined();
    const reset = await run('reset');
    expect(reset).toMatchObject({ ok: true, outputsReady: false });
    expect(h.env.deployments.load('solo', 'uno2')).toBeNull();
    expect(h.net.calls.get('solo/reset/reset')).toBe(1);
  });

  it('后端异常（计划引用的方案不存在）也以 run_end 结束', async () => {
    const h = await harness();
    h.env.plans.save(unoPlan('bad', { scheme: 'ghost-scheme' }));
    const { runId } = (await (await startRun(h, 'bad')).json()) as { runId: string };
    const { events: evs } = await readSse(await h.client.api(`/api/runs/${runId}/events`));
    expect(evs[evs.length - 1]).toMatchObject({ t: 'run_end', ok: false });
  });
});

describe('RunSession / RunManager', () => {
  it('confirm / ask：回答才 resolve；ask 的回答不进事件缓冲；secret 标记', async () => {
    const s = new RunSession('r1', 'p');
    const c = s.confirm('继续？');
    const a = s.ask('Token', true);
    const [ce, ae] = s.events as [
      Extract<UiEvent, { t: 'confirm' }>,
      Extract<UiEvent, { t: 'ask' }>,
    ];
    expect(ae).toMatchObject({ t: 'ask', secret: true });
    expect(s.reply(ce.requestId, true)).toBe(true);
    expect(s.reply(ae.requestId, 'super-secret-token')).toBe(true);
    expect(await c).toBe(true);
    expect(await a).toBe('super-secret-token');
    expect(JSON.stringify(s.events)).not.toContain('super-secret-token');
    expect(s.reply(ce.requestId, true)).toBe(false);
  });

  it('abort：confirm 返回 false、ask 返回空串，并推 answered；abort 之后的请求直接拒绝', async () => {
    const s = new RunSession('r1', 'p');
    const c = s.confirm('x');
    const a = s.ask('y');
    s.abort();
    expect(await c).toBe(false);
    expect(await a).toBe('');
    expect(s.events.filter((e) => e.t === 'answered')).toHaveLength(2);
    expect(await s.confirm('z')).toBe(false);
    expect(s.controller.signal.aborted).toBe(true);
  });

  it('同时只有一个运行；结束后的缓冲保留到下一次运行开始或 30 分钟', () => {
    let t = 0;
    const m = new RunManager(30 * 60_000, () => t);
    const a = m.create('p1', 'a') as RunSession;
    expect(m.create('p2', 'b')).toBeUndefined();
    a.end({ t: 'run_end', ok: true, outputsReady: false });
    expect(m.activeRun()).toBeUndefined();
    t += 29 * 60_000;
    expect(m.get('a')).toBe(a);
    t += 2 * 60_000;
    expect(m.get('a')).toBeUndefined();

    const c = m.create('p1', 'c') as RunSession;
    c.end({ t: 'run_end', ok: true, outputsReady: false });
    t += 60_000;
    expect(m.get('c')).toBe(c);
    m.create('p1', 'd');
    expect(m.get('c')).toBeUndefined();
  });

  it('end 只推一次 run_end', () => {
    const s = new RunSession('r', 'p');
    s.end({ t: 'run_end', ok: true, outputsReady: false });
    s.end({ t: 'run_end', ok: false, outputsReady: false });
    expect(s.events).toHaveLength(1);
  });
});

describe('run_end 的文本经过本次运行的脱敏器', () => {
  it('步骤错误里带出的 SSH 密码不会出现在 run_end / 事件里', async () => {
    const h = await harness();
    h.env.plans.save(unoPlan());
    h.net.rules['solo/tmod/probe/probe'] = {
      code: 1,
      out: ['::error::E_BOOM::login failed with pw-solo-secret'],
    };
    const { runId } = (await (await startRun(h, 'solo-plan')).json()) as { runId: string };
    const sse = await readSse(await h.client.api(`/api/runs/${runId}/events`));
    const end = sse.events.at(-1) as Extract<UiEvent, { t: 'run_end' }>;
    expect(end.ok).toBe(false);
    expect(sse.raw).not.toContain('pw-solo-secret');
  });
});

describe('预检警告 / 预检中止', () => {
  const warnPlan = () =>
    unoPlan('warnplan', {
      scheme: 'unopre',
      systemState: { solo: 'existing' },
      security: { ...unoPlan().security, sshPort: 2200 },
    });
  const setup = async () => {
    const h = await harness();
    h.env.plans.save(warnPlan());
    h.net.rules['solo/common/probe/probe'] = {
      out: [
        '::fact::inv_ufw=active',
        '::fact::inv_docker=1',
        '::fact::inv_tcp_ports=2200',
        '::fact::os_family=apt',
        '::result::ok',
      ],
    };
    return h;
  };
  const lastEvents = (h: RunHarness, runId: string) => events(h, runId);

  it('warn 级冲突逐条推 warn（带建议）并 confirm；同意后继续部署', async () => {
    const h = await setup();
    const { runId } = (await (await startRun(h, 'warnplan')).json()) as { runId: string };
    await waitFor(() => lastEvents(h, runId).some((e) => e.t === 'confirm'));
    const evs = lastEvents(h, runId);
    const warns = evs.filter((e) => e.t === 'warn') as Extract<UiEvent, { t: 'warn' }>[];
    expect(warns.some((w) => w.message.includes('ufw'))).toBe(true);
    expect(warns.some((w) => w.message.includes('Docker'))).toBe(true);
    expect(warns.some((w) => w.message.includes('建议'))).toBe(true);
    // 还没有真正部署
    expect(h.net.calls.get('solo/unopre/hello')).toBeUndefined();
    const confirm = evs.find((e) => e.t === 'confirm') as Extract<UiEvent, { t: 'confirm' }>;
    expect(confirm.message).toBe('预检发现以上问题，继续执行？');
    await h.client.api(`/api/runs/${runId}/reply`, {
      method: 'POST',
      json: { requestId: confirm.requestId, value: true },
    });
    await waitFor(() => lastEvents(h, runId).some((e) => e.t === 'run_end'));
    const end = lastEvents(h, runId).at(-1) as Extract<UiEvent, { t: 'run_end' }>;
    expect(end).toMatchObject({ ok: true });
    expect(h.net.calls.get('solo/unopre/hello')).toBe(1);
  });

  it('预检的脱敏器包含密钥库里已有的方案密钥；预检本身不生成新密钥', async () => {
    const h = await harness();
    h.env.plans.save(warnPlan());
    await h.env.vault.set('deploy/solo/unopre/tok', 'presecret-token-xyz');
    h.net.rules['solo/common/probe/probe'] = {
      out: ['leak presecret-token-xyz', '::fact::inv_ufw=active', '::result::ok'],
    };
    const { runId } = (await (await startRun(h, 'warnplan')).json()) as { runId: string };
    await waitFor(() => lastEvents(h, runId).some((e) => e.t === 'confirm'));
    const text = JSON.stringify(lastEvents(h, runId));
    expect(text).not.toContain('presecret-token-xyz');
    expect(text).toContain('{{secret:tok}}');
    await h.client.api(`/api/runs/${runId}/abort`, { method: 'POST', json: {} });
  });

  it('拒绝继续：run_end ok=false「已取消」，不部署', async () => {
    const h = await setup();
    const { runId } = (await (await startRun(h, 'warnplan')).json()) as { runId: string };
    await waitFor(() => lastEvents(h, runId).some((e) => e.t === 'confirm'));
    const confirm = lastEvents(h, runId).find((e) => e.t === 'confirm') as Extract<
      UiEvent,
      { t: 'confirm' }
    >;
    await h.client.api(`/api/runs/${runId}/reply`, {
      method: 'POST',
      json: { requestId: confirm.requestId, value: false },
    });
    await waitFor(() => lastEvents(h, runId).some((e) => e.t === 'run_end'));
    expect(lastEvents(h, runId).at(-1)).toMatchObject({
      t: 'run_end',
      ok: false,
      message: '已取消',
    });
    expect(h.net.calls.get('solo/unopre/hello')).toBeUndefined();
  });

  it('预检进行中中止：run_end「已中止」，不部署', async () => {
    const h = await harness();
    h.env.plans.save(warnPlan());
    h.net.rules['solo/common/probe/probe'] = {
      delayMs: 300,
      out: ['::fact::inv_ufw=active', '::result::ok'],
    };
    const { runId } = (await (await startRun(h, 'warnplan')).json()) as { runId: string };
    await waitFor(() => lastEvents(h, runId).some((e) => e.t === 'info'));
    await h.client.api(`/api/runs/${runId}/abort`, { method: 'POST', json: {} });
    await waitFor(() => lastEvents(h, runId).some((e) => e.t === 'run_end'));
    expect(lastEvents(h, runId).at(-1)).toMatchObject({
      t: 'run_end',
      ok: false,
      message: '已中止',
    });
    expect(lastEvents(h, runId).some((e) => e.t === 'confirm')).toBe(false);
    expect(h.net.calls.get('solo/unopre/hello')).toBeUndefined();
  });
});

describe('CDN：Cloudflare API Token 用 secret ask 询问', () => {
  const cdnPlan = () =>
    unoPlan('cdnplan', {
      scheme: 'unocdn',
      features: { cdn: true, relayOwnNode: false },
      cdn: { domain: 'example.com' },
    });
  const TOKEN = 'cf-secret-token-ZZZ-987654321';

  it('回答只进密钥库：不出现在事件缓冲、.log、.events.jsonl', async () => {
    const h = await harness();
    h.env.plans.save(cdnPlan());
    const { runId } = (await (await startRun(h, 'cdnplan')).json()) as { runId: string };
    await waitFor(() => events(h, runId).some((e) => e.t === 'ask'));
    const ask = events(h, runId).find((e) => e.t === 'ask') as Extract<UiEvent, { t: 'ask' }>;
    expect(ask.secret).toBe(true);
    // 回答之前密钥库里没有
    expect(await h.env.vault.get(cloudflareSecretKeys.apiToken)).toBeUndefined();
    const r = await h.client.api(`/api/runs/${runId}/reply`, {
      method: 'POST',
      json: { requestId: ask.requestId, value: TOKEN },
    });
    expect(r.status).toBe(204);
    await waitFor(() => events(h, runId).some((e) => e.t === 'run_end'));
    expect(await h.env.vault.get(cloudflareSecretKeys.apiToken)).toBe(TOKEN);
    expect(JSON.stringify(events(h, runId))).not.toContain(TOKEN);
    const sse = await readSse(await h.client.api(`/api/runs/${runId}/events`));
    expect(sse.raw).not.toContain(TOKEN);
    // 运行目录下的所有日志文件
    const root = join(h.env.dir, 'deployments');
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)],
      );
    const logs = walk(root).filter((f) => f.endsWith('.log') || f.endsWith('.events.jsonl'));
    expect(logs.length).toBeGreaterThan(0);
    for (const f of logs) expect(readFileSync(f, 'utf8')).not.toContain(TOKEN);
  });

  it('回答前中止：run_end「已中止」，密钥库里没有 Token', async () => {
    const h = await harness();
    h.env.plans.save(cdnPlan());
    const { runId } = (await (await startRun(h, 'cdnplan')).json()) as { runId: string };
    await waitFor(() => events(h, runId).some((e) => e.t === 'ask'));
    await h.client.api(`/api/runs/${runId}/abort`, { method: 'POST', json: {} });
    await waitFor(() => events(h, runId).some((e) => e.t === 'run_end'));
    expect(events(h, runId).at(-1)).toMatchObject({ t: 'run_end', ok: false, message: '已中止' });
    expect(await h.env.vault.get(cloudflareSecretKeys.apiToken)).toBeUndefined();
  });
});

describe('SSE：Last-Event-ID / 断开清理', () => {
  it('Last-Event-ID 只补发之后的事件；已结束且已全部收到时直接结束连接', async () => {
    const h = await harness();
    h.env.plans.save(unoPlan());
    const { runId } = (await (await startRun(h, 'solo-plan')).json()) as { runId: string };
    const all = await readSse(await h.client.api(`/api/runs/${runId}/events`));
    expect(all.events.length).toBeGreaterThan(3);
    const n = all.events.length;

    const part = await readSse(
      await h.client.api(`/api/runs/${runId}/events`, { headers: { 'last-event-id': '2' } }),
    );
    expect(part.events.map((e) => e.seq)).toEqual(all.events.slice(2).map((e) => e.seq));
    expect(part.events[0]?.seq).toBe(3);

    // 已经收到最后一个事件：补发为空，连接直接结束（readSse 会一直读到流结束）
    const none = await readSse(
      await h.client.api(`/api/runs/${runId}/events`, { headers: { 'last-event-id': String(n) } }),
    );
    expect(none.events).toEqual([]);
    expect(h.client.srv.deps.runs.get(runId)?.subscriberCount).toBe(0);
  });

  it('客户端断开：退订，ping 定时器清理', async () => {
    const h = await harness(async () => commandAgent('ufw disable'));
    h.env.plans.save(unoPlan());
    h.net.rules['solo/tmod/probe/probe'] = FAIL;
    const { runId } = (await (await startRun(h, 'solo-plan')).json()) as { runId: string };
    await waitFor(() => events(h, runId).some((e) => e.t === 'confirm'));
    const session = h.client.srv.deps.runs.get(runId) as RunSession;
    const res = await h.client.api(`/api/runs/${runId}/events`);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await waitFor(() => session.subscriberCount === 1);
    await reader.cancel();
    await waitFor(() => session.subscriberCount === 0);
    // 断开后不再有写入：再等几个 ping 周期，服务端不应报错，运行也不受影响
    await new Promise((r) => setTimeout(r, 150));
    expect(session.ended).toBe(false);
    await h.client.api(`/api/runs/${runId}/abort`, { method: 'POST', json: {} });
    await session.done;
  });

  it('部署成功后自动同步 Cloudflare 订阅（同步失败仅 warn，不让部署失败）', async () => {
    const h = await harness();
    h.env.plans.save(unoPlan());
    const { SubscriptionStore } = await import('@vps-pilot/core');
    new SubscriptionStore(h.env.dir).save({
      version: 1,
      domain: 'example.com',
      hostname: 'sub.example.com',
      zoneId: 'z1',
      accountId: 'a1',
      kvNamespaceId: 'kv1',
      workerName: 'vps-pilot-sub-1234',
      createdAt: '2026-12-03T00:00:00.000Z',
      published: {},
      devices: [],
    });
    await h.env.vault.set(cloudflareSecretKeys.subscriptionToken, 'sub-tok-secret');
    const origFetch = globalThis.fetch.bind(globalThis);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('api.cloudflare.com')) {
        throw new Error('network unreachable');
      }
      return origFetch(input, init);
    });
    try {
      const { runId } = (await (await startRun(h, 'solo-plan')).json()) as { runId: string };
      const { events: evs } = await readSse(await h.client.api(`/api/runs/${runId}/events`));
      expect(evs.at(-1)).toMatchObject({ t: 'run_end', ok: true });
      const warns = evs.filter((e) => e.t === 'warn').map((e) => String(e.message ?? ''));
      expect(warns.some((m) => m.includes('自动同步 Cloudflare 订阅失败'))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
