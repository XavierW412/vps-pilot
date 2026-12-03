import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentEvent, AgentRuntime } from '../agent/runtime.js';
import { LEGACY_SECURITY, type Plan, PlanSchema } from '../plan/types.js';
import { loadScheme } from '../playbook/loader.js';
import type { StepOutcome } from '../playbook/output.js';
import { cloudflareSecretKeys } from '../secrets/keys.js';
import { refFor } from '../store/deployments.js';
import { HostStore } from '../store/hosts.js';
import { registerLocalAction } from './runner.js';
import {
  addScheme,
  type Behavior,
  baseTestRoot,
  makeHarness,
  type Rule,
  sleep,
} from './test-helpers.js';
import { SilentUi } from './ui.js';

// ---------------------------------------------------------------------------
// 测试用剧本根
// ---------------------------------------------------------------------------

function testRoot(): string {
  const root = baseTestRoot();

  const scheme = (id: string, yaml: string, scripts: string[]) =>
    addScheme(root, id, yaml, scripts);

  scheme(
    'uno',
    `id: uno
version: 0.0.1
title: 单机
hosts: [main]
secrets:
  token: { generate: token, length: 12 }
pipeline:
  - module: tmod/probe
  - { step: hello, title: 你好, script: steps/hello.sh }
  - { step: danger, title: 危险, script: steps/danger.sh, risk: dangerous }
  - { step: after, title: 之后, script: steps/after.sh }
`,
    ['hello', 'danger', 'after'],
  );

  scheme(
    'oldport',
    `id: oldport
version: 0.0.1
title: 旧端口
hosts: [main]
inputs:
  inboundPort: { type: port, title: 节点端口, random: { min: 20000, max: 29999 } }
  cdnPort: { type: port, title: CDN 回源端口, choices: ["2053", "8443"] }
pipeline:
  - module: tmod/probe
`,
    [],
  );

  scheme(
    'duo',
    `id: duo
version: 0.0.1
title: 双机
hosts: [relay, landing]
capabilities: { features: [cdn], protocols: [reality] }
inputs:
  gate: { type: boolean, title: 门, default: "false" }
secrets:
  landSecret: { generate: token, length: 12, on: landing }
  relaySecret: { generate: token, length: 12, on: relay }
pipeline:
  - stage: prepare
    on: [relay, landing]
    modules:
      - module: tmod/probe
    steps:
      - { step: prep, title: 准备, script: steps/prep.sh }
      - { step: prep2, title: 准备二, script: steps/prep2.sh }
  - stage: landing
    on: landing
    steps:
      - { step: expose, title: 暴露, script: steps/expose.sh }
  - stage: relay
    on: relay
    steps:
      - step: connect
        title: 连接
        script: steps/connect.sh
        with:
          target: "\${facts.landing.public_ipv4}"
          addr: "\${hosts.landing.address}"
          mine: "\${host.address}"
          sshp: "\${security.sshPort}"
          cdn: "\${features.cdn}"
  - stage: gated
    on: landing
    when: "\${inputs.gate}"
    steps:
      - { step: gated-a, title: 门一, script: steps/gated-a.sh }
      - { step: gated-b, title: 门二, script: steps/gated-b.sh }
  - stage: finish
    on: local
    steps:
      - { step: done, title: 完成, local: test-duo-done }
`,
    ['prep', 'prep2', 'expose', 'connect', 'gated-a', 'gated-b'],
  );
  scheme(
    'dup',
    `id: dup
version: 0.0.1
title: 同名密钥
hosts: [relay, landing]
secrets:
  shared: { generate: token, length: 12, on: [relay, landing] }
pipeline:
  - stage: prepare
    on: [relay, landing]
    modules:
      - module: tmod/probe
`,
    [],
  );
  scheme(
    'whn',
    `id: whn
version: 0.0.1
title: 条件
hosts: [main]
pipeline:
  - stage: a
    on: main
    modules:
      - module: tmod/probe
    steps:
      - { step: a1, title: 一, script: steps/a1.sh }
  - stage: b
    on: main
    when: "\${facts.main.never}"
    steps:
      - { step: b1, title: 二, script: steps/b1.sh }
`,
    ['a1', 'b1'],
  );
  return root;
}

const localDone: string[] = [];
registerLocalAction('test-duo-done', async (ctx) => {
  localDone.push(ctx.role);
  return { status: 'ok', facts: { done: '1' }, warnings: [], log: [] };
});

// ---------------------------------------------------------------------------
// 测试框架
// ---------------------------------------------------------------------------

const HOSTS: Record<string, string> = {
  'h-relay': '10.0.0.1',
  'h-landing': '10.0.0.2',
  solo: '10.0.0.3',
  'h-relay2': '10.0.0.4',
};

async function harness(
  agent: () => Promise<AgentRuntime | null> = async () => null,
  ui: SilentUi = new SilentUi(),
) {
  return makeHarness({ root: testRoot(), hosts: HOSTS, agent, ui });
}

function duoPlan(over: Partial<Plan> = {}): Plan {
  return PlanSchema.parse({
    schemaVersion: 2,
    topology: 'relay',
    name: 'duo-plan',
    scheme: 'duo',
    hosts: { relay: 'h-relay', landing: 'h-landing' },
    systemState: { 'h-relay': 'fresh', 'h-landing': 'existing' },
    ...over,
  });
}

const FAIL: Behavior = { code: 1, out: ['some log', '::error::E_BOOM::boom'] };

describe('单角色旧写法 deploy()', () => {
  it('跑通：状态 v2、键带 main:、路径为 deployments/<host>/<scheme>/', async () => {
    const h = await harness();
    const res = await h.orch.deploy({ hostId: 'solo', schemeId: 'uno', inputs: {} });
    expect(res.ok).toBe(true);
    expect(res.state.version).toBe(2);
    expect(Object.keys(res.state.steps).sort()).toEqual([
      'main:tmod/probe/probe',
      'main:uno/after',
      'main:uno/danger',
      'main:uno/hello',
    ]);
    expect(res.state.completedAt).toBeTruthy();
    expect(res.state.facts.main?.system_state).toBe('fresh');
    expect(res.state.planName).toBe('solo-uno');
    const file = join(h.dir, 'deployments', 'solo', 'uno', 'state.json');
    expect(existsSync(file)).toBe(true);
    expect(res.outputsDir).toBe(join(h.dir, 'deployments', 'solo', 'uno', 'outputs'));
    expect(h.deployments.load('solo', 'uno')?.version).toBe(2);
  });

  it('dangerous 步骤不再逐步确认（confirm 恒为 false 也照常执行）', async () => {
    const h = await harness();
    const res = await h.orch.deploy({ hostId: 'solo', schemeId: 'uno', inputs: {}, yes: false });
    expect(res.ok).toBe(true);
    expect(h.ui.lines).toContain('start main:uno/danger');
    expect(h.ui.lines).toContain('end main:uno/danger ok');
  });

  it('中断：第 1 步后 abort，状态已保存，结果 aborted', async () => {
    const h = await harness();
    const ctl = new AbortController();
    h.net.rules['solo/tmod/probe/probe'] = () => {
      ctl.abort();
      return {};
    };
    const res = await h.orch.deploy({
      hostId: 'solo',
      schemeId: 'uno',
      inputs: {},
      signal: ctl.signal,
    });
    expect(res.ok).toBe(false);
    expect(res.aborted).toBe(true);
    const saved = h.deployments.load('solo', 'uno');
    expect(saved?.steps['main:tmod/probe/probe']?.status).toBe('ok');
    expect(saved?.steps['main:uno/hello']).toBeUndefined();
    expect(saved?.completedAt).toBeUndefined();
  });

  it('v1 状态自动迁移为 v2，resume 正确跳过已完成的步骤', async () => {
    const h = await harness();
    const dir = join(h.dir, 'deployments', 'solo', 'uno');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'state.json'),
      JSON.stringify({
        version: 1,
        hostId: 'solo',
        schemeId: 'uno',
        schemeVersion: '0.0.1',
        inputs: {},
        facts: { os_family: 'apt' },
        steps: {
          'tmod/probe/probe': { status: 'ok', at: 't' },
          'uno/hello': { status: 'failed', at: 't', errorCode: 'E_X' },
        },
        secretNames: [],
        startedAt: 's',
        updatedAt: 'u',
      }),
    );
    const loaded = h.deployments.load('solo', 'uno');
    expect(loaded).toMatchObject({
      version: 2,
      planName: 'solo-uno',
      hosts: { main: 'solo' },
      facts: { main: { os_family: 'apt' } },
    });
    expect(loaded?.steps['main:tmod/probe/probe']?.status).toBe('ok');
    expect(loaded?.security.sshPort).toBe(22);

    const res = await h.orch.deploy({ hostId: 'solo', schemeId: 'uno', inputs: {}, resume: true });
    expect(res.ok).toBe(true);
    expect(h.net.calls.get('solo/tmod/probe/probe')).toBeUndefined();
    expect(h.net.calls.get('solo/uno/hello')).toBe(1);
    expect(res.state.completedAt).toBeTruthy();
  });
});

describe('deploy() 兼容层的默认 security', () => {
  const sec = { ...LEGACY_SECURITY, sshPort: 12345 };

  it('续跑且调用方没传 security：沿用上次状态里的 security', async () => {
    const h = await harness();
    h.net.rules['solo/uno/hello'] = FAIL;
    const first = await h.orch.deploy({
      hostId: 'solo',
      schemeId: 'uno',
      inputs: {},
      security: sec,
      noAgent: true,
    });
    expect(first.ok).toBe(false);
    h.net.rules['solo/uno/hello'] = { code: 0, out: ['::result::ok'] };
    const res = await h.orch.deploy({ hostId: 'solo', schemeId: 'uno', inputs: {}, resume: true });
    expect(res.state.security.sshPort).toBe(12345);
  });

  it('新部署：随机高位端口；有上次状态时沿用上次的端口', async () => {
    const h = await harness();
    const first = await h.orch.deploy({ hostId: 'solo', schemeId: 'uno', inputs: {} });
    const port = first.state.security.sshPort;
    expect(port).toBeGreaterThanOrEqual(10000);
    expect(port).toBeLessThanOrEqual(19999);
    const again = await h.orch.deploy({ hostId: 'solo', schemeId: 'uno', inputs: {} });
    expect(again.state.security.sshPort).toBe(port);
  });
});

describe('旧部署状态续跑', () => {
  // 这个版本之前的状态：security 没有 sshPorts，inputs 没有 cdnPort
  const oldState = {
    version: 2,
    planName: 'solo-oldport',
    schemeId: 'oldport',
    schemeVersion: '0.0.1',
    hosts: { main: 'solo' },
    inputs: { inboundPort: '443' },
    security: {
      sshKeyLogin: true,
      disablePassword: true,
      sshPort: 12345,
      fail2ban: true,
      firewall: false,
    },
    facts: { main: { system_state: 'fresh' } },
    steps: {},
    secretNames: [],
    startedAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };

  it('Orchestrator.deploy({ resume: true }) 能通过：security 规范化、cdnPort 不是必需', async () => {
    const h = await harness();
    const dir = h.deployments.deploymentDir('solo', 'oldport');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify(oldState));
    const res = await h.orch.deploy({
      hostId: 'solo',
      schemeId: 'oldport',
      inputs: {},
      resume: true,
      noAgent: true,
    });
    expect(res.message).toBeUndefined();
    expect(res.ok).toBe(true);
    expect(res.state.security.sshPort).toBe(12345);
    expect(res.state.security.sshPorts).toEqual({});
    expect(res.state.inputs).toEqual({ inboundPort: '443' });
  });
});

describe('两角色并行', () => {
  it('同一 stage 内两台机器的步骤交错执行', async () => {
    const h = await harness();
    h.net.rules['h-landing/duo/expose'] = { out: ['::fact::public_ipv4=1.2.3.4', '::result::ok'] };
    h.net.rules['h-relay/tmod/probe/probe'] = {
      delayMs: 80,
      out: ['::fact::os_family=apt', '::result::ok'],
    };
    h.net.rules['h-landing/tmod/probe/probe'] = {
      out: ['::fact::os_family=apt', '::result::ok'],
    };
    const res = await h.orch.run(duoPlan());
    expect(res.ok).toBe(true);
    const ev = h.net.events;
    expect(ev.indexOf('start h-landing/duo/prep')).toBeGreaterThan(-1);
    expect(ev.indexOf('start h-landing/duo/prep')).toBeLessThan(
      ev.indexOf('end h-relay/tmod/probe/probe'),
    );
    // stage 之间仍是顺序：landing 的 expose 在 relay 的 prep2 结束之后
    expect(ev.indexOf('start h-landing/duo/expose')).toBeGreaterThan(
      ev.indexOf('end h-relay/duo/prep2'),
    );
    expect(localDone).toContain('relay');
    expect(res.state.facts.relay?.done).toBe('1');
    expect(res.state.completedAt).toBeTruthy();
  });

  it('失败传播：另一角色跑完本 stage，下一 stage 不开始', async () => {
    const h = await harness();
    h.net.rules['h-relay/tmod/probe/probe'] = FAIL;
    const res = await h.orch.run(duoPlan());
    expect(res.ok).toBe(false);
    expect(res.failedRole).toBe('relay');
    expect(res.failedStep?.key).toBe('tmod/probe/probe');
    expect(res.failure?.error?.code).toBe('E_BOOM');
    expect(h.ui.lines).toContain('start landing:duo/prep2');
    expect(h.ui.lines).toContain('end landing:duo/prep2 ok');
    expect(h.ui.lines.some((l) => l.startsWith('start relay:duo/prep'))).toBe(false);
    expect(h.net.calls.get('h-landing/duo/expose')).toBeUndefined();
    expect(res.state.steps['relay:tmod/probe/probe']?.status).toBe('failed');
    expect(
      h.deployments.load({ planName: 'duo-plan' })?.steps['relay:tmod/probe/probe']?.status,
    ).toBe('failed');
  });

  it('plan.options.agent=false 或 noAgent 时不调用 agent', async () => {
    let calls = 0;
    const h = await harness(async () => {
      calls++;
      return null;
    });
    h.net.rules['h-relay/tmod/probe/probe'] = FAIL;
    await h.orch.run(duoPlan({ options: { agent: false, agentConfirm: true } }));
    await h.orch.run(duoPlan(), { noAgent: true });
    expect(calls).toBe(0);
    await h.orch.run(duoPlan());
    expect(calls).toBe(1);
  });

  it('两角色同一步骤同一错误码同时失败：agent 串行，后一个拿到前一个记录的错题', async () => {
    let active = 0;
    let maxActive = 0;
    const prompts: string[] = [];
    let hh: Awaited<ReturnType<typeof harness>> | undefined;
    const runtime: AgentRuntime = {
      name: 'fake',
      async run(opts) {
        active++;
        maxActive = Math.max(maxActive, active);
        prompts.push(opts.userPrompt);
        await sleep(40);
        // 第一个排错者“修好”环境：后续重跑都通过
        if (hh) {
          hh.net.rules['h-relay/tmod/probe/probe'] = {};
          hh.net.rules['h-landing/tmod/probe/probe'] = {};
        }
        const tool = (n: string) => opts.tools.find((t) => t.name === n);
        await tool('rerun_step')?.execute({});
        await tool('record_incident')?.execute({
          root_cause: 'ROOT-CAUSE-XYZ',
          fix_commands: ['echo fixed-it'],
        });
        await sleep(20);
        active--;
        return { stopReason: 'terminated', turns: 1 };
      },
    };
    const h = await harness(async () => runtime);
    hh = h;
    h.net.rules['h-landing/duo/expose'] = { out: ['::fact::public_ipv4=1.2.3.4', '::result::ok'] };
    h.net.rules['h-relay/tmod/probe/probe'] = FAIL;
    h.net.rules['h-landing/tmod/probe/probe'] = FAIL;
    const res = await h.orch.run(duoPlan());
    expect(maxActive).toBe(1);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain('ROOT-CAUSE-XYZ');
    expect(prompts[1]).toContain('ROOT-CAUSE-XYZ');
    expect(prompts[1]).toContain('echo fixed-it');
    expect(res.recoveries?.map((r) => r.verdict)).toEqual(['fixed', 'fixed']);
    expect(res.recoveries?.map((r) => r.role).sort()).toEqual(['landing', 'relay']);
  });

  describe('多角色排错：中断 / 异常 / 沿用判定', () => {
    type H = Awaited<ReturnType<typeof harness>>;
    type Run = (opts: Parameters<AgentRuntime['run']>[0], n: number, h: H) => Promise<void>;
    async function scenario(
      run: Run,
      signal?: AbortSignal,
      fails: [Behavior, Behavior] = [FAIL, FAIL],
    ) {
      let calls = 0;
      let hh: H | undefined;
      const runtime: AgentRuntime = {
        name: 'fake',
        async run(opts) {
          const n = ++calls;
          await sleep(20);
          await run(opts, n, hh as H);
          return { stopReason: 'terminated', turns: 1 };
        },
      };
      const h = await harness(async () => runtime);
      hh = h;
      h.net.rules['h-landing/duo/expose'] = {
        out: ['::fact::public_ipv4=1.2.3.4', '::result::ok'],
      };
      h.net.rules['h-relay/tmod/probe/probe'] = fails[0];
      h.net.rules['h-landing/tmod/probe/probe'] = fails[1];
      const res = await h.orch.run(duoPlan(), { signal });
      return { h, res, calls: () => calls };
    }
    const tool = (opts: Parameters<AgentRuntime['run']>[0], n: string) =>
      opts.tools.find((t) => t.name === n);

    it('第一个 agent 运行中中断：排队的第二个 agent 不启动，也不记录排错结果', async () => {
      const ac = new AbortController();
      const r = await scenario(async () => {
        ac.abort();
      }, ac.signal);
      expect(r.calls()).toBe(1);
      expect(r.res.recoveries?.length ?? 0).toBeLessThanOrEqual(1);
      expect(r.h.ui.lines.filter((l) => l.includes('启动排错 agent')).length).toBeLessThanOrEqual(
        1,
      );
    });

    it('前一个 agent 抛错后锁会释放，后一个照常运行', async () => {
      const r = await scenario(async (opts, n) => {
        if (n === 1) throw new Error('boom');
        await tool(opts, 'give_up')?.execute({
          category: 'needs_user',
          reason: 'r',
          user_action: 'u',
        });
      });
      expect(r.calls()).toBe(2);
    });

    it('前一个 give_up、后一个修复：错题以已解决的为准，并保留失败说明', async () => {
      const r = await scenario(async (opts, n, h) => {
        if (n === 1) {
          await tool(opts, 'give_up')?.execute({
            category: 'needs_user',
            reason: 'FIRST-FAILED',
            user_action: 'u',
          });
          return;
        }
        h.net.rules['h-relay/tmod/probe/probe'] = {};
        h.net.rules['h-landing/tmod/probe/probe'] = {};
        await tool(opts, 'rerun_step')?.execute({});
        await tool(opts, 'record_incident')?.execute({
          root_cause: 'FIXED-CAUSE',
          fix_commands: ['echo ok'],
        });
      });
      expect(r.res.recoveries?.map((x) => x.verdict).sort()).toEqual(['fixed', 'needs_user']);
      const inc = r.h.incidents.list()[0];
      expect(inc?.resolved).toBe(true);
    });

    it('已知是剧本缺陷：后一个角色跳过 agent 并沿用判定', async () => {
      const r = await scenario(async (opts) => {
        await tool(opts, 'give_up')?.execute({
          category: 'playbook_bug',
          reason: 'BUG-REASON',
          user_action: 'fix the script',
        });
      });
      expect(r.calls()).toBe(1);
      expect(r.res.recoveries?.map((x) => x.verdict)).toEqual(['playbook_bug', 'playbook_bug']);
      expect(r.res.recoveries?.map((x) => x.inherited)).toEqual([undefined, true]);
    });

    it('沿用判定时报错信息不同（两条错题）：两条都标成剧本缺陷', async () => {
      const giveUp: Run = async (opts) => {
        await tool(opts, 'give_up')?.execute({
          category: 'playbook_bug',
          reason: 'BUG-REASON',
          user_action: 'fix the script',
        });
      };
      const r = await scenario(giveUp, undefined, [
        { code: 1, out: ['::error::E_BOOM::boom on relay side'] },
        { code: 1, out: ['::error::E_BOOM::totally different landing message'] },
      ]);
      expect(r.calls()).toBe(1);
      const list = r.h.incidents.list();
      expect(list).toHaveLength(2);
      expect(list.map((i) => i.category)).toEqual(['playbook_bug', 'playbook_bug']);
      for (const i of list) {
        expect(i.rootCause).toContain('BUG-REASON');
        expect(i.fix.notes).toContain('fix the script');
      }
    });

    it('E_NO_RESULT 这类通用错误码不沿用剧本缺陷判定，两个角色各自排错', async () => {
      const r = await scenario(
        async (opts) => {
          await tool(opts, 'give_up')?.execute({
            category: 'playbook_bug',
            reason: 'BUG-REASON',
            user_action: 'fix the script',
          });
        },
        undefined,
        [
          { code: 1, out: ['plain failure a'] },
          { code: 1, out: ['plain failure b'] },
        ],
      );
      expect(r.calls()).toBe(2);
      expect(r.res.recoveries?.map((x) => x.errorCode)).toEqual(['E_NO_RESULT', 'E_NO_RESULT']);
      expect(r.res.recoveries?.some((x) => x.inherited)).toBe(false);
    });
  });

  it('resume：第二次只跑失败的角色，已成功的步骤跳过', async () => {
    const h = await harness();
    h.net.rules['h-landing/duo/expose'] = { out: ['::fact::public_ipv4=1.2.3.4', '::result::ok'] };
    h.net.rules['h-relay/tmod/probe/probe'] = FAIL;
    const first = await h.orch.run(duoPlan());
    expect(first.ok).toBe(false);
    h.net.rules['h-relay/tmod/probe/probe'] = {};
    const second = await h.orch.run(duoPlan(), { resume: true });
    expect(second.ok).toBe(true);
    expect(h.net.calls.get('h-landing/tmod/probe/probe')).toBe(1);
    expect(h.net.calls.get('h-landing/duo/prep')).toBe(1);
    expect(h.net.calls.get('h-relay/tmod/probe/probe')).toBe(2);
    expect(h.net.calls.get('h-relay/duo/prep')).toBe(1);
    expect(second.state.completedAt).toBeTruthy();
  });

  it('跨角色事实与主机信息：${facts.landing.x}、${hosts.landing.address}', async () => {
    const h = await harness();
    h.net.rules['h-landing/duo/expose'] = { out: ['::fact::public_ipv4=1.2.3.4', '::result::ok'] };
    const res = await h.orch.run(duoPlan());
    expect(res.ok).toBe(true);
    const relayConnect = h.net.scripts.find(
      (s) => s.hostId === 'h-relay' && s.stepId === 'duo/connect',
    );
    expect(relayConnect?.stdin).toMatch(/export WITH_TARGET='?1\.2\.3\.4'?\n/);
    expect(relayConnect?.stdin).toMatch(/export WITH_ADDR='?10\.0\.0\.2'?\n/);
    expect(relayConnect?.stdin).toMatch(/export WITH_MINE='?10\.0\.0\.1'?\n/);
  });

  it('跨角色事实还没有时，步骤以 E_TEMPLATE 失败', async () => {
    const h = await harness();
    const res = await h.orch.run(duoPlan());
    expect(res.ok).toBe(false);
    expect(res.failedRole).toBe('relay');
    expect(res.failure?.error?.code).toBe('E_TEMPLATE');
  });

  it('secrets.on 隔离：relay 的脚本里没有 landing 的密钥', async () => {
    const h = await harness();
    h.net.rules['h-landing/duo/expose'] = (stdin) => {
      const v = /export SECRET_LAND_SECRET=(\S+)/.exec(stdin)?.[1] ?? 'none';
      return { out: [`echo ${v}`, '::fact::public_ipv4=1.2.3.4', '::result::ok'] };
    };
    const res = await h.orch.run(duoPlan());
    expect(res.ok).toBe(true);
    for (const stdin of h.net.scriptsOf('h-relay')) {
      expect(stdin).not.toContain('SECRET_LAND_SECRET');
      expect(stdin).toContain('SECRET_RELAY_SECRET');
    }
    for (const stdin of h.net.scriptsOf('h-landing')) {
      expect(stdin).toContain('SECRET_LAND_SECRET');
      expect(stdin).not.toContain('SECRET_RELAY_SECRET');
    }
    const keys = await h.vault.list();
    expect(keys).toContain('deploy/h-landing/duo/landSecret');
    expect(keys).toContain('deploy/h-relay/duo/relaySecret');
    expect(keys).not.toContain('deploy/h-relay/duo/landSecret');
    expect(keys).not.toContain('deploy/h-landing/duo/relaySecret');
    // 日志是共享的：landing 的密钥即使被步骤回显，也不会明文进日志
    const landSecret = (await h.vault.get('deploy/h-landing/duo/landSecret')) as string;
    const log = readFileSync(res.logFile as string, 'utf8');
    expect(log).not.toContain(landSecret);
    expect(log).toContain('{{secret:landSecret}}');
  });

  it('${security.sshPort} 按当前主机取值，${features.x} 取计划的可选配置', async () => {
    const h = await harness();
    h.net.rules['h-landing/duo/expose'] = { out: ['::fact::public_ipv4=1.2.3.4', '::result::ok'] };
    const res = await h.orch.run(
      duoPlan({
        security: { ...LEGACY_SECURITY, sshPort: 2200, sshPorts: { 'h-relay': 2201 } },
        features: { cdn: true, relayOwnNode: false },
        cdn: { domain: 'example.com' },
      }),
    );
    expect(res.ok).toBe(true);
    const relayConnect = h.net.scripts.find(
      (s) => s.hostId === 'h-relay' && s.stepId === 'duo/connect',
    );
    expect(relayConnect?.stdin).toMatch(/export WITH_SSHP='?2201'?\n/);
    expect(relayConnect?.stdin).toMatch(/export WITH_CDN='?true'?\n/);
  });

  it('Cloudflare API Token 登记进脱敏器：步骤回显它，日志里是占位符', async () => {
    const h = await harness();
    await h.vault.set(cloudflareSecretKeys.apiToken, 'cf-token-abcdef-123456');
    h.net.rules['h-landing/duo/expose'] = {
      out: ['token is cf-token-abcdef-123456', '::fact::public_ipv4=1.2.3.4', '::result::ok'],
    };
    const res = await h.orch.run(duoPlan());
    expect(res.ok).toBe(true);
    const log = readFileSync(res.logFile as string, 'utf8');
    expect(log).not.toContain('cf-token-abcdef-123456');
    expect(log).toContain('{{secret:cloudflareApiToken}}');
  });

  it('stage 的 when 为假：整个 stage 记 skipped；为真则执行', async () => {
    const h = await harness();
    h.net.rules['h-landing/duo/expose'] = { out: ['::fact::public_ipv4=1.2.3.4', '::result::ok'] };
    const res = await h.orch.run(duoPlan());
    expect(res.ok).toBe(true);
    expect(res.state.steps['landing:duo/gated-a']?.status).toBe('skipped');
    expect(res.state.steps['landing:duo/gated-b']?.status).toBe('skipped');
    expect(h.net.calls.get('h-landing/duo/gated-a')).toBeUndefined();

    const h2 = await harness();
    h2.net.rules['h-landing/duo/expose'] = h.net.rules['h-landing/duo/expose'] as Rule;
    const res2 = await h2.orch.run(duoPlan({ inputs: { gate: 'true' } }));
    expect(res2.state.steps['landing:duo/gated-a']?.status).toBe('ok');
    expect(h2.net.calls.get('h-landing/duo/gated-b')).toBe(1);
  });

  it('日志：多角色时文本行带 [role]，events.jsonl 的 step_start 有 role 且 total 按角色计', async () => {
    const h = await harness();
    h.net.rules['h-landing/duo/expose'] = { out: ['::fact::public_ipv4=1.2.3.4', '::result::ok'] };
    const res = await h.orch.run(duoPlan());
    const log = readFileSync(res.logFile as string, 'utf8');
    expect(log).toMatch(/\[relay\] ==> \[1\/5\] tmod\/probe\/probe/);
    expect(log).toMatch(/\[landing\] <== duo\/expose ok/);
    expect(log).toMatch(/\[relay\] \[duo\/connect\]/);
    const events = readFileSync(res.logFile?.replace(/\.log$/, '.events.jsonl') as string, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const starts = events.filter((e) => e.type === 'step_start');
    expect(starts.every((e) => typeof e.role === 'string')).toBe(true);
    // relay：prepare 3 + relay 1 + finish(local) 1 = 5；landing：3 + 1 + gated 2 = 6
    expect(starts.find((e) => e.role === 'relay')?.total).toBe(5);
    expect(starts.find((e) => e.role === 'landing')?.total).toBe(6);
    const runStart = events.find((e) => e.type === 'run_start');
    expect(runStart).toMatchObject({
      plan: 'duo-plan',
      hosts: { relay: 'h-relay', landing: 'h-landing' },
    });
  });

  it('SSH 断线：重连后重跑这一步', async () => {
    const h = await harness();
    h.net.rules['h-relay/duo/prep'] = (_s, n) => (n === 1 ? { disconnect: true } : {});
    h.net.rules['h-landing/duo/expose'] = { out: ['::fact::public_ipv4=1.2.3.4', '::result::ok'] };
    const res = await h.orch.run(duoPlan());
    expect(res.ok).toBe(true);
    expect(h.net.calls.get('h-relay/duo/prep')).toBe(2);
    expect(h.net.connects).toBe(3);
  });

  it('from / only：角色选择与歧义报错', async () => {
    const h = await harness();
    h.net.rules['h-landing/duo/expose'] = { out: ['::fact::public_ipv4=1.2.3.4', '::result::ok'] };
    expect((await h.orch.run(duoPlan())).ok).toBe(true);

    await expect(h.orch.run(duoPlan(), { only: 'prep' })).rejects.toThrow(/角色/);
    await expect(h.orch.run(duoPlan(), { only: 'nope' })).rejects.toThrow(/没有步骤/);

    h.net.calls.clear();
    const only = await h.orch.run(duoPlan(), { only: 'landing:prep' });
    expect(only.ok).toBe(true);
    expect([...h.net.calls.keys()]).toEqual(['h-landing/duo/prep']);
    expect(only.state.completedAt).toBeUndefined();

    h.net.calls.clear();
    const only2 = await h.orch.run(duoPlan(), { only: 'expose' });
    expect(only2.ok).toBe(true);
    expect([...h.net.calls.keys()]).toEqual(['h-landing/duo/expose']);

    h.net.calls.clear();
    const from = await h.orch.run(duoPlan(), { from: 'relay:connect' });
    expect(from.ok).toBe(true);
    expect([...h.net.calls.keys()]).toEqual(['h-relay/duo/connect']);
  });

  it('计划与方案不一致时抛出中文错误并列出全部', async () => {
    const h = await harness();
    await expect(
      h.orch.run(duoPlan({ hosts: { relay: 'nope', landing: 'nope2' } })),
    ).rejects.toThrow(/找不到主机：nope（[\s\S]*找不到主机：nope2/);
  });
});

describe('refFor / DeploymentStore', () => {
  it('单角色按主机+方案，多角色按计划名', async () => {
    const h = await harness();
    const duo = loadScheme('duo', h.root);
    const uno = loadScheme('uno', h.root);
    expect(refFor(duoPlan(), duo)).toEqual({ planName: 'duo-plan' });
    const unoPlan = PlanSchema.parse({
      schemaVersion: 2,
      topology: 'single',
      name: 'x',
      scheme: 'uno',
      hosts: { main: 'solo' },
      systemState: { solo: 'fresh' },
    });
    expect(refFor(unoPlan, uno)).toEqual({ hostId: 'solo', schemeId: 'uno' });
    expect(h.deployments.deploymentDir({ planName: 'p' })).toBe(
      join(h.dir, 'deployments', '_plans', 'p'),
    );
    expect(h.deployments.outputsDir('a', 'b')).toBe(
      join(h.dir, 'deployments', 'a', 'b', 'outputs'),
    );
  });
});

describe('HostStore 保留名', () => {
  it('拒绝 _plans 作为主机 id', () => {
    const hosts = new HostStore(mkdtempSync(join(tmpdir(), 'vp-hs-')));
    const rec: HostRecord = {
      id: '_plans',
      address: '1.1.1.1',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    };
    expect(() => hosts.upsert(rec)).toThrow(/保留/);
    expect(hosts.get('_plans')).toBeUndefined();
    hosts.upsert({ ...rec, id: 'ok-host' });
    expect(hosts.get('ok-host')).toBeDefined();
  });
});

const EXPOSE: Rule = { out: ['::fact::public_ipv4=1.2.3.4', '::result::ok'] };

/** 按脚本调用 remote_exec / give_up 的假 agent，记录收到的提示词。 */
function commandAgent(command: string, prompts: string[] = []): AgentRuntime {
  return {
    name: 'fake',
    async run(opts) {
      prompts.push(`${opts.systemPrompt}\n${opts.userPrompt}`);
      const tool = (n: string) => opts.tools.find((t) => t.name === n);
      try {
        await tool('remote_exec')?.execute({ command, reason: 'test' });
      } catch {
        // 被拒绝时继续放弃
      }
      await tool('give_up')?.execute({ category: 'needs_user', reason: 'r', user_action: 'u' });
      return { stopReason: 'terminated', turns: 1 };
    },
  };
}

describe('agent 与同名密钥（on: [relay, landing]）', () => {
  it('占位符带角色前缀：本角色的能还原，别的角色的保持原样', async () => {
    const prompts: string[] = [];
    const h = await harness(async () =>
      commandAgent('echo {{secret:relay.shared}} {{secret:landing.shared}}', prompts),
    );
    h.net.rules['h-relay/tmod/probe/probe'] = FAIL;
    h.net.rules['h-landing/tmod/probe/probe'] = FAIL;
    await h.orch.run(duoPlan({ scheme: 'dup' }), { noAgent: false });
    const relayVal = (await h.vault.get('deploy/h-relay/dup/shared')) as string;
    const landVal = (await h.vault.get('deploy/h-landing/dup/shared')) as string;
    expect(relayVal).not.toBe(landVal);
    const adhoc = h.net.scripts.filter((x) => x.stepId === '?');
    const relay = adhoc.find((x) => x.hostId === 'h-relay')?.stdin ?? '';
    const landing = adhoc.find((x) => x.hostId === 'h-landing')?.stdin ?? '';
    expect(relay).toContain(`echo ${relayVal} {{secret:landing.shared}}`);
    expect(landing).toContain(`echo {{secret:relay.shared}} ${landVal}`);
    expect(relay).not.toContain(landVal);
    expect(landing).not.toContain(relayVal);
  });
});

describe('agent 只能使用本角色的密钥', () => {
  it('占位符列表不含其他角色的密钥和 SSH 密码，其他角色的占位符不会被还原', async () => {
    const prompts: string[] = [];
    const h = await harness(async () =>
      commandAgent(
        'echo {{secret:landSecret}} {{secret:sshPassword.landing}} {{secret:sshPassword.relay}} {{secret:relaySecret}}',
        prompts,
      ),
    );
    h.net.rules['h-relay/tmod/probe/probe'] = FAIL;
    h.net.rules['h-landing/tmod/probe/probe'] = FAIL;
    await h.orch.run(duoPlan(), { noAgent: false });
    const adhoc = h.net.scripts.filter((x) => x.stepId === '?');
    const relay = adhoc.find((x) => x.hostId === 'h-relay')?.stdin ?? '';
    const landing = adhoc.find((x) => x.hostId === 'h-landing')?.stdin ?? '';
    const landSecret = (await h.vault.get('deploy/h-landing/duo/landSecret')) as string;
    const relaySecret = (await h.vault.get('deploy/h-relay/duo/relaySecret')) as string;

    expect(relay).toContain(relaySecret);
    expect(relay).not.toContain(landSecret);
    expect(relay).toContain('{{secret:landSecret}}');
    expect(relay).not.toContain('pw-h-landing-secret');
    expect(relay).not.toContain('pw-h-relay-secret');
    expect(relay).toContain('{{secret:sshPassword.landing}}');
    expect(landing).toContain(landSecret);
    expect(landing).not.toContain(relaySecret);
    expect(landing).not.toContain('pw-h-landing-secret');

    expect(prompts).toHaveLength(2);
    const relayPrompt = prompts.find((p) => p.includes('{{secret:relaySecret}}')) as string;
    expect(relayPrompt).not.toContain('{{secret:landSecret}}');
    expect(relayPrompt).not.toContain('sshPassword');
  });
});

describe('复用上次状态时检查计划变化', () => {
  it('换了主机：续跑和 --from / --only 都要求 --fresh', async () => {
    const h = await harness();
    h.net.rules['h-landing/duo/expose'] = EXPOSE;
    expect((await h.orch.run(duoPlan())).ok).toBe(true);
    const plan2 = duoPlan({
      hosts: { relay: 'h-relay', landing: 'h-relay2' },
      systemState: { 'h-relay': 'fresh', 'h-relay2': 'fresh' },
    });
    await expect(h.orch.run(plan2, { resume: true })).rejects.toThrow(/landing.*--fresh/);
    await expect(h.orch.run(plan2, { only: 'relay:connect' })).rejects.toThrow(/--fresh/);
    // 重新开始时依赖落地机的中转步骤会重跑
    h.net.calls.clear();
    h.net.rules['h-relay2/duo/expose'] = EXPOSE;
    expect((await h.orch.run(plan2)).ok).toBe(true);
    expect(h.net.calls.get('h-relay/duo/connect')).toBe(1);
  });

  it('方案变了：要求 --fresh', async () => {
    const h = await harness();
    h.net.rules['h-landing/duo/expose'] = EXPOSE;
    expect((await h.orch.run(duoPlan())).ok).toBe(true);
    const dir = h.deployments.deploymentDir({ planName: 'duo-plan' });
    const file = join(dir, 'state.json');
    const st = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...st, schemeId: 'other' }));
    await expect(h.orch.run(duoPlan(), { resume: true })).rejects.toThrow(/--fresh/);
  });
});

describe('deploy() 兼容层的输入', () => {
  it('丢弃方案没有的输入并提示；plan 路径保持严格', async () => {
    const h = await harness();
    const res = await h.orch.deploy({
      hostId: 'solo',
      schemeId: 'uno',
      inputs: { bogus: '1' },
    });
    expect(res.ok).toBe(true);
    expect(res.state.inputs).toEqual({});
    expect(h.ui.lines.some((l) => l.startsWith('warn') && l.includes('bogus'))).toBe(true);
    await expect(h.orch.run(duoPlan({ inputs: { bogus: '1' } }))).rejects.toThrow(/bogus/);
  });
});

describe('--only / --from 与 stage', () => {
  it('stage 里没有被选中的步骤时不求值 stage 的 when', async () => {
    const h = await harness();
    const full = await h.orch.deploy({ hostId: 'solo', schemeId: 'whn', inputs: {} });
    expect(full.ok).toBe(false);
    expect(full.message).toMatch(/条件无法求值/);
    const only = await h.orch.deploy({
      hostId: 'solo',
      schemeId: 'whn',
      inputs: {},
      only: 'a1',
    });
    expect(only.ok).toBe(true);
    expect(only.message).toBeUndefined();
  });

  it('--from：起点所在 stage 只跑起点角色，之后的 stage 全部角色照常', async () => {
    const h = await harness();
    h.net.rules['h-landing/duo/expose'] = EXPOSE;
    expect((await h.orch.run(duoPlan())).ok).toBe(true);
    h.net.calls.clear();
    const res = await h.orch.run(duoPlan(), { from: 'relay:prep2' });
    expect(res.ok).toBe(true);
    expect([...h.net.calls.keys()].sort()).toEqual(
      ['h-landing/duo/expose', 'h-relay/duo/connect', 'h-relay/duo/prep2'].sort(),
    );
  });
});

describe('失败角色与中断', () => {
  it('landing 失败：failedRole=landing；relay 仍跑完本 stage', async () => {
    const h = await harness();
    h.net.rules['h-landing/tmod/probe/probe'] = FAIL;
    const res = await h.orch.run(duoPlan());
    expect(res.failedRole).toBe('landing');
    expect(h.ui.lines).toContain('end relay:duo/prep2 ok');
  });

  it('两个角色同时失败：取 stage 里排在前面的角色（relay）', async () => {
    const h = await harness();
    h.net.rules['h-landing/tmod/probe/probe'] = FAIL;
    h.net.rules['h-relay/tmod/probe/probe'] = FAIL;
    const res = await h.orch.run(duoPlan());
    expect(res.failedRole).toBe('relay');
    expect(res.state.steps['landing:tmod/probe/probe']?.status).toBe('failed');
    expect(res.state.steps['relay:tmod/probe/probe']?.status).toBe('failed');
  });

  it('多角色中途 abort：本 stage 的其他角色停下，状态保存，下一 stage 不开始', async () => {
    const h = await harness();
    const ctl = new AbortController();
    h.net.rules['h-relay/duo/prep'] = () => {
      ctl.abort();
      return {};
    };
    const res = await h.orch.run(duoPlan(), { signal: ctl.signal });
    expect(res.ok).toBe(false);
    expect(res.aborted).toBe(true);
    expect(h.net.calls.get('h-landing/duo/expose')).toBeUndefined();
    const saved = h.deployments.load({ planName: 'duo-plan' });
    expect(saved?.steps['relay:duo/prep']?.status).toBe('ok');
    expect(saved?.steps['relay:duo/prep2']).toBeUndefined();
  });
});

describe('提问串行化', () => {
  it('两个 agent 同时 confirm：第二个在第一个返回前不会被调用，文案带角色和主机', async () => {
    class SlowUi extends SilentUi {
      active = 0;
      maxActive = 0;
      readonly asked: string[] = [];
      override async confirm(message: string): Promise<boolean> {
        this.active++;
        this.maxActive = Math.max(this.maxActive, this.active);
        this.asked.push(message);
        await sleep(30);
        this.active--;
        return true;
      }
    }
    const ui = new SlowUi();
    const h = await harness(async () => commandAgent('ufw disable'), ui);
    h.net.rules['h-relay/tmod/probe/probe'] = FAIL;
    h.net.rules['h-landing/tmod/probe/probe'] = FAIL;
    await h.orch.run(duoPlan());
    expect(ui.asked).toHaveLength(2);
    expect(ui.maxActive).toBe(1);
    expect(ui.asked.some((m) => m.includes('[relay] root@10.0.0.1'))).toBe(true);
    expect(ui.asked.some((m) => m.includes('[landing] root@10.0.0.2'))).toBe(true);
  });
});

describe('转发给 Ui 的文本已脱敏（CLI 终端输出同样安全）', () => {
  const TOKEN = 'cf-token-abcdef-123456';

  it('stepLog / stepEnd 的错误与警告 / info / warn / agentEvent 都不含密钥；原 outcome 不被修改', async () => {
    class SpyUi extends SilentUi {
      all: string[] = [];
      outcomes: StepOutcome[] = [];
      stepLog(_s: unknown, line: string) {
        this.all.push(line);
      }
      stepEnd(_s: unknown, o: StepOutcome) {
        this.outcomes.push(o);
        this.all.push(JSON.stringify(o));
      }
      info(m: string) {
        this.all.push(m);
      }
      warn(m: string) {
        this.all.push(m);
      }
      agentEvent(e: AgentEvent) {
        this.all.push(JSON.stringify(e));
      }
    }
    const ui = new SpyUi();
    const agent: AgentRuntime = {
      name: 'fake',
      async run(opts) {
        opts.onEvent?.({ type: 'text', text: `看到 ${TOKEN}` });
        opts.onEvent?.({
          type: 'tool_start',
          name: 'remote_exec',
          args: { command: `echo ${TOKEN}` },
        });
        opts.onEvent?.({ type: 'tool_end', name: 'remote_exec', isError: false, text: TOKEN });
        opts.onEvent?.({ type: 'error', message: `boom ${TOKEN}` });
        await opts.tools
          .find((t) => t.name === 'give_up')
          ?.execute({ category: 'needs_user', reason: 'r', user_action: 'u' });
        return { stopReason: 'terminated', turns: 1 };
      },
    };
    const h = await harness(async () => agent, ui);
    await h.vault.set(cloudflareSecretKeys.apiToken, TOKEN);
    h.net.rules['h-landing/duo/expose'] = {
      code: 1,
      out: [`echo ${TOKEN}`, `::warn::w ${TOKEN}`, `::error::E_LEAK::bad ${TOKEN}`],
    };
    await h.orch.run(duoPlan(), { noAgent: false });
    expect(ui.all.length).toBeGreaterThan(0);
    expect(ui.all.join('\n')).not.toContain(TOKEN);
    expect(ui.all.join('\n')).toContain('{{secret:cloudflareApiToken}}');
  });
});

describe('界面接入点：runId 与 bindRedactor', () => {
  it('RunOptions.runId 决定日志 / 事件文件名；deploy 的 runId 同样透传', async () => {
    const h = await harness();
    const res = await h.orch.run(
      PlanSchema.parse({
        schemaVersion: 2,
        topology: 'single',
        name: 'x',
        scheme: 'uno',
        hosts: { main: 'solo' },
        systemState: { solo: 'fresh' },
      }),
      { runId: 'ui-run-1' },
    );
    expect(res.logFile).toContain('ui-run-1.log');
    const res2 = await h.orch.deploy({
      hostId: 'solo',
      schemeId: 'uno',
      inputs: {},
      runId: 'ui-run-2',
    });
    expect(res2.logFile).toContain('ui-run-2.log');
  });

  it('运行开始时把脱敏器交给 Ui（含方案密钥）', async () => {
    class BindUi extends SilentUi {
      redactor?: { redact(s: string): string };
      bindRedactor(r: { redact(s: string): string }) {
        this.redactor = r as never;
      }
    }
    const ui = new BindUi();
    const h = await harness(undefined, ui);
    await h.orch.deploy({ hostId: 'solo', schemeId: 'uno', inputs: {} });
    const token = (await h.vault.get('deploy/solo/uno/token')) as string;
    expect(token).toBeTruthy();
    expect(ui.redactor?.redact(`x ${token} y`)).not.toContain(token);
  });
});

describe('排错模型的 API Key 也会被打码', () => {
  const API_KEY = 'sk-live-1234567890abcdef';

  it('agent 的输出里出现 API Key 时，UI 文本和日志里都是占位符', async () => {
    class SpyUi extends SilentUi {
      all: string[] = [];
      stepLog(_s: unknown, line: string) {
        this.all.push(line);
      }
      info(m: string) {
        this.all.push(m);
      }
      warn(m: string) {
        this.all.push(m);
      }
      agentEvent(e: AgentEvent) {
        this.all.push(JSON.stringify(e));
      }
    }
    const ui = new SpyUi();
    const agent: AgentRuntime = {
      name: 'fake',
      redactValues: () => [API_KEY],
      async run(opts) {
        opts.onEvent?.({ type: 'text', text: `我的 key 是 ${API_KEY}` });
        await opts.tools
          .find((t) => t.name === 'give_up')
          ?.execute({ category: 'needs_user', reason: 'r', user_action: 'u' });
        return { stopReason: 'terminated', turns: 1 };
      },
    };
    const h = await harness(async () => agent, ui);
    h.net.rules['h-landing/duo/expose'] = { code: 1, out: ['::error::E_LEAK::bad'] };
    await h.orch.run(duoPlan(), { noAgent: false });
    expect(ui.all.length).toBeGreaterThan(0);
    expect(ui.all.join('\n')).not.toContain(API_KEY);
    expect(ui.all.join('\n')).toContain('{{secret:agentApiKey}}');
  });
});
