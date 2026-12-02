import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTestEnv, startTest, type TestClient } from './test-helpers.js';
import type { WizardStep } from './web-wizard.js';

const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.srv.close();
});

async function start(over: { wizardIdleMs?: number; now?: () => number } = {}) {
  const env = await makeTestEnv();
  env.hosts.upsert({
    id: 'tokyo',
    address: '203.0.113.9',
    sshPort: 22,
    username: 'root',
    auth: 'password',
    createdAt: '',
  });
  const c = await startTest({ env, ...over });
  clients.push(c);
  return c;
}

const post = async (c: TestClient, path: string, json: unknown): Promise<WizardStep> => {
  const r = await c.api(path, { method: 'POST', json });
  expect(r.status).toBe(200);
  return (await r.json()) as WizardStep;
};

/** 默认答案：select 取推荐项 / 第一个可用项，text 取默认值，confirm 取默认值，hostPick 取第一台。 */
function defaultAnswer(step: Extract<WizardStep, { done: false }>): string | boolean {
  const n = step.node;
  switch (n.kind) {
    case 'select':
      return n.initial ?? (n.options.find((o) => !o.disabled)?.value as string);
    case 'text':
      return n.initial ?? 'x';
    case 'confirm':
      return n.initial ?? true;
    case 'hostPick':
      return (n.hosts[0] as { id: string }).id;
  }
}

describe('向导 API', () => {
  it('走到结束：计划已保存，返回总览；每步 node 结构符合契约', async () => {
    const c = await start();
    let step = await post(c, '/api/wizard', { mode: 'ignored' });
    const seen: string[] = [];
    const wid = step.wid;
    for (let i = 0; i < 60 && !step.done; i++) {
      expect(step.wid).toBeTruthy();
      expect(step.progress.asked).toBeGreaterThan(0);
      expect(typeof step.node.question).toBe('string');
      expect(step.node.canBack).toBe(i > 0);
      seen.push(step.node.id);
      step = await post(c, `/api/wizard/${step.wid}/answer`, { value: defaultAnswer(step) });
    }
    expect(step.done).toBe(true);
    if (!step.done) return;
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.some((id) => id.startsWith('host:'))).toBe(true);
    const saved = c.srv.deps.env.plans.load(step.planName);
    expect(saved?.hosts).toBeDefined();
    expect(Object.values(saved?.hosts ?? {})).toContain('tokyo');
    expect(step.overview.hosts.length).toBeGreaterThan(0);
    // 会话在完成后清理
    const again = await c.api(`/api/wizard/${wid}/answer`, {
      method: 'POST',
      json: { value: 'x' },
    });
    expect(again.status).toBe(404);
  });

  it('返回上一步：回到上一个节点，答案可以改；第一步不能返回', async () => {
    const c = await start();
    const s1 = (await post(c, '/api/wizard', {})) as Extract<WizardStep, { done: false }>;
    expect(s1.node.canBack).toBe(false);
    const noBack = await c.api(`/api/wizard/${s1.wid}/answer`, {
      method: 'POST',
      json: { back: true },
    });
    expect(noBack.status).toBe(400);
    const s2 = (await post(c, `/api/wizard/${s1.wid}/answer`, {
      value: defaultAnswer(s1),
    })) as Extract<WizardStep, { done: false }>;
    expect(s2.node.id).not.toBe(s1.node.id);
    expect(s2.node.canBack).toBe(true);
    const back = (await post(c, `/api/wizard/${s1.wid}/answer`, { back: true })) as Extract<
      WizardStep,
      { done: false }
    >;
    expect(back.node.id).toBe(s1.node.id);
    expect(back.progress.asked).toBe(3);
  });

  it('校验失败：notice 带原因并重问同一节点；选禁用项 / 不存在的选项同理', async () => {
    const c = await start();
    let step = (await post(c, '/api/wizard', {})) as Extract<WizardStep, { done: false }>;
    // 走到第一个 text 节点（计划名）或用不存在的选项触发拒绝
    const first = step;
    const bad = (await post(c, `/api/wizard/${first.wid}/answer`, {
      value: '__no_such_option__',
    })) as Extract<WizardStep, { done: false }>;
    expect(bad.done).toBe(false);
    expect(bad.notice).toContain('没有这个选项');
    expect(bad.node.id).toBe(first.node.id);
    // 之后的下一次问题不再带旧 notice
    step = (await post(c, `/api/wizard/${first.wid}/answer`, {
      value: defaultAnswer(bad),
    })) as Extract<WizardStep, { done: false }>;
    expect(step.notice).toBeUndefined();
    // text 节点校验失败
    for (let i = 0; i < 60 && step.node.kind !== 'text'; i++) {
      step = (await post(c, `/api/wizard/${step.wid}/answer`, {
        value: defaultAnswer(step),
      })) as Extract<WizardStep, { done: false }>;
    }
    if (step.node.kind === 'text') {
      const id = step.node.id;
      const rejected = (await post(c, `/api/wizard/${step.wid}/answer`, {
        value: 'Bad Value With Spaces!',
      })) as Extract<WizardStep, { done: false }>;
      if (rejected.notice) {
        expect(rejected.node.id).toBe(id);
        expect(rejected.node.kind).toBe('text');
      }
    }
  });

  it('hostPick：回答时重新读主机列表（前端刚添加的主机可以直接选）；不存在的主机 → notice', async () => {
    const c = await start();
    let step = await post(c, '/api/wizard', {});
    for (let i = 0; i < 60 && !step.done && step.node.kind !== 'hostPick'; i++) {
      step = await post(c, `/api/wizard/${step.wid}/answer`, { value: defaultAnswer(step) });
    }
    expect(step.done).toBe(false);
    if (step.done || step.node.kind !== 'hostPick') throw new Error('没有走到 hostPick');
    expect(step.node.hosts.map((h) => h.id)).toEqual(['tokyo']);
    // 选一台不存在的主机：拒绝并重问
    const miss = (await post(c, `/api/wizard/${step.wid}/answer`, { value: 'ghost' })) as Extract<
      WizardStep,
      { done: false }
    >;
    expect(miss.notice).toContain('找不到这台主机');
    expect(miss.node.kind).toBe('hostPick');
    // 现场添加主机后直接用它回答
    c.srv.deps.env.hosts.upsert({
      id: 'fresh',
      address: '203.0.113.50',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    });
    const next = await post(c, `/api/wizard/${miss.wid}/answer`, { value: 'fresh' });
    expect(
      next.done === false && next.node.kind === 'hostPick' && next.node.id === miss.node.id,
    ).toBe(false);
  });

  it('取消：DELETE 204，之后回答 404；缺 value 400；30 分钟无操作自动丢弃', async () => {
    let t = 1_000_000;
    const c = await start({ now: () => t, wizardIdleMs: 30 * 60_000 });
    const s = await post(c, '/api/wizard', {});
    expect((await c.api(`/api/wizard/${s.wid}/answer`, { method: 'POST', json: {} })).status).toBe(
      400,
    );
    expect((await c.api(`/api/wizard/${s.wid}`, { method: 'DELETE' })).status).toBe(204);
    expect(
      (await c.api(`/api/wizard/${s.wid}/answer`, { method: 'POST', json: { value: 'x' } })).status,
    ).toBe(404);

    const s2 = await post(c, '/api/wizard', {});
    t += 29 * 60_000;
    // 29 分钟时还在，并刷新活跃时间
    const ok = await c.api(`/api/wizard/${s2.wid}/answer`, {
      method: 'POST',
      json: { back: true },
    });
    expect(ok.status).toBe(400); // 第一步不能返回，但会话还在（不是 404）
    t += 31 * 60_000;
    const gone = await c.api(`/api/wizard/${s2.wid}/answer`, {
      method: 'POST',
      json: { value: 'x' },
    });
    expect(gone.status).toBe(404);
  });
});

type Open = Extract<WizardStep, { done: false }>;

describe('向导的边界情况（不能 500，不能让会话作废）', () => {
  async function walkTo(c: TestClient, nodeId: string): Promise<Open> {
    let step = (await post(c, '/api/wizard', {})) as WizardStep;
    for (let i = 0; i < 60; i++) {
      if (step.done) throw new Error('向导提前结束');
      if (step.node.id === nodeId) return step;
      step = await post(c, `/api/wizard/${step.wid}/answer`, { value: defaultAnswer(step) });
    }
    throw new Error('没走到目标节点');
  }

  it('回答带的 nodeId 与当前问题不一致 → 409 E_WIZARD_STALE，会话保留；一致则正常', async () => {
    const c = await start();
    const s1 = (await post(c, '/api/wizard', {})) as Open;
    const stale = await c.api(`/api/wizard/${s1.wid}/answer`, {
      method: 'POST',
      json: { value: 'relay', nodeId: 'not-this-node' },
    });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: { code: string } }).error.code).toBe('E_WIZARD_STALE');
    const ok = (await post(c, `/api/wizard/${s1.wid}/answer`, {
      value: 'single',
      nodeId: s1.node.id,
    })) as Open;
    expect(ok.node.id).not.toBe(s1.node.id);
    // back 也检查 nodeId
    const staleBack = await c.api(`/api/wizard/${s1.wid}/answer`, {
      method: 'POST',
      json: { back: true, nodeId: s1.node.id },
    });
    expect(staleBack.status).toBe(409);
  });

  it('hostPick 选了本计划其他角色已占用的主机 → notice 并重问，不是 500', async () => {
    const c = await start();
    // 选“两台”后的第一个问题就是第一个角色的 hostPick
    const s0 = (await post(c, '/api/wizard', {})) as Open;
    const step = (await post(c, `/api/wizard/${s0.wid}/answer`, { value: 'relay' })) as Open;
    expect(step.node.kind).toBe('hostPick');
    // 选中转机之后问“几台落地机”，再逐台选主机
    const relay = (await post(c, `/api/wizard/${step.wid}/answer`, { value: 'tokyo' })) as Open;
    expect(relay.node.id).toContain('exitCount');
    const second = (await post(c, `/api/wizard/${relay.wid}/answer`, { value: '1' })) as Open;
    expect(second.node.kind).toBe('hostPick');
    const dup = await c.api(`/api/wizard/${step.wid}/answer`, {
      method: 'POST',
      json: { value: 'tokyo', nodeId: second.node.id },
    });
    expect(dup.status).toBe(200);
    const body = (await dup.json()) as Open;
    expect(body.notice).toContain('已经被本计划');
    expect(body.node.id).toBe(second.node.id);
  });

  it('计划名在向导期间被占用 → notice 重问（不覆盖、不 500）', async () => {
    const c = await start();
    const nameStep = await walkTo(c, 'name');
    if (nameStep.node.kind !== 'text') throw new Error('name 应为 text');
    const taken = nameStep.node.initial as string;
    const env = c.srv.deps.env;
    mkdirSync(join(env.dir, 'plans'), { recursive: true });
    writeFileSync(env.plans.path(taken), 'occupied: true\n');
    const r = await c.api(`/api/wizard/${nameStep.wid}/answer`, {
      method: 'POST',
      json: { value: taken, nodeId: 'name' },
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as Open;
    expect(body.notice).toContain('已存在同名计划');
    expect(body.node.id).toBe('name');
  });

  it('没有可选方案 → 409 E_NO_SCHEME，不留会话', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'vp-empty-pb-'));
    mkdirSync(join(empty, 'schemes'));
    const env = await makeTestEnv();
    const c = await startTest({ env, playbooksRoot: empty });
    clients.push(c);
    const r = await c.api('/api/wizard', { method: 'POST', json: {} });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('E_NO_SCHEME');
    expect(c.srv.deps.wizards.size).toBe(0);
  });
});
