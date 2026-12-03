import { cpSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ssh2 from 'ssh2';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { deliveryDir, deliveryNameFor } from '../delivery/bundle.js';
import { type Plan, PlanSchema } from '../plan/types.js';
import type { StepOutcome } from '../playbook/output.js';
import type { ResolvedStep } from '../playbook/types.js';
import { Redactor } from '../secrets/redact.js';
import type { SshTarget } from '../ssh/client.js';
import { hostSecretKeys } from '../store/hosts.js';
import type { RunContext } from './context.js';
import { generateValidKeyPair } from './local-actions.js';
import { runStep } from './runner.js';

const { utils } = ssh2;

import { addScheme, baseTestRoot, makeHarness } from './test-helpers.js';

type Harness = Awaited<ReturnType<typeof makeHarness>>;

async function unitHarness(): Promise<Harness> {
  return makeHarness({ root: baseTestRoot(), hosts: { solo: '10.0.0.3' } });
}

/** 手工拼一个够本地动作用的上下文（本地动作只用到这些字段）。 */
function fakeCtx(
  h: Harness,
  o: { hostId?: string; role?: string; redactor?: Redactor } = {},
): RunContext {
  const host = h.hosts.require(o.hostId ?? 'solo');
  const role = o.role ?? 'main';
  const revealer = new Redactor();
  const ctx = {
    role,
    host,
    roleHosts: { [role]: host },
    facts: {},
    secrets: {},
    redactor: o.redactor ?? new Redactor(),
    revealer,
    vault: h.vault,
    hosts: h.hosts,
    connectWith: (t: SshTarget) => h.net.connect(t),
    state: {
      planName: 'p',
      hosts: { [role]: host.id },
      schemeId: 'single-3xui',
      inputs: {},
      facts: { main: {} },
    },
    scheme: { lock: {}, def: { hosts: ['main'] } },
    security: {},
    log: () => {},
  };
  return ctx as unknown as RunContext;
}

function localStep(action: string, withRaw: Record<string, string> = {}): ResolvedStep {
  return {
    key: `t/${action}`,
    title: action,
    kind: 'local',
    localAction: action,
    risk: 'safe',
    timeoutSec: 30,
    estimateSec: 1,
    osAdapter: false,
    withRaw,
    origin: { id: 't', version: '1' },
  } as unknown as ResolvedStep;
}

const run = (ctx: RunContext, action: string, withRaw?: Record<string, string>) =>
  runStep(ctx, localStep(action, withRaw));

describe('ssh-keygen', () => {
  it('新生成：保存到密钥库，注释含主机和日期，公钥进 secrets，私钥只进脱敏器', async () => {
    const h = await unitHarness();
    const ctx = fakeCtx(h);
    const r = await run(ctx, 'ssh-keygen');
    expect(r.status).toBe('ok');
    const priv = await h.vault.get(hostSecretKeys.sshPrivateKey('solo'));
    const pub = await h.vault.get(hostSecretKeys.sshPublicKey('solo'));
    expect(priv).toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(pub).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ vps-pilot@solo-\d{8}$/);
    expect(ctx.secrets.sshPublicKey).toBe(pub);
    // 私钥：能被脱敏，但 revealer 不认识（agent 不能使用私钥）
    expect(ctx.redactor.redact(priv as string)).toBe('{{secret:sshPrivateKey.main}}');
    expect(ctx.revealer.names()).toEqual(['sshPublicKey']);
    expect(ctx.revealer.reveal('{{secret:sshPrivateKey}}')).toBe('{{secret:sshPrivateKey}}');
    expect(ctx.secrets.sshPrivateKey).toBeUndefined();
  });

  it('库里已有就沿用，结果 satisfied，不重新生成', async () => {
    const h = await unitHarness();
    await run(fakeCtx(h), 'ssh-keygen');
    const before = await h.vault.get(hostSecretKeys.sshPrivateKey('solo'));
    const ctx = fakeCtx(h);
    const r = await run(ctx, 'ssh-keygen');
    expect(r.status).toBe('satisfied');
    expect(await h.vault.get(hostSecretKeys.sshPrivateKey('solo'))).toBe(before);
    expect(ctx.secrets.sshPublicKey).toBe(await h.vault.get(hostSecretKeys.sshPublicKey('solo')));
    expect(ctx.redactor.redact(before as string)).toBe('{{secret:sshPrivateKey.main}}');
  });

  it('只有私钥没有公钥：从私钥推出公钥补回，不重新生成', async () => {
    const h = await unitHarness();
    await run(fakeCtx(h), 'ssh-keygen');
    const priv = (await h.vault.get(hostSecretKeys.sshPrivateKey('solo'))) as string;
    const pub = (await h.vault.get(hostSecretKeys.sshPublicKey('solo'))) as string;
    await h.vault.delete(hostSecretKeys.sshPublicKey('solo'));
    const ctx = fakeCtx(h);
    const r = await run(ctx, 'ssh-keygen');
    expect(r.status).toBe('satisfied');
    expect(await h.vault.get(hostSecretKeys.sshPrivateKey('solo'))).toBe(priv);
    expect(await h.vault.get(hostSecretKeys.sshPublicKey('solo'))).toBe(pub);
    expect(ctx.secrets.sshPublicKey).toBe(pub);
  });

  it('两个角色都生成密钥：任一私钥出现在日志里都会被脱敏', async () => {
    const h = await makeHarness({
      root: baseTestRoot(),
      hosts: { a: '10.0.0.4', b: '10.0.0.5' },
    });
    const shared = new Redactor();
    await run(fakeCtx(h, { hostId: 'a', role: 'a', redactor: shared }), 'ssh-keygen');
    await run(fakeCtx(h, { hostId: 'b', role: 'b', redactor: shared }), 'ssh-keygen');
    const privA = (await h.vault.get(hostSecretKeys.sshPrivateKey('a'))) as string;
    const privB = (await h.vault.get(hostSecretKeys.sshPrivateKey('b'))) as string;
    expect(privA).not.toBe(privB);
    expect(shared.redact(`x ${privA} y`)).not.toContain('PRIVATE KEY');
    expect(shared.redact(`x ${privB} y`)).not.toContain('PRIVATE KEY');
  });
});

describe('generateValidKeyPair', () => {
  it('第一次生成的私钥无法解析：重新生成，返回能解析的密钥', () => {
    // 每次都现生成一把新钥匙：ssh2 生成的私钥有约 0.5% 的概率无法 parseKey，
    // 用同一把钥匙反复重试会让这个用例偶发失败（generateValidKeyPair 内部本来就会重试）。
    let calls = 0;
    let last: { private: string; public: string } | undefined;
    const pair = generateValidKeyPair('c', () => {
      calls++;
      last =
        calls === 1
          ? { private: 'not a key', public: 'x' }
          : utils.generateKeyPairSync('ed25519', { comment: 'c' });
      return last;
    });
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(pair).toBe(last); // 返回的就是最后生成的那把
    const parsed = utils.parseKey(pair.private);
    expect(parsed).not.toBeInstanceOf(Error);
    // 生产逻辑的成功条件是“能解析”且“能推出公钥”，两条都要断言
    expect(() => (parsed as { getPublicSSH(): unknown }).getPublicSSH()).not.toThrow();
  });
  it('一直是坏密钥：报错而不是死循环', () => {
    let calls = 0;
    expect(() =>
      generateValidKeyPair(
        'c',
        () => {
          calls++;
          return { private: 'bad', public: 'x' };
        },
        3,
      ),
    ).toThrow(/无法解析/);
    expect(calls).toBe(3);
  });
});

describe('ssh-key-switch', () => {
  it('成功：主机记录改为 vault-key，ctx 同步，事实 ssh_key_verified=1，密码保留', async () => {
    const h = await unitHarness();
    const ctx = fakeCtx(h);
    await run(ctx, 'ssh-keygen');
    const r = await run(ctx, 'ssh-key-switch');
    expect(r.status).toBe('ok');
    expect(r.facts.ssh_key_verified).toBe('1');
    expect(h.hosts.require('solo').auth).toBe('vault-key');
    expect(ctx.host.auth).toBe('vault-key');
    expect(ctx.roleHosts.main?.auth).toBe('vault-key');
    expect(await h.vault.get(hostSecretKeys.sshPassword('solo'))).toBe('pw-solo-secret');
    const t = h.net.targets.at(-1);
    expect(t?.privateKey).toContain('OPENSSH PRIVATE KEY');
    expect(t?.password).toBeUndefined();
  });

  it('失败：E_SSH_KEY_LOGIN，不修改主机记录', async () => {
    const h = await unitHarness();
    const ctx = fakeCtx(h);
    await run(ctx, 'ssh-keygen');
    h.net.rejectConnect = () => 'All configured authentication methods failed';
    const r = await run(ctx, 'ssh-key-switch');
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('E_SSH_KEY_LOGIN');
    expect(r.error?.message).toContain('公钥');
    expect(h.hosts.require('solo').auth).toBe('password');
    expect(ctx.host.auth).toBe('password');
  });

  it('缺少私钥：E_SSH_KEY_LOGIN', async () => {
    const h = await unitHarness();
    const r = await run(fakeCtx(h), 'ssh-key-switch');
    expect(r.error?.code).toBe('E_SSH_KEY_LOGIN');
  });

  it('已是 vault-key：只验证连接，satisfied，仍输出事实', async () => {
    const h = await unitHarness();
    const ctx = fakeCtx(h);
    await run(ctx, 'ssh-keygen');
    await run(ctx, 'ssh-key-switch');
    const r = await run(ctx, 'ssh-key-switch');
    expect(r.status).toBe('satisfied');
    expect(r.facts.ssh_key_verified).toBe('1');
  });

  it('关密码登录之前把私钥导出到交付包（并校验能解析）', async () => {
    const h = await unitHarness();
    const ctx = fakeCtx(h);
    await run(ctx, 'ssh-keygen');
    const r = await run(ctx, 'ssh-key-switch');
    expect(r.status).toBe('ok');
    const priv = (await h.vault.get(hostSecretKeys.sshPrivateKey('solo'))) as string;
    const dir = deliveryDir(
      deliveryNameFor({ planName: 'p', hosts: { main: 'solo' }, schemeId: 'single-3xui' }),
    );
    const file = join(dir, '私钥', 'solo_ed25519');
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8')).toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(readFileSync(file, 'utf8')).toContain(priv.split('\n')[1] as string);
    // 日志里不能出现私钥内容
    expect(r.log.join('\n')).not.toContain('BEGIN OPENSSH PRIVATE KEY');
  });

  it('私钥无法解析：不导出也不关密码登录', async () => {
    const h = await unitHarness();
    const ctx = fakeCtx(h);
    await run(ctx, 'ssh-keygen');
    await h.vault.set(hostSecretKeys.sshPrivateKey('solo'), '这不是一把钥匙');
    const r = await run(ctx, 'ssh-key-switch');
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('E_SSH_KEY_EXPORT');
    expect(r.error?.message).toContain('没有关闭密码登录');
  });
});

describe('ssh-port-probe', () => {
  async function keyHost() {
    const h = await unitHarness();
    const ctx = fakeCtx(h);
    await run(ctx, 'ssh-keygen');
    await run(ctx, 'ssh-key-switch');
    return { h, ctx };
  }

  it('连不上：E_SSH_PORT_BLOCKED，提示放行安全组与 --resume，不改主机记录', async () => {
    const { h, ctx } = await keyHost();
    h.net.rejectConnect = (t) => (t.port === 2222 ? 'connect ETIMEDOUT' : undefined);
    const r = await run(ctx, 'ssh-port-probe', { newPort: '2222', retryDelayMs: '0' });
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('E_SSH_PORT_BLOCKED');
    expect(h.net.targets.filter((t) => t.port === 2222)).toHaveLength(3);
    expect(r.error?.message).toContain('安全组');
    expect(r.error?.message).toContain('TCP 2222');
    expect(r.error?.message).toContain('--resume');
    expect(r.error?.message).toContain('当前连接用的端口未被关闭');
    expect(r.error?.message).not.toContain('没有失联');
    expect(h.hosts.require('solo').sshPort).toBe(22);
    expect(ctx.host.sshPort).toBe(22);
  });

  it('前两次失败、第三次成功：通过', async () => {
    const { h, ctx } = await keyHost();
    let n = 0;
    h.net.rejectConnect = (t) =>
      t.port === 2222 && ++n <= 2 ? 'Connection lost before handshake' : undefined;
    const r = await run(ctx, 'ssh-port-probe', { newPort: '2222', retryDelayMs: '0' });
    expect(r.status).toBe('ok');
    expect(h.hosts.require('solo').sshPort).toBe(2222);
  });

  it('三次都中途断开：提示本机网络 / 代理，不是只说安全组', async () => {
    const { h, ctx } = await keyHost();
    h.net.rejectConnect = (t) => (t.port === 2222 ? 'Connection lost before handshake' : undefined);
    const r = await run(ctx, 'ssh-port-probe', { newPort: '2222', retryDelayMs: '0' });
    expect(r.error?.code).toBe('E_SSH_PORT_BLOCKED');
    expect(r.error?.message).toContain('本机网络或代理');
    expect(r.error?.message).toContain('--resume');
    expect(r.error?.message).toContain('TCP 2222');
    expect(h.hosts.require('solo').sshPort).toBe(22);
  });

  it('成功：主机记录改为新端口，ctx 同步，事实 ssh_port_verified=1，用的是密钥', async () => {
    const { h, ctx } = await keyHost();
    const r = await run(ctx, 'ssh-port-probe', { newPort: '2222' });
    expect(r.status).toBe('ok');
    expect(r.facts.ssh_port_verified).toBe('1');
    expect(h.hosts.require('solo').sshPort).toBe(2222);
    expect(ctx.host.sshPort).toBe(2222);
    expect(ctx.roleHosts.main?.sshPort).toBe(2222);
    const t = h.net.targets.at(-1);
    expect(t?.port).toBe(2222);
    expect(t?.privateKey).toBeTruthy();
  });

  it('重跑：记录已是新端口且连通 → satisfied', async () => {
    const { ctx } = await keyHost();
    await run(ctx, 'ssh-port-probe', { newPort: '2222' });
    const r = await run(ctx, 'ssh-port-probe', { newPort: '2222' });
    expect(r.status).toBe('satisfied');
  });

  it('端口参数不合法', async () => {
    const { ctx } = await keyHost();
    expect((await run(ctx, 'ssh-port-probe', { newPort: '22' })).error?.code).toBe(
      'E_SSH_PORT_INVALID',
    );
    expect((await run(ctx, 'ssh-port-probe', { newPort: 'abc' })).error?.code).toBe(
      'E_SSH_PORT_INVALID',
    );
  });
});

// ---------------------------------------------------------------------------
// 编排器级：ssh-key → sshd-harden（→ ssh-port）
// ---------------------------------------------------------------------------

function flowRoot(): string {
  const root = baseTestRoot();
  cpSync(join(playbooksDir(), 'common'), join(root, 'common'), { recursive: true });
  cpSync(join(playbooksDir(), 'lib'), join(root, 'lib'), { recursive: true });
  addScheme(
    root,
    'keyflow',
    `id: keyflow
version: 0.0.1
title: 密钥流程
hosts: [main]
pipeline:
  - module: tmod/probe
  - module: common/ssh-key
  - module: common/sshd-harden
`,
    [],
  );
  addScheme(
    root,
    'portflow',
    `id: portflow
version: 0.0.1
title: 端口流程
hosts: [main]
pipeline:
  - module: tmod/probe
  - module: common/ssh-key
  - module: common/ssh-port
    with:
      newPort: "2222"
      retryDelayMs: "0"
`,
    [],
  );
  return root;
}

const planFor = (scheme: string): Plan =>
  PlanSchema.parse({
    schemaVersion: 2,
    topology: 'single',
    name: `${scheme}-plan`,
    scheme,
    hosts: { main: 'solo' },
    systemState: { solo: 'fresh' },
  });

function failedKey(res: { state: { steps: Record<string, { status: string }> } }): string[] {
  return Object.entries(res.state.steps)
    .filter(([, v]) => v.status === 'failed')
    .map(([k]) => k);
}

describe('编排器：ssh-key → sshd-harden', () => {
  it('结束后主机记录是 vault-key，之后的连接用私钥，公钥送进了安装脚本，私钥不进脚本和日志', async () => {
    const h = await makeHarness({ root: flowRoot(), hosts: { solo: '10.0.0.3' } });
    const res = await h.orch.run(planFor('keyflow'));
    expect(res.ok, res.message).toBe(true);
    expect(failedKey(res)).toEqual([]);
    expect(h.hosts.require('solo').auth).toBe('vault-key');

    const priv = (await h.vault.get(hostSecretKeys.sshPrivateKey('solo'))) as string;
    const pub = (await h.vault.get(hostSecretKeys.sshPublicKey('solo'))) as string;
    // 第一次连接用密码；之后（key-switch 的验证、ssh-recheck 的新连接）都用私钥
    expect(h.net.targets[0]?.password).toBeTruthy();
    expect(h.net.targets[0]?.privateKey).toBeUndefined();
    const keyed = h.net.targets.filter((t) => t.privateKey === priv);
    expect(keyed.length).toBeGreaterThanOrEqual(2);
    expect(h.net.targets.at(-1)?.privateKey).toBe(priv);
    expect(h.net.targets.at(-1)?.password).toBeUndefined();

    // 公钥通过 SECRET_SSH_PUBLIC_KEY 给了 install-key.sh；私钥不出现在任何脚本里
    const installScript = h.net.scripts.find((s) => s.stepId === 'common/ssh-key/install');
    expect(installScript?.stdin).toContain(pub.split(' ')[1] as string);
    for (const s of h.net.scripts) expect(s.stdin).not.toContain('PRIVATE KEY');

    const log = readFileSync(res.logFile as string, 'utf8');
    expect(log).not.toContain('PRIVATE KEY');
  });

  it('--resume 跳过 generate 时，install 仍能拿到库里的公钥', async () => {
    const h = await makeHarness({ root: flowRoot(), hosts: { solo: '10.0.0.3' } });
    // 第一次：让 install 失败，generate 已完成
    h.net.rules['solo/common/ssh-key/install'] = { code: 1, out: ['::error::E_SSH_KEY_USER::x'] };
    const first = await h.orch.run(planFor('keyflow'));
    expect(first.ok).toBe(false);
    h.net.rules = {};
    h.net.scripts.length = 0;
    const res = await h.orch.run(planFor('keyflow'), { resume: true });
    expect(res.ok, res.message).toBe(true);
    const pub = (await h.vault.get(hostSecretKeys.sshPublicKey('solo'))) as string;
    const install = h.net.scripts.find((s) => s.stepId === 'common/ssh-key/install');
    expect(install?.stdin).toContain(pub.split(' ')[1] as string);
  });
});

describe('编排器：E_SSH_PORT_BLOCKED 直接停下，不交给 agent', () => {
  it('提示用户放行安全组，不调用 agent，主机端口不变', async () => {
    let agentCalls = 0;
    const h = await makeHarness({
      root: flowRoot(),
      hosts: { solo: '10.0.0.3' },
      agent: async () => {
        agentCalls++;
        return null;
      },
    });
    h.net.rejectConnect = (t) => (t.port === 2222 ? 'connect ETIMEDOUT' : undefined);
    const res: { ok: boolean; failure?: StepOutcome; userAction?: string; message?: string } =
      await h.orch.run(planFor('portflow'));
    expect(res.ok).toBe(false);
    expect(res.failure?.error?.code).toBe('E_SSH_PORT_BLOCKED');
    expect(res.userAction).toContain('安全组');
    expect(agentCalls).toBe(0);
    expect(h.hosts.require('solo').sshPort).toBe(22);
  });
});

describe('编排器：ssh-port 成功路径', () => {
  it('add-port → probe → drop-old-port → ssh-recheck：主机记录改为新端口，recheck 用新端口和私钥', async () => {
    const h = await makeHarness({ root: flowRoot(), hosts: { solo: '10.0.0.3' } });
    const res = await h.orch.run(planFor('portflow'));
    expect(res.ok, res.message).toBe(true);
    expect(h.hosts.require('solo').sshPort).toBe(2222);
    const priv = (await h.vault.get(hostSecretKeys.sshPrivateKey('solo'))) as string;
    const stepIds = h.net.scripts.map((s) => s.stepId);
    const iAdd = stepIds.indexOf('common/ssh-port/add-port');
    const iDrop = stepIds.indexOf('common/ssh-port/drop-old-port');
    expect(iAdd).toBeGreaterThanOrEqual(0);
    expect(iDrop).toBeGreaterThan(iAdd);
    // probe 之后的新连接（含 ssh-recheck）都用新端口 + 私钥
    const last = h.net.targets.at(-1);
    expect(last?.port).toBe(2222);
    expect(last?.privateKey).toBe(priv);
    expect(last?.password).toBeUndefined();
  });
});

describe('编排器：E_SSH_RECHECK 直接停下，不交给 agent', () => {
  it('提示等待自动回滚，不调用 agent', async () => {
    let agentCalls = 0;
    const h = await makeHarness({
      root: flowRoot(),
      hosts: { solo: '10.0.0.3' },
      agent: async () => {
        agentCalls++;
        return null;
      },
    });
    // drop-old-port 执行之后，新端口的新连接失败（模拟 recheck 连不上）
    h.net.rejectConnect = (t) =>
      t.port === 2222 && h.net.scripts.some((s) => s.stepId === 'common/ssh-port/drop-old-port')
        ? 'connect ETIMEDOUT'
        : undefined;
    const res: { ok: boolean; failure?: StepOutcome; userAction?: string } = await h.orch.run(
      planFor('portflow'),
    );
    expect(res.ok).toBe(false);
    expect(res.failure?.error?.code).toBe('E_SSH_RECHECK');
    expect(res.userAction).toContain('自动回滚');
    expect(res.userAction).toContain('--from');
    expect(res.userAction).toContain('300');
    expect(agentCalls).toBe(0);
  });
});

describe('编排器：回滚计时中的失败不交给 agent', () => {
  it('drop-old-port 失败且 VPS 上有回滚定时器在计时：直接停下并提示', async () => {
    let agentCalls = 0;
    const h = await makeHarness({
      root: flowRoot(),
      hosts: { solo: '10.0.0.3' },
      agent: async () => {
        agentCalls++;
        return null;
      },
    });
    h.net.rules['solo/common/ssh-port/drop-old-port'] = {
      code: 1,
      out: ['::error::E_SSH_PORT_OLD_STILL_OPEN::22 仍在监听'],
    };
    h.net.pendingRollback.solo = ['vps-pilot-rollback-sshport.timer'];
    const res: { ok: boolean; failure?: StepOutcome; userAction?: string } = await h.orch.run(
      planFor('portflow'),
    );
    expect(res.ok).toBe(false);
    expect(res.failure?.error?.code).toBe('E_SSH_PORT_OLD_STILL_OPEN');
    expect(res.userAction).toContain('自动回滚');
    expect(agentCalls).toBe(0);
  });

  it('没有回滚在计时：照常交给 agent', async () => {
    let agentCalls = 0;
    const h = await makeHarness({
      root: flowRoot(),
      hosts: { solo: '10.0.0.3' },
      agent: async () => {
        agentCalls++;
        return null;
      },
    });
    h.net.rules['solo/common/ssh-port/drop-old-port'] = {
      code: 1,
      out: ['::error::E_SSH_PORT_OLD_STILL_OPEN::22 仍在监听'],
    };
    const res = await h.orch.run(planFor('portflow'));
    expect(res.ok).toBe(false);
    expect(agentCalls).toBe(1);
  });
});

describe('SSH 私钥逐行打码', () => {
  it('私钥的每一行单独出现时也会被脱敏', async () => {
    const h = await unitHarness();
    const ctx = fakeCtx(h);
    await run(ctx, 'ssh-keygen');
    const priv = (await h.vault.get(hostSecretKeys.sshPrivateKey('solo'))) as string;
    const bodyLine = priv.split('\n')[1] as string;
    expect(bodyLine.length).toBeGreaterThan(10);
    expect(ctx.redactor.redact(`看到 ${bodyLine}`)).not.toContain(bodyLine);
    expect(ctx.redactor.redact(`看到 ${bodyLine}`)).toContain(
      '{{secret:sshPrivateKey.main.line1}}',
    );
  });
});
