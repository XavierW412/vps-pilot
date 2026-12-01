// 编排器 / 本地动作测试共用的辅助：假 SSH、假网络、测试剧本根、测试夹具。
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentRuntime } from '../agent/runtime.js';
import { playbooksDir } from '../app.js';
import { IncidentBook } from '../incidents/book.js';
import { MemoryMasterKey, Vault } from '../secrets/vault.js';
import type { ExecOptions, ExecResult, SshLike, SshTarget } from '../ssh/client.js';
import { DeploymentStore } from '../store/deployments.js';
import { type HostRecord, HostStore, hostSecretKeys } from '../store/hosts.js';
import { Orchestrator } from './orchestrator.js';
import { SilentUi } from './ui.js';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Behavior {
  out?: string[];
  code?: number;
  delayMs?: number;
  /** 本次执行时连接断开（会话变为 closed） */
  disconnect?: boolean;
}
export type Rule = Behavior | ((stdin: string, count: number) => Behavior);

export class FakeSsh implements SshLike {
  closed = false;
  readonly hostKey = 'fake-host-key';
  constructor(
    readonly hostId: string,
    private readonly net: FakeNet,
  ) {}

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    if (this.closed) throw new Error('closed');
    if (command === 'id -u') return { code: 0, stdout: '0\n', stderr: '' };
    if (command === 'true') return { code: 0, stdout: '', stderr: '' };
    if (command.startsWith('systemctl list-units')) {
      const units = this.net.pendingRollback[this.hostId] ?? [];
      return {
        code: 0,
        stdout: units.map((u) => `${u} loaded active waiting\n`).join(''),
        stderr: '',
      };
    }
    if (command !== 'bash -s' && command !== 'sudo -n bash -s') {
      return { code: 1, stdout: '', stderr: `unexpected command ${command}` };
    }
    const stdin = opts.stdin ?? '';
    const id = /export VP_STEP_ID=(\S+)/.exec(stdin)?.[1] ?? '?';
    const callKey = `${this.hostId}/${id}`;
    const count = (this.net.calls.get(callKey) ?? 0) + 1;
    this.net.calls.set(callKey, count);
    this.net.scripts.push({ hostId: this.hostId, stepId: id, stdin });
    const rule = this.net.rules[callKey];
    const b: Behavior = (typeof rule === 'function' ? rule(stdin, count) : rule) ?? {};
    this.net.events.push(`start ${callKey}`);
    if (b.delayMs) await sleep(b.delayMs);
    this.net.events.push(`end ${callKey}`);
    if (b.disconnect) {
      this.closed = true;
      return { code: null, stdout: '', stderr: '', disconnected: true };
    }
    const lines =
      b.out ??
      (id === 'tmod/probe/probe' ? ['::fact::os_family=apt', '::result::ok'] : ['::result::ok']);
    const stdout = `${lines.join('\n')}\n`;
    opts.onStdout?.(stdout);
    return { code: b.code ?? 0, stdout, stderr: '' };
  }
  close(): void {
    this.closed = true;
  }
  onClose(): void {}
  forwardLocal(): Promise<never> {
    return Promise.reject(new Error('not supported'));
  }
}

export class FakeNet {
  rules: Record<string, Rule> = {};
  /** 主机 id → 正在计时的回滚定时器（rollbackPending 查询用） */
  pendingRollback: Record<string, string[]> = {};
  readonly events: string[] = [];
  readonly calls = new Map<string, number>();
  readonly scripts: Array<{ hostId: string; stepId: string; stdin: string }> = [];
  /** 每次连接收到的完整 target（用来断言用了什么凭据 / 端口） */
  readonly targets: SshTarget[] = [];
  /** 返回字符串表示这次连接失败（例如端口没放行、密钥登录被拒） */
  rejectConnect?: (target: SshTarget) => string | undefined;
  connects = 0;
  /** 地址 → 主机 id */
  constructor(private readonly byAddress: Record<string, string>) {}

  connect = async (target: SshTarget): Promise<SshLike> => {
    this.targets.push({ ...target });
    const reason = this.rejectConnect?.(target);
    if (reason) throw new Error(reason);
    const hostId = this.byAddress[target.host] as string;
    // 每次都是独立的新连接（和真实 SSH 一致：防失联检查 / 本地动作的新连接可以单独关闭）
    this.connects++;
    return new FakeSsh(hostId, this);
  };

  scriptsOf(hostId: string): string[] {
    return this.scripts.filter((s) => s.hostId === hostId).map((s) => s.stdin);
  }
}

export const STEP = '#!/usr/bin/env bash\nstep_apply() { :; }\n';

/** 带 versions.lock.yaml 和 tmod/probe 模块的剧本根；调用方再用 addScheme 加方案。 */
export function baseTestRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'vp-orch-root-'));
  cpSync(join(playbooksDir(), 'versions.lock.yaml'), join(root, 'versions.lock.yaml'));
  mkdirSync(join(root, 'tmod', 'probe'), { recursive: true });
  writeFileSync(join(root, 'tmod', 'probe', 'probe.sh'), STEP);
  writeFileSync(
    join(root, 'tmod', 'probe', 'module.yaml'),
    `id: tmod/probe
version: 1.0.0
title: probe
osAdapter: false
steps:
  - { id: probe, title: 探测, script: probe.sh }
`,
  );
  return root;
}

export function addScheme(root: string, id: string, yaml: string, scripts: string[]): void {
  const dir = join(root, 'schemes', id);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  for (const s of scripts) writeFileSync(join(dir, 'steps', `${s}.sh`), STEP);
  writeFileSync(join(dir, 'scheme.yaml'), yaml);
}

/** 建好临时数据目录、主机（密码登录）、密钥库、假网络和编排器。 */
export async function makeHarness(opts: {
  root: string;
  /** 主机 id → 地址 */
  hosts: Record<string, string>;
  agent?: () => Promise<AgentRuntime | null>;
  ui?: SilentUi;
}) {
  const ui = opts.ui ?? new SilentUi();
  const dir = mkdtempSync(join(tmpdir(), 'vp-orch-'));
  const hosts = new HostStore(dir);
  const vault = new Vault(join(dir, 'vault.json'), new MemoryMasterKey());
  for (const [id, address] of Object.entries(opts.hosts)) {
    const h: HostRecord = {
      id,
      address,
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    };
    hosts.upsert(h);
    await vault.set(hostSecretKeys.sshPassword(id), `pw-${id}-secret`);
  }
  const net = new FakeNet(Object.fromEntries(Object.entries(opts.hosts).map(([id, a]) => [a, id])));
  const deployments = new DeploymentStore(dir);
  const incidents = new IncidentBook(join(dir, 'incidents'));
  const orch = new Orchestrator({
    vault,
    hosts,
    deployments,
    incidents,
    ui,
    agent: opts.agent ?? (async () => null),
    connect: net.connect,
    playbooksRoot: opts.root,
  });
  return { dir, root: opts.root, hosts, vault, net, ui, deployments, incidents, orch };
}

/**
 * 真实剧本的完整拷贝（不用符号链接，Windows 也能跑），并把 relay-landing 草案启用为 scheme.yaml。
 * 用于测试“两台（中转 + 落地）”分支：P2 之前草案不会被默认加载。
 */
export function relayEnabledRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'vp-relay-root-'));
  cpSync(playbooksDir(), root, { recursive: true });
  const dir = join(root, 'schemes', 'relay-landing');
  cpSync(join(dir, 'scheme.draft.yaml'), join(dir, 'scheme.yaml'));
  return root;
}

/** 方案的拷贝，声明支持全部可选配置与协议（真实方案的剧本还没实现 cdn / hysteria2，测试里用它覆盖这些分支）。 */
export function withAllCapabilities<T extends { def: object }>(scheme: T): T {
  return {
    ...scheme,
    def: {
      ...scheme.def,
      capabilities: {
        features: ['cdn', 'relayOwnNode'],
        protocols: ['reality', 'hysteria2', 'cdn-xhttp'],
      },
    },
  };
}
