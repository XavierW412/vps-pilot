import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type DeploymentState,
  DeploymentStore,
  deploySecretKey,
  HostStore,
  hostSecretKeys,
  IncidentBook,
  loadScheme,
  MemoryMasterKey,
  Orchestrator,
  PlanStore,
  SilentUi,
  type SshLike,
  type SshTarget,
  Vault,
} from '@vps-pilot/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../env.js';

const autoSyncSubscription = vi.fn(async () => {});
vi.mock('./sub.js', () => ({
  autoSyncSubscription: (...args: unknown[]) => autoSyncSubscription(...(args as [])),
}));

const { exportRoleOf, planFromState, resolveRotateTarget, rotateInteractive, rotateKinds } =
  await import('./rotate.js');

function makeEnv(dir: string): Env {
  const vault = new Vault(join(dir, 'vault.json'), new MemoryMasterKey());
  return {
    dir,
    vault,
    hosts: new HostStore(dir),
    deployments: new DeploymentStore(dir),
    providers: {} as never,
    plans: new PlanStore(dir),
    incidents: new IncidentBook(join(dir, 'incidents')),
    agent: async () => null,
  };
}

const inputs = {
  inboundPort: '24680',
  realityTarget: 'www.microsoft.com',
  fingerprint: 'chrome',
  remark: 'vps-pilot-reality',
  timezone: 'auto',
  allowUntestedOs: 'false',
};

function stateOf(over: Partial<DeploymentState> = {}): DeploymentState {
  return {
    version: 2,
    planName: 'h1-single-3xui',
    schemeId: 'single-3xui',
    schemeVersion: '0.10.0',
    hosts: { main: 'h1' },
    inputs,
    security: {
      sshKeyLogin: true,
      disablePassword: true,
      fail2ban: true,
      sshPort: 22,
    },
    facts: { main: { os_family: 'apt', public_ipv4: '203.0.113.1' } },
    steps: {
      'main:single-3xui/add-inbound': { status: 'ok', at: '' },
      'main:single-3xui/add-hysteria2': { status: 'ok', at: '' },
      'main:single-3xui/panel-lockdown': { status: 'ok', at: '' },
    },
    secretNames: [],
    startedAt: '',
    updatedAt: '',
    completedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

/**
 * 假的 SSH：记录执行过的步骤，按需让某一步失败 / 抛异常 / 回显一行旧凭据。
 */
function fakeSsh(
  stepIds: string[],
  opts: { failStep?: string; throwOnConnect?: boolean; echo?: string } = {},
): (t: SshTarget) => Promise<SshLike> {
  return async () => {
    if (opts.throwOnConnect) throw new Error('SSH 连不上（模拟）');
    return {
      closed: false,
      hostKey: 'fake',
      async exec(command: string, o: { stdin?: string; onStdout?: (s: string) => void } = {}) {
        if (command === 'id -u') return { code: 0, stdout: '0\n', stderr: '' };
        const id = /export VP_STEP_ID=(\S+)/.exec(o.stdin ?? '')?.[1] ?? '?';
        stepIds.push(id);
        const failed = id === opts.failStep;
        const out = [
          ...(opts.echo ? [`[step] 回显 ${opts.echo}`] : []),
          ...(failed ? ['::error::E_TEST::故意失败'] : ['::result::ok']),
        ].join('\n');
        o.onStdout?.(`${out}\n`);
        return { code: failed ? 1 : 0, stdout: `${out}\n`, stderr: '' };
      },
      close() {},
      onClose() {},
      forwardLocal: async () => {
        throw new Error('不支持');
      },
    };
  };
}

describe('rotateKinds', () => {
  it('默认轮换节点凭据，不动面板', () => {
    expect(rotateKinds({})).toEqual(['reality', 'hy2', 'cdn']);
  });

  it('--include-panel 才带上面板', () => {
    expect(rotateKinds({ includePanel: true })).toContain('panel');
  });

  it('--only 指定种类；配合 --include-panel 时补上 panel', () => {
    expect(rotateKinds({ only: 'reality' })).toEqual(['reality']);
    expect(rotateKinds({ only: 'reality', includePanel: true })).toEqual(['reality', 'panel']);
  });
});

describe('exportRoleOf', () => {
  it('单机方案的导出步骤在 main 角色上', () => {
    expect(exportRoleOf(loadScheme('single-3xui'))).toBe('main');
  });

  it('中转方案的导出步骤是本地步骤（角色取 hosts[0]）', () => {
    expect(exportRoleOf(loadScheme('relay-landing'))).toBe('relay');
  });
});

describe('planFromState / resolveRotateTarget', () => {
  it('从部署状态还原出等价计划', () => {
    const plan = planFromState(stateOf(), 'h1');
    expect(plan.hosts).toEqual({ main: 'h1' });
    expect(plan.scheme).toBe('single-3xui');
    expect(plan.inputs.inboundPort).toBe('24680');
  });

  it('按主机名找到单机部署', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rot-cli-'));
    const env = makeEnv(dir);
    env.hosts.upsert({
      id: 'h1',
      address: '203.0.113.1',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    });
    env.deployments.save(stateOf());
    const target = resolveRotateTarget(env, 'h1');
    expect(target.hostId).toBe('h1');
    expect(target.scheme.def.id).toBe('single-3xui');
    expect(target.state.steps['main:single-3xui/add-inbound']?.status).toBe('ok');
  });

  it('部署开了 CDN 但找不到计划文件时明确报错（不静默跳过）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rot-cli-'));
    const env = makeEnv(dir);
    env.hosts.upsert({
      id: 'h1',
      address: '203.0.113.1',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    });
    env.deployments.save(
      stateOf({
        steps: {
          ...stateOf().steps,
          'main:single-3xui/add-cdn-inbound': { status: 'ok', at: '' },
        },
      }),
    );
    expect(() => resolveRotateTarget(env, 'h1')).toThrow(/计划文件/);
  });

  it('部署开了端口跳跃但找不到计划文件时明确报错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rot-cli-'));
    const env = makeEnv(dir);
    env.hosts.upsert({
      id: 'h1',
      address: '203.0.113.1',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    });
    env.deployments.save(
      stateOf({
        steps: {
          ...stateOf().steps,
          'main:single-3xui/hy2-port-hopping': { status: 'ok', at: '' },
        },
      }),
    );
    expect(() => resolveRotateTarget(env, 'h1')).toThrow(/计划文件/);
  });

  it('状态来自计划部署（planName 不是 deploy 那种）但计划文件没了：明确报错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rot-cli-'));
    const env = makeEnv(dir);
    env.hosts.upsert({
      id: 'h1',
      address: '203.0.113.1',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    });
    env.deployments.save(stateOf({ planName: 'jp' }));
    expect(() => resolveRotateTarget(env, 'h1')).toThrow(/计划文件/);
  });

  it('找不到计划或主机时明确报错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rot-cli-'));
    const env = makeEnv(dir);
    expect(() => resolveRotateTarget(env, 'nope')).toThrow(/找不到/);
  });
});

describe('rotateInteractive（假 SSH）', () => {
  beforeEach(() => {
    autoSyncSubscription.mockClear();
    process.exitCode = 0;
  });

  async function setup(opts: { failStep?: string; throwOnConnect?: boolean; echo?: string } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rot-cli-'));
    // 测试里不要把交付包写进真实的主目录
    process.env.VPS_PILOT_DELIVERY_DIR = join(dir, 'delivery');
    const env = makeEnv(dir);
    env.hosts.upsert({
      id: 'h1',
      address: '203.0.113.1',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    });
    env.deployments.save(stateOf());
    await env.vault.set(hostSecretKeys.sshPassword('h1'), 'ssh-pw');
    for (const [name, value] of [
      ['clientUuid', 'old-uuid-1111-2222-3333-444444444444'],
      ['realityPrivateKey', 'old-priv'],
      ['realityPublicKey', 'old-pub'],
      ['realityShortId', 'old-short'],
      ['hy2Password', 'old-hy2'],
    ]) {
      await env.vault.set(deploySecretKey('h1', 'single-3xui', name), value);
    }
    const stepIds: string[] = [];
    const orchestrator = new Orchestrator({
      vault: env.vault,
      hosts: env.hosts,
      deployments: env.deployments,
      incidents: env.incidents,
      ui: new SilentUi(),
      agent: async () => null,
      connect: fakeSsh(stepIds, opts),
    });
    return { dir, env, stepIds, orchestrator };
  }

  it('成功：凭据换新、跑过受影响的步骤、导出重新生成、订阅同步', async () => {
    const { env, stepIds, orchestrator } = await setup();
    await rotateInteractive(env, 'h1', { yes: true }, { orchestrator });
    const uuid = await env.vault.get(deploySecretKey('h1', 'single-3xui', 'clientUuid'));
    expect(uuid).toBeTruthy();
    expect(uuid).not.toBe('old-uuid-1111-2222-3333-444444444444');
    // 跑过的远端步骤：入站、Hysteria2
    expect(stepIds.join(',')).toContain('single-3xui/add-inbound');
    expect(stepIds.join(',')).toContain('single-3xui/add-hysteria2');
    // 导出步骤是本地步骤（不经过 SSH）：输出的 entries.json 必须是新凭据
    const outputs = env.deployments.outputsDir('h1', 'single-3xui');
    const entries = readFileSync(join(outputs, 'entries.json'), 'utf8');
    expect(entries).toContain(uuid as string);
    expect(entries).not.toContain('old-uuid-1111-2222-3333-444444444444');
    // 部署状态仍然是“已完成”
    expect(env.deployments.load('h1', 'single-3xui')?.completedAt).toBe('2026-01-01T00:00:00.000Z');
    // 订阅自动同步（目标键、输出目录、主机列表）
    expect(autoSyncSubscription).toHaveBeenCalledTimes(1);
    const [syncEnv, syncTarget, syncOpts] = autoSyncSubscription.mock.calls[0] as [
      Env,
      string,
      { outputsDir?: string; hostIds?: string[]; kind?: string },
    ];
    expect(syncEnv.dir).toBe(env.dir);
    expect(syncTarget).toBe('host:h1');
    expect(syncOpts.outputsDir).toBe(outputs);
    expect(syncOpts.hostIds).toEqual(['h1']);
    expect(syncOpts.kind).toBe('host');
  }, 60_000);

  it('失败：出错的步骤的凭据回滚成旧值，状态仍是“已完成”', async () => {
    const { env, orchestrator } = await setup({ failStep: 'single-3xui/add-hysteria2' });
    await rotateInteractive(env, 'h1', { yes: true }, { orchestrator });
    // 失败那一步的凭据回到旧值
    expect(await env.vault.get(deploySecretKey('h1', 'single-3xui', 'hy2Password'))).toBe(
      'old-hy2',
    );
    // 成功那一步保持新值
    expect(await env.vault.get(deploySecretKey('h1', 'single-3xui', 'clientUuid'))).not.toBe(
      'old-uuid-1111-2222-3333-444444444444',
    );
    // 状态不能被改成“未完成”（否则界面会显示失败、下次部署会问要不要续跑）
    expect(env.deployments.load('h1', 'single-3xui')?.completedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(process.exitCode).toBe(1);
    // 失败时不推送订阅（远端凭据没换完）
    expect(autoSyncSubscription).not.toHaveBeenCalled();
  }, 60_000);

  it('连不上机器（编排器抛异常）时也要回滚，不能留下从未下发的新凭据', async () => {
    const { env, orchestrator } = await setup({ throwOnConnect: true });
    await rotateInteractive(env, 'h1', { yes: true }, { orchestrator });
    expect(await env.vault.get(deploySecretKey('h1', 'single-3xui', 'clientUuid'))).toBe(
      'old-uuid-1111-2222-3333-444444444444',
    );
    expect(await env.vault.get(deploySecretKey('h1', 'single-3xui', 'realityPublicKey'))).toBe(
      'old-pub',
    );
    expect(process.exitCode).toBe(1);
  }, 60_000);

  it('旧凭据出现在步骤输出里时会被脱敏（日志里只有占位符）', async () => {
    const old = 'old-uuid-1111-2222-3333-444444444444';
    const { dir, env, orchestrator } = await setup({ echo: old });
    await rotateInteractive(env, 'h1', { yes: true }, { orchestrator });
    const logDir = join(dir, 'deployments', 'h1', 'single-3xui', 'logs');
    const logs = readdirSync(logDir)
      .filter((f) => f.endsWith('.log'))
      .map((f) => readFileSync(join(logDir, f), 'utf8'))
      .join('\n');
    expect(logs).not.toContain(old);
    expect(logs).toContain('{{secret:old.main.clientUuid}}');
  }, 60_000);
});
