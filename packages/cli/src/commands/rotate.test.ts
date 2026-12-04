import { mkdtempSync } from 'node:fs';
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
import { describe, expect, it } from 'vitest';
import type { Env } from '../env.js';
import {
  exportRoleOf,
  planFromState,
  resolveRotateTarget,
  rotateInteractive,
  rotateKinds,
} from './rotate.js';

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
    schemeVersion: '0.9.4',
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

/** 假的 SSH：记录执行过的步骤，按需让某一步失败。 */
function fakeSsh(stepIds: string[], failStep?: string): (t: SshTarget) => Promise<SshLike> {
  return async () => ({
    closed: false,
    hostKey: 'fake',
    async exec(command: string, opts: { stdin?: string; onStdout?: (s: string) => void } = {}) {
      if (command === 'id -u') return { code: 0, stdout: '0\n', stderr: '' };
      const id = /export VP_STEP_ID=(\S+)/.exec(opts.stdin ?? '')?.[1] ?? '?';
      stepIds.push(id);
      const out = id === failStep ? '::error::E_TEST::故意失败\n' : '::result::ok\n';
      opts.onStdout?.(out);
      return { code: id === failStep ? 1 : 0, stdout: out, stderr: '' };
    },
    close() {},
    onClose() {},
    forwardLocal: async () => {
      throw new Error('不支持');
    },
  });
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

  it('找不到计划或主机时明确报错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-rot-cli-'));
    const env = makeEnv(dir);
    expect(() => resolveRotateTarget(env, 'nope')).toThrow(/找不到/);
  });
});

describe('rotateInteractive（假 SSH）', () => {
  async function setup(failStep?: string) {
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
    await env.vault.set(hostSecretKeys.sshPassword('h1'), 'ssh-pw');
    for (const [name, value] of [
      ['clientUuid', 'old-uuid'],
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
      connect: fakeSsh(stepIds, failStep),
    });
    return { env, stepIds, orchestrator };
  }

  it('成功：凭据换新、跑过受影响的步骤、导出重新生成', async () => {
    const { env, stepIds, orchestrator } = await setup();
    await rotateInteractive(env, 'h1', { yes: true }, { orchestrator });
    const uuid = await env.vault.get(deploySecretKey('h1', 'single-3xui', 'clientUuid'));
    expect(uuid).toBeTruthy();
    expect(uuid).not.toBe('old-uuid');
    // 跑过的步骤：入站、Hysteria2、导出
    expect(stepIds.join(',')).toContain('single-3xui/add-inbound');
    expect(stepIds.join(',')).toContain('single-3xui/add-hysteria2');
    // 部署状态仍然是“已完成”
    expect(env.deployments.load('h1', 'single-3xui')?.completedAt).toBeTruthy();
  }, 60_000);

  it('失败：出错的步骤的凭据回滚成旧值', async () => {
    const { env, orchestrator } = await setup('single-3xui/add-hysteria2');
    await rotateInteractive(env, 'h1', { yes: true }, { orchestrator });
    // 失败那一步的凭据回到旧值
    expect(await env.vault.get(deploySecretKey('h1', 'single-3xui', 'hy2Password'))).toBe(
      'old-hy2',
    );
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  }, 60_000);
});
