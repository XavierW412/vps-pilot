import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { relayEnabledRoot, withAllCapabilities } from '../engine/test-helpers.js';
import { schemeForTopology } from '../plan/types.js';
import { validatePlan } from '../plan/validate.js';
import { listSchemes, loadScheme } from '../playbook/loader.js';
import type { LoadedScheme } from '../playbook/types.js';
import { type HostRecord, HostStore } from '../store/hosts.js';
import { runWizard, type WizardIO } from './runner.js';
import {
  buildTree,
  type Draft,
  defaultPlanName,
  draftToPlan,
  newDraft,
  suggestedPorts,
  suggestSshPort,
  suggestSshPorts,
  type WizardContext,
  type WizardNode,
} from './tree.js';

const realSingle = loadScheme('single-3xui');
// 真实方案的剧本还没实现 cdn / hysteria2；测试用声明全部能力的拷贝覆盖这些分支
const single = withAllCapabilities(realSingle);
const reset = loadScheme('reset');
const relay = withAllCapabilities(loadScheme('relay-landing', relayEnabledRoot()));

function makeHosts(): { store: HostStore; records: HostRecord[] } {
  const store = new HostStore(mkdtempSync(join(tmpdir(), 'vp-wiz-')));
  const records: HostRecord[] = ['h1', 'h2', 'h3'].map((id) => ({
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

/**
 * 测试里的 runWizard：固定端口种子；同一个节点连续被重问太多次说明脚本化答案不被接受
 * （例如答案用完或校验永远失败），直接抛错而不是死循环。
 */
function run(tree: WizardNode[], io: WizardIO, ctx: WizardContext, initial: Partial<Draft> = {}) {
  let last = '';
  let n = 0;
  const guarded: WizardIO = {
    ...io,
    async ask(node, draft, c) {
      n = node.id === last ? n + 1 : 0;
      last = node.id;
      if (n > 20) throw new Error(`节点 ${node.id} 被连续重问 ${n} 次，脚本化答案不被接受`);
      return io.ask(node, draft, c);
    },
  };
  return runWizard(tree, guarded, ctx, { portSeed: 12345, ...initial });
}

type Answer = { value: string | boolean } | { back: true };

/** 按“选择序号”回放的 IO，同时记录每次提问的备选数量，用于穷举。 */
function replayIo(prefix: number[], log: Array<{ node: string; n: number }>): WizardIO {
  let k = 0;
  return {
    async ask(node, draft, ctx): Promise<Answer> {
      const pick = prefix[k] ?? 0;
      k++;
      // 枚举时落地机固定 1 台（主机数量有限，枚举出口数量没有意义）
      if (node.id.startsWith('relay:exitCount')) {
        log.push({ node: node.id, n: 1 });
        return { value: '1' };
      }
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
        case 'hostPick': {
          // 界面不会列出已被别的角色选走的主机
          const free = ctx.hosts.filter((h) => !Object.values(draft.hosts).includes(h.id));
          log.push({ node: node.id, n: free.length });
          const host = free[pick] ?? free[free.length - 1] ?? ctx.hosts[0];
          return { value: (host as HostRecord).id };
        }
        case 'text':
          log.push({ node: node.id, n: 1 });
          if (node.id === 'cdn:domain') return { value: 'example.com' };
          return { value: node.initial?.(draft, ctx) ?? '' };
      }
    },
  };
}

describe('向导：枚举所有路径', () => {
  it('每条路径（单机 / 中转 + 落地）生成的计划都通过 validatePlan，且覆盖各种可选配置与安全组合', async () => {
    const { store, records } = makeHosts();
    const ctx = ctxOf({ hosts: records, schemes: [single, relay, reset] });
    const byId = new Map([single, relay].map((s) => [s.def.id, s]));
    const tree = buildTree(ctx);
    const pending: number[][] = [[]];
    const seen = {
      recommended: 0,
      custom: new Set<string>(),
      states: new Set<string>(),
      agent: new Set<boolean>(),
      features: new Set<string>(),
    };
    let paths = 0;
    while (pending.length) {
      const prefix = pending.pop() as number[];
      const log: Array<{ node: string; n: number }> = [];
      const plan = await run(tree, replayIo(prefix, log), ctx);
      paths++;
      const scheme = byId.get(plan.scheme) as LoadedScheme;
      expect(validatePlan(plan, scheme, store)).toEqual([]);
      expect(plan.scheme).toBe(schemeForTopology(plan.topology));
      const mode = log.some((l) => l.node === 'security:firewall') ? 'custom' : 'recommended';
      if (mode === 'recommended') seen.recommended++;
      else {
        const s = plan.security;
        seen.custom.add(`${s.sshKeyLogin}/${s.disablePassword}/${s.fail2ban}/${s.firewall}`);
      }
      seen.states.add(plan.systemState[plan.hosts.main ?? (plan.hosts.relay as string)] as string);
      seen.agent.add(plan.options.agent);
      seen.features.add(
        `${plan.topology}/${plan.features.cdn}/${plan.features.relayOwnNode}/${plan.cdn?.domain ?? ''}`,
      );
      for (let k = prefix.length; k < log.length; k++) {
        // 方案输入（伪装目标、指纹等）不影响计划结构，只走默认值，避免路径数爆炸
        if ((log[k] as { node: string }).node.startsWith('input:')) continue;
        for (let alt = 1; alt < (log[k] as { n: number }).n; alt++) {
          pending.push([...prefix, ...Array(k - prefix.length).fill(0), alt]);
        }
      }
    }
    expect(paths).toBeGreaterThan(300);
    expect(seen.recommended).toBeGreaterThan(0);
    // 自定义：无密钥 1×fail2ban 2×firewall 2 = 4；有密钥 disablePassword 2×2×2 = 8
    expect(seen.custom.size).toBe(12);
    expect([...seen.states].sort()).toEqual(['existing', 'fresh']);
    expect(seen.agent.size).toBe(2);
    expect([...seen.features].sort()).toEqual([
      'relay/false/false/',
      'relay/false/true/',
      'relay/true/false/example.com',
      'relay/true/true/example.com',
      'single/false/false/',
      'single/true/false/example.com',
    ]);
  }, 60_000);
  it('推荐路径：推荐安全配置、默认输入、默认计划名', async () => {
    const ctx = ctxOf();
    const plan = await run(buildTree(ctx), replayIo([], []), ctx);
    expect(plan.name).toBe('h1-single-3xui');
    expect(plan.scheme).toBe('single-3xui');
    expect(plan.security).toEqual({
      sshKeyLogin: true,
      disablePassword: true,
      sshPort: plan.security.sshPort,
      fail2ban: true,
      sshPorts: {},
      firewall: false,
    });
    expect(plan.schemaVersion).toBe(2);
    expect(plan.topology).toBe('single');
    expect(plan.features).toEqual({ cdn: false, relayOwnNode: false });
    expect(plan.security.sshPort).toBeGreaterThanOrEqual(10000);
    expect(plan.security.sshPort).toBeLessThanOrEqual(19999);
    expect(plan.systemState).toEqual({ h1: 'fresh' });
    // 端口不再逐个询问：生成计划时随机分配
    const inbound = Number(plan.inputs.inboundPort);
    expect(inbound).toBeGreaterThanOrEqual(20000);
    expect(inbound).toBeLessThanOrEqual(29999);
    expect(inbound).not.toBe(plan.security.sshPort);
    // 没开 cdn：不分配 cdnPort
    expect(plan.inputs.cdnPort).toBeUndefined();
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
    const plan = await run(buildTree(ctx), io, ctx);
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
    const plan2 = await run(buildTree(ctx), io2, ctx);
    expect(asked).not.toContain('security:sshPort');
    expect(asked).not.toContain('security:disablePassword');
    expect(plan2.security).toMatchObject({
      sshKeyLogin: false,
      disablePassword: false,
      sshPort: 22,
    });
  });

  it('方案由拓扑决定，不再询问方案', async () => {
    const asked: string[] = [];
    const io: WizardIO = {
      async ask(node, draft, c) {
        asked.push(node.id);
        return replayIo([], []).ask(node, draft, c);
      },
    };
    const ctx = ctxOf();
    const plan = await run(buildTree(ctx), io, ctx);
    expect(asked).not.toContain('scheme');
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
    const plan = await run(buildTree(ctx), io, ctx);
    expect(plan.inputs.realityTarget).toBe('example.org');
  });
});

describe('向导：SSH 端口默认值', () => {
  const draftFor = (): Draft => ({
    ...newDraft(),
    topology: 'single',
    scheme: 'single-3xui',
    hosts: { main: 'h1' },
    inputs: { inboundPort: '443' },
  });

  it('主机记录端口 ≠ 22：沿用；推荐配置落到该端口', async () => {
    const records = makeHosts().records.map((r) => ({ ...r, sshPort: 12345 }));
    const ctx = ctxOf({ hosts: records });
    expect(suggestSshPort(draftFor(), ctx)).toEqual({ port: 12345, random: false });
    const plan = await run(buildTree(ctx), replayIo([], []), ctx);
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
    const plan = await run(buildTree(ctx), io, ctx);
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
    const plan = await run(buildTree(ctx), io, ctx);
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
    const plan = await run(buildTree(ctx), io2, ctx);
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
          return { value: 'relay' };
        }
        return replayIo([], []).ask(node, draft, c);
      },
      notify: (m) => notes.push(m),
    };
    const plan = await run(buildTree(ctx), io, ctx);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('下一版提供');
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
    const plan = await run(buildTree(ctx), io, ctx);
    expect(plan.name).toBe('my-plan');
    expect(notes).toHaveLength(2);
  });

  it('自定义端口：非法值、与 SSH 端口 / 同机端口冲突、CDN 回源端口范围都被拒绝', async () => {
    const ctx = ctxOf();
    const notes: string[] = [];
    const answers: Record<string, string[]> = {
      'ports:input:single-3xui:inboundPort': ['99999', 'abc', '12345', '8443'],
      'ports:input:single-3xui:cdnPort': ['8443', '9999', '2087'],
    };
    const io: WizardIO = {
      async ask(node, draft, c) {
        if (node.id === 'securityMode') return { value: 'custom' };
        if (node.id === 'security:sshPort') return { value: '12345' };
        if (node.id === 'features:cdn:single') return { value: 'true' };
        if (node.id === 'ports:custom') return { value: true };
        const list = answers[node.id];
        if (list) return { value: list.shift() as string };
        return replayIo([], []).ask(node, draft, c);
      },
      notify: (m) => notes.push(m),
    };
    const plan = await run(buildTree(ctx), io, ctx);
    expect(plan.inputs.inboundPort).toBe('8443');
    expect(plan.inputs.cdnPort).toBe('2087');
    expect(plan.security.sshPort).toBe(12345);
    // 99999、abc、12345（= SSH 端口）、8443（与 inboundPort 相同的 cdnPort）、9999（不是 CF 端口）
    expect(notes).toHaveLength(5);
    expect(notes.join('\n')).toContain('SSH 端口');
    expect(notes.join('\n')).toContain('不能重复');
    expect(notes.join('\n')).toContain('Cloudflare');
  });

  it('自定义端口的默认值就是随机分配的值；不修改时计划里就是这个值', async () => {
    const ctx = ctxOf();
    let shown = '';
    const io: WizardIO = {
      async ask(node, draft, c) {
        if (node.id === 'securityMode') return { value: 'custom' };
        if (node.id === 'ports:custom') return { value: true };
        if (node.id === 'ports:input:single-3xui:inboundPort') {
          shown = node.kind === 'text' ? (node.initial?.(draft, c) ?? '') : '';
          return { value: shown };
        }
        return replayIo([], []).ask(node, draft, c);
      },
    };
    const plan = await run(buildTree(ctx), io, ctx);
    expect(shown).toMatch(/^2\d{4}$/);
    expect(plan.inputs.inboundPort).toBe(shown);
  });

  it('推荐安全模式不问端口；cdn 域名格式被校验；relay 不问 ports 之外的单机 SSH 节点', async () => {
    const ctx = ctxOf();
    const asked: string[] = [];
    const io: WizardIO = {
      async ask(node, draft, c) {
        asked.push(node.id);
        return replayIo([], []).ask(node, draft, c);
      },
    };
    await run(buildTree(ctx), io, ctx);
    expect(asked.some((n) => n.startsWith('ports:'))).toBe(false);
    const domain = buildTree(ctx).find((n) => n.id === 'cdn:domain');
    expect(domain?.kind === 'text' && domain.validate?.('not a domain', newDraft(), ctx)).toBe(
      '域名格式不正确',
    );
    expect(
      domain?.kind === 'text' && domain.validate?.('Example.com', newDraft(), ctx),
    ).toBeUndefined();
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
    const plan = await run(buildTree(ctx), replayIo([], []), ctx);
    expect(plan.scheme).not.toBe('reset');
  });
});

describe('向导：中转 + 落地', () => {
  const ctxRelay = (over: Partial<WizardContext> = {}) =>
    ctxOf({ schemes: [single, relay, reset], ...over });

  it('能加载 relay-landing 时“两台”可选；否则禁用并提示下一版提供', () => {
    const topo = (ctx: WizardContext) =>
      buildTree(ctx).find((n) => n.id === 'topology') as Extract<WizardNode, { kind: 'select' }>;
    const withRelay = topo(ctxRelay()).options({} as Draft, ctxRelay());
    expect(withRelay.find((o) => o.value === 'relay')?.disabled).toBeUndefined();
    const without = topo(ctxOf()).options({} as Draft, ctxOf());
    expect(without.find((o) => o.value === 'relay')?.disabled).toBe('下一版提供');
  });

  async function runRelay(answers: Record<string, string | boolean>, ctx = ctxRelay()) {
    const asked: string[] = [];
    const io: WizardIO = {
      async ask(node, draft, c) {
        asked.push(node.id);
        if (node.id === 'topology') return { value: 'relay' };
        if (node.id in answers) return { value: answers[node.id] as string | boolean };
        return replayIo([], []).ask(node, draft, c);
      },
    };
    const plan = await run(buildTree(ctx), io, ctx);
    return { plan, asked };
  }

  it('自定义安全模式：relay 方案没有防火墙模块，不问“启用防火墙”；单机方案照常问', async () => {
    const { asked } = await runRelay({ securityMode: 'custom' });
    expect(asked).toContain('security:sshKeyLogin');
    expect(asked).not.toContain('security:firewall');
    const ctx = ctxOf();
    const node = buildTree(ctx).find((n) => n.id === 'security:firewall');
    const draft = { ...newDraft(), securityMode: 'custom' as const, scheme: 'single-3xui' };
    expect(node?.when?.(draft, ctx)).toBe(true);
  });

  it('previousPlanInputs：重建中转计划时沿用已部署端口（按角色→主机组合匹配）；组合不同则不沿用', async () => {
    const calls: Array<Record<string, string>> = [];
    // 443 / 8443 不在随机范围（20000–29999）内：用它们区分“沿用”和“新随机”，断言是确定的
    const prev = { relayPort: '443', landingPort: '8443' };
    const ctx = ctxRelay({
      previousPlanInputs: (schemeId, hosts) => {
        calls.push(hosts);
        return schemeId === 'relay-landing' &&
          hosts.relay === 'h1' &&
          hosts['landing:landing1'] === 'h2'
          ? prev
          : undefined;
      },
    });
    const { plan } = await runRelay({}, ctx);
    expect(plan.inputs.landingPort).toBe('8443');
    expect(plan.exits?.[0]?.relayPort).toBe('443');
    expect(calls.every((h) => h.relay && h['landing:landing1'])).toBe(true);
    // 状态属于另一组主机组合（h2 / h1）：不沿用
    const swapped = ctxRelay({
      previousPlanInputs: (_id, hosts) =>
        hosts.relay === 'h2' && hosts['landing:landing1'] === 'h1' ? prev : undefined,
    });
    const other = await runRelay({}, swapped);
    expect(Number(other.plan.inputs.landingPort)).toBeGreaterThanOrEqual(20000);
  });

  it('依次选中转机、落地机；问可选配置；cdn 开启后问域名', async () => {
    const { plan, asked } = await runRelay({
      'features:relayOwnNode': 'true',
      'relay:cdn:landing1': true,
      'cdn:domain': 'Example.COM',
    });
    expect(plan.topology).toBe('relay');
    expect(plan.scheme).toBe('relay-landing');
    // 多出口格式：中转机在 hosts 里，落地机在 exits 里
    expect(plan.hosts).toEqual({ relay: 'h1' });
    expect(plan.exits?.map((e) => ({ id: e.id, host: e.host }))).toEqual([
      { id: 'landing1', host: 'h2' },
    ]);
    expect(plan.features).toEqual({ cdn: true, relayOwnNode: true });
    expect(plan.cdn).toEqual({ domain: 'example.com' });
    expect(asked.indexOf('host:relay-landing:relay')).toBeLessThan(
      asked.indexOf('host:relay-landing:landing1'),
    );
    expect(asked).not.toContain('features:cdn:single');
    const tree = buildTree(ctxRelay());
    const q = (id: string) => tree.find((n) => n.id === id)?.question ?? '';
    expect(q('host:relay-landing:relay')).toContain('中转机');
    expect(q('host:relay-landing:landing1')).toContain('落地机');
    // 端口：落地机与中转机自己的节点的端口都分配了；出口的中转端口也在 20000–29999
    const i = plan.inputs;
    for (const k of ['landingPort', 'relayOwnPort', 'cdnPort']) expect(i[k]).toBeDefined();
    const relayPort = Number(plan.exits?.[0]?.relayPort);
    expect(relayPort).toBeGreaterThanOrEqual(20000);
    expect(relayPort).toBeLessThanOrEqual(29999);
    expect(relayPort).not.toBe(Number(i.relayOwnPort));
    expect(validatePlan(plan, relay, makeHosts().store)).toEqual([]);
  });

  it('多出口：可以选几台落地机，每台分别设直连与 CDN', async () => {
    const { plan, asked } = await runRelay({
      'relay:exitCount:relay-landing': '2',
      'host:relay-landing:landing1': 'h2',
      'host:relay-landing:landing2': 'h3',
      'relay:direct:landing1': true,
      'relay:cdn:landing1': true,
      'relay:direct:landing2': false,
      'relay:cdn:landing2': false,
      'cdn:domain': 'example.com',
    });
    expect(asked).toContain('relay:exitCount:relay-landing');
    expect(plan.hosts).toEqual({ relay: 'h1' });
    expect(
      plan.exits?.map((e) => ({ id: e.id, host: e.host, direct: e.direct, cdn: e.cdn })),
    ).toEqual([
      { id: 'landing1', host: 'h2', direct: 'true', cdn: 'true' },
      { id: 'landing2', host: 'h3', direct: 'false', cdn: 'false' },
    ]);
    // 有出口开了 CDN：总开关打开，域名问了
    expect(plan.features.cdn).toBe(true);
    expect(plan.cdn).toEqual({ domain: 'example.com' });
    // 每台落地机都有独立的中转端口
    const ports = (plan.exits ?? []).map((e) => e.relayPort);
    expect(new Set(ports).size).toBe(2);
    for (const p of ports) {
      expect(Number(p)).toBeGreaterThanOrEqual(20000);
      expect(Number(p)).toBeLessThanOrEqual(29999);
    }
    expect(validatePlan(plan, relay, makeHosts().store)).toEqual([]);
  });

  it('不开可选配置：不问域名；推荐配置下两台主机的 SSH 端口互不相同', async () => {
    const { plan, asked } = await runRelay({});
    expect(asked).not.toContain('cdn:domain');
    expect(plan.features).toEqual({ cdn: false, relayOwnNode: false });
    expect(plan.cdn).toBeUndefined();
    const [a, b] = [plan.security.sshPorts.h1, plan.security.sshPorts.h2];
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a).not.toBe(b);
    expect(plan.security.sshPort).toBe(a);
  });

  it('SSH 端口默认值逐台主机：现有非 22 端口 → 上次状态 → 随机', () => {
    const records = makeHosts().records.map((r) => (r.id === 'h1' ? { ...r, sshPort: 12345 } : r));
    const ctx = ctxRelay({
      hosts: records,
      previousSshPort: (id) => (id === 'h2' ? 14567 : undefined),
    });
    const d: Draft = {
      ...newDraft(),
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'h1', landing: 'h2' },
    };
    expect(suggestSshPorts(d, ctx)).toEqual({
      h1: { port: 12345, random: false },
      h2: { port: 14567, random: false },
    });
    const fresh = suggestSshPorts(d, ctxRelay());
    expect(fresh.h1?.port).not.toBe(fresh.h2?.port);
    expect(fresh.h1?.random).toBe(true);
  });

  it('自定义安全：每台主机各问一次 SSH 端口', async () => {
    const { plan, asked } = await runRelay({
      securityMode: 'custom',
      'security:sshPort:relay': '12000',
      'security:sshPort:landing1': '13000',
    });
    expect(asked).not.toContain('security:sshPort');
    expect(plan.security.sshPorts).toEqual({ h1: 12000, h2: 13000 });
    expect(plan.security.sshPort).toBe(12000);
  });

  it('多出口自定义端口：不问全局 relayPort，并拦下与落地机 2 SSH 端口冲突的 landingPort', async () => {
    const { plan, asked } = await runRelay({
      'relay:exitCount:relay-landing': '2',
      'host:relay-landing:landing1': 'h2',
      'host:relay-landing:landing2': 'h3',
      securityMode: 'custom',
      'security:sshPort:relay': '12000',
      'security:sshPort:landing1': '13000',
      'security:sshPort:landing2': '25000',
      'ports:custom': true,
      'ports:input:relay-landing:landingPort': '25001',
    });
    expect(asked).not.toContain('ports:input:relay-landing:relayPort');
    expect(asked).toContain('ports:input:relay-landing:landingPort');
    expect(plan.inputs.landingPort).toBe('25001');
    expect(plan.inputs.relayPort).toBeUndefined();

    // 验证校验函数：填落地机 2 的 SSH 端口 25000 会被拦下
    const ctx = ctxRelay();
    const landingNode = buildTree(ctx).find(
      (n) => n.id === 'ports:input:relay-landing:landingPort',
    ) as Extract<WizardNode, { kind: 'text' }>;
    const draft: Draft = {
      ...newDraft(),
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'h1', landing1: 'h2', landing2: 'h3' },
      exits: [
        { id: 'landing1', host: 'h2', direct: false, cdn: false },
        { id: 'landing2', host: 'h3', direct: false, cdn: true },
      ],
      securityMode: 'custom',
      customPorts: true,
      security: {
        ...newDraft().security,
        sshPort: 12000,
        sshPorts: { h1: 12000, h2: 13000, h3: 25000 },
      },
      inputs: { cdnPort: '2087' },
    };
    expect(landingNode.validate?.('25000', draft, ctx)).toMatch(/SSH 端口/);
    expect(landingNode.validate?.('2087', draft, ctx)).toMatch(/不能重复/);
    expect(landingNode.validate?.('25001', draft, ctx)).toBeUndefined();
  });

  it('draftToPlan：多出口 features.cdn 与 exits 一致，并沿用上次部署记录的旧 relayPort', () => {
    const baseDraft: Draft = {
      ...newDraft(),
      name: 'relay-cdn-consistency',
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'h1', landing1: 'h2', landing2: 'h3' },
      exits: [
        { id: 'landing1', host: 'h2', direct: false, cdn: false },
        { id: 'landing2', host: 'h3', direct: false, cdn: false },
      ],
      systemState: { h1: 'fresh', h2: 'fresh', h3: 'fresh' },
      // 模拟用户曾开启过某个出口的 CDN（残留 features.cdn = true 与 cdnDomain），随后关闭了所有出口的 CDN
      features: { cdn: true, relayOwnNode: false },
      cdnDomain: 'example.com',
    };
    const planNoCdn = draftToPlan(baseDraft, ctxRelay());
    expect(planNoCdn.features.cdn).toBe(false);
    expect(planNoCdn.cdn).toBeUndefined();

    // 通过 previousExitPorts 沿用上次各出口的旧 relayPort
    const ctxWithPrev = ctxRelay({
      previousExitPorts: (schemeId, hosts) =>
        schemeId === 'relay-landing' &&
        hosts.relay === 'h1' &&
        hosts['landing:landing1'] === 'h2' &&
        hosts['landing:landing2'] === 'h3'
          ? { landing1: '18443', landing2: '19443' }
          : undefined,
    });
    const planReused = draftToPlan(baseDraft, ctxWithPrev);
    expect(planReused.exits?.map((e) => [e.id, e.relayPort])).toEqual([
      ['landing1', '18443'],
      ['landing2', '19443'],
    ]);
  });

  it('不用密钥登录：sshPorts 清空、端口 22', async () => {
    const { plan } = await runRelay({
      securityMode: 'custom',
      'security:sshKeyLogin': false,
    });
    expect(plan.security.sshPorts).toEqual({});
    expect(plan.security.sshPort).toBe(22);
  });
});

describe('向导：方案没实现的可选配置', () => {
  it('方案没有声明 cdn：选项“是”被禁用并提示下一版提供', () => {
    const noCdn = {
      ...realSingle,
      def: { ...realSingle.def, capabilities: { features: [], protocols: [] } },
    };
    const ctx = ctxOf({ schemes: [noCdn as typeof realSingle, reset] });
    const node = buildTree(ctx).find((n) => n.id === 'features:cdn:single') as Extract<
      WizardNode,
      { kind: 'select' }
    >;
    const draft = { ...newDraft(), topology: 'single' as const, scheme: 'single-3xui' };
    const opts = node.options(draft, ctx);
    expect(opts.find((o) => o.value === 'true')?.disabled).toBe('下一版提供');
    expect(opts.find((o) => o.value === 'false')?.disabled).toBeUndefined();
  });

  it('声明了 cdn 的方案：选项可选', () => {
    const ctx = ctxOf();
    const node = buildTree(ctx).find((n) => n.id === 'features:cdn:single') as Extract<
      WizardNode,
      { kind: 'select' }
    >;
    const draft = { ...newDraft(), topology: 'single' as const, scheme: 'single-3xui' };
    expect(node.options(draft, ctx).every((o) => o.disabled === undefined)).toBe(true);
  });

  it('中转方案未声明 cdn 能力：不问出口 CDN 也不问域名，生成的计划通过 validatePlan', async () => {
    const noCdnRelay: LoadedScheme = {
      ...relay,
      def: {
        ...relay.def,
        capabilities: {
          ...relay.def.capabilities,
          features: relay.def.capabilities.features.filter((f) => f !== 'cdn'),
        },
      },
    };
    const { store, records } = makeHosts();
    const ctx = ctxOf({ hosts: records, schemes: [single, noCdnRelay, reset] });
    const asked: string[] = [];
    const io: WizardIO = {
      async ask(node, draft, c) {
        asked.push(node.id);
        if (node.id === 'topology') return { value: 'relay' };
        if (node.id === 'relay:cdn:landing1') return { value: true };
        return replayIo([], []).ask(node, draft, c);
      },
    };
    const plan = await run(buildTree(ctx), io, ctx);
    expect(asked).not.toContain('relay:cdn:landing1');
    expect(asked).not.toContain('cdn:domain');
    expect(plan.features.cdn).toBe(false);
    expect(plan.exits?.every((e) => e.cdn === 'false')).toBe(true);
    expect(validatePlan(plan, noCdnRelay, store)).toEqual([]);
  });
});

describe('向导：端口沿用上次部署', () => {
  it('previousInputs 里的端口被沿用，不随机（含推荐路径）', async () => {
    const ctx = ctxOf({
      previousInputs: (hostId) => (hostId === 'h1' ? { inboundPort: '443' } : undefined),
    });
    const plan = await run(buildTree(ctx), replayIo([], []), ctx);
    expect(plan.inputs.inboundPort).toBe('443');
  });

  it('自定义端口节点的默认值就是上次的端口', () => {
    const ctx = ctxOf({ previousInputs: () => ({ inboundPort: '443' }) });
    const node = buildTree(ctx).find((n) => n.id === 'ports:input:single-3xui:inboundPort');
    const draft: Draft = {
      ...newDraft(),
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'h1' },
    };
    expect(node?.kind === 'text' && node.initial?.(draft, ctx)).toBe('443');
  });
});

describe('向导：自定义端口校验只比较已确定的值', () => {
  it('不会因为后面端口的建议值而拒绝合法值（多种子都通过）', () => {
    const ctx = ctxOf();
    const node = buildTree(ctx).find((n) => n.id === 'ports:input:single-3xui:cdnPort');
    for (let seed = 1; seed <= 200; seed++) {
      const d: Draft = {
        ...newDraft(),
        topology: 'single',
        scheme: 'single-3xui',
        hosts: { main: 'h1' },
        features: { cdn: true, relayOwnNode: false },
        portSeed: seed,
      };
      // inboundPort 还没确定：cdnPort 填任何 CF 端口都合法
      for (const v of ['2053', '2083', '2087', '2096', '8443']) {
        expect(node?.kind === 'text' && node.validate?.(v, d, ctx)).toBeFalsy();
      }
    }
  });
});

describe('suggestedPorts：确定性', () => {
  it('同一草稿总是同一结果（返回上一步不变），不同种子结果不同', () => {
    const ctx = ctxOf();
    const d: Draft = {
      ...newDraft(),
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'h1' },
      portSeed: 12345,
    };
    expect(suggestedPorts(d, ctx)).toEqual(suggestedPorts(d, ctx));
    const other = suggestedPorts({ ...d, portSeed: 99999 }, ctx);
    expect(other.inboundPort).not.toBe(suggestedPorts(d, ctx).inboundPort);
  });
});
