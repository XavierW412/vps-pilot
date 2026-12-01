import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validatePlan } from '../plan/validate.js';
import { listSchemes, loadScheme } from '../playbook/loader.js';
import { type HostRecord, HostStore } from '../store/hosts.js';
import { runWizard, type WizardIO } from './runner.js';
import {
  buildTree,
  type Draft,
  defaultPlanName,
  newDraft,
  suggestSshPort,
  type WizardContext,
  type WizardNode,
} from './tree.js';

const single = loadScheme('single-3xui');
const reset = loadScheme('reset');

function makeHosts(): { store: HostStore; records: HostRecord[] } {
  const store = new HostStore(mkdtempSync(join(tmpdir(), 'vp-wiz-')));
  const records: HostRecord[] = ['h1', 'h2'].map((id) => ({
    id,
    address: `${id}.example.com`,
    sshPort: 22,
    username: 'root',
    auth: 'password',
    createdAt: '2026-01-01T00:00:00Z',
  }));
  for (const r of records) store.upsert(r);
  return { store, records };
}

function ctxOf(over: Partial<WizardContext> = {}): WizardContext {
  return {
    schemes: [single, reset],
    hosts: makeHosts().records,
    hasProvider: true,
    existingPlanNames: [],
    ...over,
  };
}

type Answer = { value: string | boolean } | { back: true };

/** 按“选择序号”回放的 IO，同时记录每次提问的备选数量，用于穷举。 */
function replayIo(prefix: number[], log: Array<{ node: string; n: number }>): WizardIO {
  let k = 0;
  return {
    async ask(node, draft, ctx): Promise<Answer> {
      const pick = prefix[k] ?? 0;
      k++;
      switch (node.kind) {
        case 'select': {
          const opts = node.options(draft, ctx).filter((o) => !o.disabled);
          log.push({ node: node.id, n: opts.length });
          return { value: (opts[pick] as { value: string }).value };
        }
        case 'confirm':
          log.push({ node: node.id, n: 2 });
          return {
            value:
              pick === 0
                ? (node.initial?.(draft, ctx) ?? true)
                : !(node.initial?.(draft, ctx) ?? true),
          };
        case 'hostPick':
          log.push({ node: node.id, n: ctx.hosts.length });
          return { value: (ctx.hosts[pick] as HostRecord).id };
        case 'text':
          log.push({ node: node.id, n: 1 });
          return { value: node.initial?.(draft, ctx) ?? '' };
      }
    },
  };
}

describe('向导：枚举所有路径', () => {
  it('每条路径生成的计划都通过 validatePlan，且覆盖推荐路径与各种安全组合', async () => {
    const { store, records } = makeHosts();
    const ctx = ctxOf({ hosts: records });
    const tree = buildTree(ctx);
    const pending: number[][] = [[]];
    const seen = {
      recommended: 0,
      custom: new Set<string>(),
      states: new Set<string>(),
      agent: new Set<boolean>(),
    };
    let paths = 0;
    while (pending.length) {
      const prefix = pending.pop() as number[];
      const log: Array<{ node: string; n: number }> = [];
      const plan = await runWizard(tree, replayIo(prefix, log), ctx);
      paths++;
      expect(validatePlan(plan, single, store)).toEqual([]);
      const mode = log.some((l) => l.node === 'security:firewall') ? 'custom' : 'recommended';
      if (mode === 'recommended') seen.recommended++;
      else {
        const s = plan.security;
        seen.custom.add(`${s.sshKeyLogin}/${s.disablePassword}/${s.fail2ban}/${s.firewall}`);
      }
      seen.states.add(plan.systemState[plan.hosts.main as string] as string);
      seen.agent.add(plan.options.agent);
      for (let k = prefix.length; k < log.length; k++) {
        for (let alt = 1; alt < (log[k] as { n: number }).n; alt++) {
          pending.push([...prefix, ...Array(k - prefix.length).fill(0), alt]);
        }
      }
    }
    expect(paths).toBeGreaterThan(100);
    expect(seen.recommended).toBeGreaterThan(0);
    // 自定义：无密钥 1×fail2ban 2×firewall 2 = 4；有密钥 disablePassword 2×2×2 = 8
    expect(seen.custom.size).toBe(12);
    expect([...seen.states].sort()).toEqual(['existing', 'fresh']);
    expect(seen.agent.size).toBe(2);
  });

  it('推荐路径：推荐安全配置、默认输入、默认计划名', async () => {
    const ctx = ctxOf();
    const plan = await runWizard(buildTree(ctx), replayIo([], []), ctx);
    expect(plan.name).toBe('h1-single-3xui');
    expect(plan.scheme).toBe('single-3xui');
    expect(plan.security).toEqual({
      sshKeyLogin: true,
      disablePassword: true,
      sshPort: plan.security.sshPort,
      fail2ban: true,
      firewall: false,
    });
    expect(plan.security.sshPort).toBeGreaterThanOrEqual(10000);
    expect(plan.security.sshPort).toBeLessThanOrEqual(19999);
    expect(plan.systemState).toEqual({ h1: 'fresh' });
    expect(plan.inputs.inboundPort).toBe('443');
  });

  it('推荐配置的 hint 显示实际端口；自定义的端口默认值是同一个端口，可改为 22', () => {
    const ctx = ctxOf();
    const tree = buildTree(ctx);
    const draft = newDraft();
    const port = draft.suggestedSshPort;
    const mode = tree.find((n) => n.id === 'securityMode');
    const opts = mode?.kind === 'select' ? mode.options(draft, ctx) : [];
    expect(opts[0]?.hint).toContain(String(port));
    const portNode = tree.find((n) => n.id === 'security:sshPort');
    expect(portNode?.kind).toBe('text');
    if (portNode?.kind === 'text') {
      expect(portNode.initial?.(draft, ctx)).toBe(String(port));
      expect(portNode.validate?.('22', draft, ctx)).toBeUndefined();
      portNode.apply(draft, '22');
      expect(draft.security.sshPort).toBe(22);
    }
  });

  it('自定义安全：改端口 + 不要密钥登录时的联动', async () => {
    const ctx = ctxOf();
    const answers: Record<string, string | boolean> = {
      securityMode: 'custom',
      'security:sshPort': '2222',
      'security:disablePassword': false,
    };
    const io: WizardIO = {
      async ask(node, draft, c) {
        if (node.id in answers) return { value: answers[node.id] as string | boolean };
        return replayIo([], []).ask(node, draft, c);
      },
    };
    const plan = await runWizard(buildTree(ctx), io, ctx);
    expect(plan.security).toMatchObject({
      sshPort: 2222,
      disablePassword: false,
      sshKeyLogin: true,
    });

    answers['security:sshKeyLogin'] = false;
    const asked: string[] = [];
    const io2: WizardIO = {
      async ask(node, draft, c) {
        asked.push(node.id);
        if (node.id in answers) return { value: answers[node.id] as string | boolean };
        return replayIo([], []).ask(node, draft, c);
      },
    };
    const plan2 = await runWizard(buildTree(ctx), io2, ctx);
    expect(asked).not.toContain('security:sshPort');
    expect(asked).not.toContain('security:disablePassword');
    expect(plan2.security).toMatchObject({
      sshKeyLogin: false,
      disablePassword: false,
      sshPort: 22,
    });
  });

  it('只有一个可用方案时不问方案；有多个时才问', async () => {
    const asked: string[] = [];
    const io: WizardIO = {
      async ask(node, draft, c) {
        asked.push(node.id);
        return replayIo([], []).ask(node, draft, c);
      },
    };
    const ctx = ctxOf();
    await runWizard(buildTree(ctx), io, ctx);
    expect(asked).not.toContain('scheme');

    const other = { ...single, def: { ...single.def, id: 'other-scheme', title: '另一个' } };
    asked.length = 0;
    const ctx2 = ctxOf({ schemes: [single, other, reset] });
    const plan = await runWizard(buildTree(ctx2), io, ctx2);
    expect(asked).toContain('scheme');
    expect(plan.scheme).toBe('single-3xui');
  });

  it('没有模型供应商时 agent 的“是”被禁用，默认否', () => {
    const ctx = ctxOf({ hasProvider: false });
    const node = buildTree(ctx).find((n) => n.id === 'agent') as Extract<
      WizardNode,
      { kind: 'select' }
    >;
    const opts = node.options({} as Draft, ctx);
    expect(opts.find((o) => o.value === 'true')?.disabled).toContain('供应商');
    expect(opts.find((o) => o.recommended)?.value).toBe('false');
  });

  it('带建议值的输入：选“自己填写…”后追问文本', async () => {
    const ctx = ctxOf();
    const io: WizardIO = {
      async ask(node, draft, c) {
        if (node.id === 'input:single-3xui:realityTarget') return { value: '__custom__' };
        if (node.id === 'input:single-3xui:realityTarget:custom') return { value: 'example.org' };
        return replayIo([], []).ask(node, draft, c);
      },
    };
    const plan = await runWizard(buildTree(ctx), io, ctx);
    expect(plan.inputs.realityTarget).toBe('example.org');
  });
});

describe('向导：SSH 端口默认值', () => {
  const draftFor = (): Draft => ({
    ...newDraft(),
    scheme: 'single-3xui',
    hosts: { main: 'h1' },
    inputs: { inboundPort: '443' },
  });

  it('主机记录端口 ≠ 22：沿用；推荐配置落到该端口', async () => {
    const records = makeHosts().records.map((r) => ({ ...r, sshPort: 12345 }));
    const ctx = ctxOf({ hosts: records });
    expect(suggestSshPort(draftFor(), ctx)).toEqual({ port: 12345, random: false });
    const plan = await runWizard(buildTree(ctx), replayIo([], []), ctx);
    expect(plan.security.sshPort).toBe(12345);
  });

  it('主机记录是 22 但有上次部署状态：沿用上次端口', () => {
    const ctx = ctxOf({ previousSshPort: () => 14567 });
    expect(suggestSshPort(draftFor(), ctx).port).toBe(14567);
  });

  it('都没有：随机端口，避开节点端口', () => {
    const ctx = ctxOf();
    const d = draftFor();
    const s = suggestSshPort(d, ctx);
    expect(s.random).toBe(true);
    expect(s.port).toBe(d.suggestedSshPort);
    const d2 = { ...d, suggestedSshPort: 10000, inputs: { inboundPort: '10000' } };
    expect(suggestSshPort(d2, ctx).port).toBe(10001);
  });

  it('自定义的 sshPort 节点拒绝与节点端口相同的值', () => {
    const ctx = ctxOf();
    const node = buildTree(ctx).find((n) => n.id === 'security:sshPort');
    expect(node?.kind === 'text' && node.validate?.('443', draftFor(), ctx)).toMatch(/节点端口/);
    expect(node?.kind === 'text' && node.validate?.('22', draftFor(), ctx)).toBeUndefined();
  });
});

describe('向导：返回上一步', () => {
  it('退回后重选推荐配置，端口不变', async () => {
    const ctx = ctxOf();
    let backs = 0;
    const ports: number[] = [];
    const io: WizardIO = {
      async ask(node, draft, c) {
        if (node.id === 'securityMode') {
          ports.push(draft.suggestedSshPort);
        }
        if (node.id === 'agent' && backs === 0) {
          backs++;
          return { back: true };
        }
        return replayIo([], []).ask(node, draft, c);
      },
    };
    const plan = await runWizard(buildTree(ctx), io, ctx);
    expect(ports).toHaveLength(2);
    expect(new Set(ports).size).toBe(1);
    expect(plan.security.sshPort).toBe(ports[0]);
  });

  it('后退后草稿恢复，重新回答走另一分支', async () => {
    const ctx = ctxOf();
    const asked: string[] = [];
    let backed = false;
    const io: WizardIO = {
      async ask(node, draft, c) {
        asked.push(node.id);
        if (node.id === 'securityMode' && !backed) return { value: 'custom' };
        if (node.id === 'security:disablePassword' && !backed) {
          // 先把它改成 false，然后退回；草稿里不应残留
          return { value: false };
        }
        if (node.id === 'security:sshPort' && !backed) {
          backed = true;
          return { back: true };
        }
        if (backed && node.id === 'security:disablePassword') {
          // 退回后应该重新问这一步，草稿里的值是退回前的状态
          expect(draft.security.disablePassword).toBe(true);
          return { value: true };
        }
        if (backed && node.id === 'securityMode') {
          // 再退一步到安全模式：草稿里没有 custom 的痕迹
          return { value: 'recommended' };
        }
        return replayIo([], []).ask(node, draft, c);
      },
    };
    const plan = await runWizard(buildTree(ctx), io, ctx);
    expect(plan.security.disablePassword).toBe(true);
    // 退回后重新问了 disablePassword，并继续往下
    const idx = asked.indexOf('security:sshPort');
    expect(asked.slice(idx + 1, idx + 2)).toEqual(['security:disablePassword']);
  });

  it('退回到更早的节点后，草稿恢复为当时的快照，改选后走另一分支', async () => {
    const ctx = ctxOf();
    let backs = 0;
    const asked: string[] = [];
    const io2: WizardIO = {
      async ask(node, draft, c) {
        asked.push(node.id);
        if (node.id === 'securityMode') {
          if (backs === 0) return { value: 'custom' };
          // 退回后：草稿恢复为选择前
          expect(draft.securityMode).toBeUndefined();
          return { value: 'recommended' };
        }
        if (node.id === 'security:sshKeyLogin' && backs === 0) {
          backs++;
          return { back: true };
        }
        return replayIo([], []).ask(node, draft, c);
      },
    };
    const plan = await runWizard(buildTree(ctx), io2, ctx);
    expect(plan.security.disablePassword).toBe(true);
    expect(asked.filter((n) => n === 'securityMode')).toHaveLength(2);
    expect(asked).not.toContain('security:firewall');
  });
});

describe('向导：拒绝不合法的回答', () => {
  it('选了禁用选项：notify 并重问', async () => {
    const ctx = ctxOf();
    const notes: string[] = [];
    let first = true;
    const io: WizardIO = {
      async ask(node, draft, c) {
        if (node.id === 'topology' && first) {
          first = false;
          return { value: 'relay-landing' };
        }
        return replayIo([], []).ask(node, draft, c);
      },
      notify: (m) => notes.push(m),
    };
    const plan = await runWizard(buildTree(ctx), io, ctx);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('M3 提供');
    expect(plan.scheme).toBe('single-3xui');
  });

  it('文本校验失败：重问；已存在的计划名被拒绝', async () => {
    const ctx = ctxOf({ existingPlanNames: ['h1-single-3xui'] });
    const notes: string[] = [];
    const nameAnswers = ['h1-single-3xui', 'Bad Name', 'my-plan'];
    const io: WizardIO = {
      async ask(node, draft, c) {
        if (node.id === 'name') return { value: nameAnswers.shift() as string };
        return replayIo([], []).ask(node, draft, c);
      },
      notify: (m) => notes.push(m),
    };
    const plan = await runWizard(buildTree(ctx), io, ctx);
    expect(plan.name).toBe('my-plan');
    expect(notes).toHaveLength(2);
  });

  it('非法端口输入被拒绝', async () => {
    const ctx = ctxOf();
    const ports = ['99999', 'abc', '8443'];
    const notes: string[] = [];
    const io: WizardIO = {
      async ask(node, draft, c) {
        if (node.id === 'input:single-3xui:inboundPort') return { value: ports.shift() as string };
        return replayIo([], []).ask(node, draft, c);
      },
      notify: (m) => notes.push(m),
    };
    const plan = await runWizard(buildTree(ctx), io, ctx);
    expect(plan.inputs.inboundPort).toBe('8443');
    expect(notes).toHaveLength(2);
  });
});

describe('defaultPlanName', () => {
  it('kebab 化并避开已有名称', () => {
    const d = { hosts: { main: 'My_Host' }, scheme: 'single-3xui' } as unknown as Draft;
    expect(defaultPlanName(d, [])).toBe('my-host-single-3xui');
    expect(defaultPlanName(d, ['my-host-single-3xui'])).toBe('my-host-single-3xui-2');
    expect(defaultPlanName(d, ['my-host-single-3xui', 'my-host-single-3xui-2'])).toBe(
      'my-host-single-3xui-3',
    );
  });
});

describe('listSchemes 兼容', () => {
  it('reset 不出现在可选方案里', async () => {
    expect(listSchemes().some((s) => s.id === 'reset')).toBe(true);
    const ctx = ctxOf();
    const plan = await runWizard(buildTree(ctx), replayIo([], []), ctx);
    expect(plan.scheme).not.toBe('reset');
  });
});
