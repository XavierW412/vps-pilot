import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { LEGACY_SECURITY, type Plan, type Security, SecuritySchema } from '../plan/types.js';
import type { StepStatus } from '../playbook/output.js';
import type { LoadedScheme } from '../playbook/types.js';
import { readJson, writeJson } from './json-file.js';

export interface StepRecord {
  /** running：开始执行但还没有结果（进程中断时会停在这个状态） */
  status: StepStatus | 'running';
  at: string;
  errorCode?: string;
  /** 由排错 agent 修复后才通过 */
  recovered?: boolean;
}

export interface DeploymentState {
  version: 2;
  /** 部署计划名（单机旧写法为 `<主机>-<方案>`） */
  planName: string;
  schemeId: string;
  schemeVersion: string;
  /** 角色 → 主机 id */
  hosts: Record<string, string>;
  inputs: Record<string, string>;
  /** 来自部署计划的安全选项 */
  security: Security;
  /** 角色 → 事实 */
  facts: Record<string, Record<string, string>>;
  /** 键为 `${角色}:${step.key}` */
  steps: Record<string, StepRecord>;
  /** 本次部署生成的密钥名称（值在密钥库里） */
  secretNames: string[];
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}

/** 旧版（单主机）状态文件，读取时自动迁移。 */
interface DeploymentStateV1 {
  version: 1;
  hostId: string;
  schemeId: string;
  schemeVersion: string;
  inputs: Record<string, string>;
  facts: Record<string, string>;
  steps: Record<string, StepRecord>;
  secretNames: string[];
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}

export function migrateState(raw: DeploymentStateV1 | DeploymentState): DeploymentState {
  // 旧状态的 security 可能缺 sshPorts 等字段：统一规范化（缺失则补默认值）
  if (raw.version === 2) {
    return { ...raw, security: SecuritySchema.parse(raw.security ?? LEGACY_SECURITY) };
  }
  const { hostId, facts, steps, ...rest } = raw;
  return {
    ...rest,
    version: 2,
    planName: `${hostId}-${raw.schemeId}`,
    hosts: { main: hostId },
    security: { ...LEGACY_SECURITY },
    facts: { main: facts },
    steps: Object.fromEntries(Object.entries(steps).map(([k, v]) => [`main:${k}`, v])),
  };
}

/** 部署记录的位置：单机按“主机 + 方案”，多主机计划按计划名。 */
export type DeploymentRef = { hostId: string; schemeId: string } | { planName: string };

const stepDone = (st: StepRecord | undefined) => st?.status === 'ok' || st?.status === 'satisfied';

/** 该角色的 3x-ui 是否装成功（有面板）。 */
function installed(state: DeploymentState, role: string): boolean {
  return Object.entries(state.steps).some(
    ([k, v]) => k.startsWith(`${role}:`) && k.endsWith('/install-3xui') && stepDone(v),
  );
}

/** 该角色是否已经“装上东西”：装了 3x-ui，或（中转机）转发已配好。 */
function roleDeployed(state: DeploymentState, role: string): boolean {
  return (
    installed(state, role) ||
    Object.entries(state.steps).some(
      ([k, v]) => k.startsWith(`${role}:`) && k.endsWith('/relay-forward') && stepDone(v),
    )
  );
}

/** 多主机计划的目录名（主机 id 不允许使用，见 HostStore.upsert）。 */
export const PLANS_DIR = '_plans';

export function refFor(plan: Plan, scheme: LoadedScheme): DeploymentRef {
  const roles = Object.keys(plan.hosts);
  if (scheme.def.hosts.length === 1 && roles.length === 1) {
    return { hostId: plan.hosts[roles[0] as string] as string, schemeId: scheme.def.id };
  }
  return { planName: plan.name };
}

function refOfState(state: DeploymentState): DeploymentRef {
  const ids = Object.values(state.hosts);
  if (ids.length === 1) return { hostId: ids[0] as string, schemeId: state.schemeId };
  return { planName: state.planName };
}

export const deploySecretKey = (hostId: string, schemeId: string, name: string) =>
  `deploy/${hostId}/${schemeId}/${name}`;

function toRef(a: DeploymentRef | string, schemeId?: string): DeploymentRef {
  if (typeof a === 'string') {
    if (schemeId === undefined) throw new Error('缺少方案 id');
    return { hostId: a, schemeId };
  }
  return a;
}

/** 每台主机 + 每个方案一个目录（多主机计划在 _plans/<计划名>/）：state.json、logs/、outputs/ */
export class DeploymentStore {
  constructor(private readonly dir: string) {}

  /** 数据目录（其他模块需要定位 subscription.json 等文件时用）。 */
  get dataDir(): string {
    return this.dir;
  }

  deploymentDir(ref: DeploymentRef): string;
  deploymentDir(hostId: string, schemeId: string): string;
  deploymentDir(a: DeploymentRef | string, schemeId?: string): string {
    const ref = toRef(a, schemeId);
    if ('planName' in ref) return join(this.dir, 'deployments', PLANS_DIR, ref.planName);
    return join(this.dir, 'deployments', ref.hostId, ref.schemeId);
  }

  outputsDir(ref: DeploymentRef): string;
  outputsDir(hostId: string, schemeId: string): string;
  outputsDir(a: DeploymentRef | string, schemeId?: string): string {
    return join(this.deploymentDir(toRef(a, schemeId)), 'outputs');
  }

  /** 读取状态；旧版（v1）自动迁移到 v2（不立即写盘，下次 save 时写入）。 */
  load(ref: DeploymentRef): DeploymentState | null;
  load(hostId: string, schemeId: string): DeploymentState | null;
  load(a: DeploymentRef | string, schemeId?: string): DeploymentState | null {
    const raw = readJson<DeploymentStateV1 | DeploymentState | null>(
      join(this.deploymentDir(toRef(a, schemeId)), 'state.json'),
      null,
    );
    return raw ? migrateState(raw) : null;
  }

  /**
   * 多主机计划（_plans/<计划名>/）里属于某方案的部署状态，最近更新的在前。
   * 状态按计划名存放，向导还不知道计划名时（重建中转计划）要靠方案 + 主机组合找到它。
   */
  listPlanStates(schemeId: string): DeploymentState[] {
    const dir = join(this.dir, 'deployments', PLANS_DIR);
    if (!existsSync(dir)) return [];
    const out: DeploymentState[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let state: DeploymentState | null;
      try {
        state = this.load({ planName: entry.name });
      } catch {
        continue; // 损坏的状态文件：当作没有
      }
      if (state && state.schemeId === schemeId) out.push(state);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** 方案 + 角色→主机组合完全一致的最近一次多主机部署状态（用来沿用已部署的端口）。 */
  findPlanState(schemeId: string, hosts: Record<string, string>): DeploymentState | null {
    const same = (a: Record<string, string>, b: Record<string, string>) =>
      Object.keys(a).length === Object.keys(b).length &&
      Object.entries(a).every(([role, id]) => b[role] === id);
    return this.listPlanStates(schemeId).find((st) => same(st.hosts, hosts)) ?? null;
  }

  /**
   * reset 某台主机之后：只删除多主机计划状态里该主机所在角色的步骤记录和事实，其他角色保留
   * （落地机仍算已部署、面板凭据和端口仍可沿用）；所有角色都被 reset 后才删除整个计划状态。
   */
  resetHostInPlans(hostId: string): void {
    const plans = join(this.dir, 'deployments', PLANS_DIR);
    if (!existsSync(plans)) return;
    for (const entry of readdirSync(plans, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let st: DeploymentState | null;
      try {
        st = this.load({ planName: entry.name });
      } catch {
        continue; // 损坏的状态文件：忽略
      }
      if (!st) continue;
      const roles = Object.entries(st.hosts)
        .filter(([, id]) => id === hostId)
        .map(([role]) => role);
      if (!roles.length) continue;
      for (const role of roles) {
        for (const key of Object.keys(st.steps)) {
          // 清理该角色自身步骤以及以该角色作为出口的 forEach 步骤（如 relay:landing:<id>:<step>）
          if (key.startsWith(`${role}:`) || key.includes(`:${role}:`)) delete st.steps[key];
        }
        st.facts[role] = {};
      }
      delete st.completedAt;
      if (Object.keys(st.steps).length === 0) this.clear({ planName: entry.name });
      else this.save(st);
    }
  }

  /**
   * 这台主机上除 schemeId 之外的其他方案的部署记录（单机状态 + 多主机计划状态；reset 方案不算）。
   * 只统计“已经装上东西”的记录（install-3xui / relay-forward 成功）：probe 阶段就失败的旧部署不拦。
   * 用来阻止“在已部署过别的方案的主机上直接部署新方案”（会改掉原来的面板凭据 / 节点配置）。
   */
  otherSchemesOn(hostId: string, schemeId: string): string[] {
    const found = new Set<string>();
    const dir = join(this.dir, 'deployments', hostId);
    if (existsSync(dir)) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          const st = this.load(hostId, entry.name);
          if (st && Object.keys(st.hosts).some((role) => roleDeployed(st, role))) {
            found.add(entry.name);
          }
        } catch {
          // 损坏的状态文件：当作没有
        }
      }
    }
    const plans = join(this.dir, 'deployments', PLANS_DIR);
    if (existsSync(plans)) {
      for (const entry of readdirSync(plans, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          const st = this.load({ planName: entry.name });
          if (!st) continue;
          const roles = Object.entries(st.hosts)
            .filter(([, id]) => id === hostId)
            .map(([role]) => role);
          if (roles.some((role) => roleDeployed(st, role))) found.add(st.schemeId);
        } catch {
          // 同上
        }
      }
    }
    found.delete(schemeId);
    found.delete('reset');
    return [...found].sort();
  }

  /**
   * 这台主机上装了 3x-ui 面板的部署所属的方案：先看单机部署，再看多主机计划里该主机所在角色的 install-3xui 是否成功。
   * 没有则返回 undefined。
   */
  panelSchemeOf(hostId: string): string | undefined {
    const single = this.load(hostId, 'single-3xui');
    if (single && Object.keys(single.hosts).some((role) => installed(single, role))) {
      return 'single-3xui';
    }
    for (const st of this.listPlanStates('relay-landing')) {
      for (const [role, id] of Object.entries(st.hosts)) {
        if (id === hostId && installed(st, role)) return st.schemeId;
      }
    }
    return single ? 'single-3xui' : undefined;
  }

  save(state: DeploymentState): void {
    state.updatedAt = new Date().toISOString();
    writeJson(join(this.deploymentDir(refOfState(state)), 'state.json'), state);
  }

  /** 本次运行的记录器（文本日志 + 结构化事件流）。调用方负责先脱敏。 */
  recorder(ref: DeploymentRef, runId: string): RunRecorder {
    return new RunRecorder(join(this.deploymentDir(ref), 'logs'), runId);
  }

  /** 删除部署状态（reset 之后调用；密钥保留，重新部署时凭据不变）。 */
  clear(ref: DeploymentRef): void;
  clear(hostId: string, schemeId: string): void;
  clear(a: DeploymentRef | string, schemeId?: string): void {
    rmSync(join(this.deploymentDir(toRef(a, schemeId)), 'state.json'), { force: true });
  }
}

/** 遥测 / 排查用的事件（全部已脱敏）。 */
export type RunEvent =
  | {
      type: 'run_start';
      scheme: string;
      schemeVersion: string;
      host: string;
      /** 部署计划名与角色 → 主机 id */
      plan?: string;
      hosts?: Record<string, string>;
      options: Record<string, unknown>;
    }
  | { type: 'step_start'; step: string; role?: string; index: number; total: number }
  | {
      type: 'step_end';
      step: string;
      role?: string;
      status: string;
      code?: string;
      message?: string;
      warnings?: string[];
    }
  | { type: 'reconnect'; role?: string; ok: boolean; detail?: string }
  | { type: 'agent'; role?: string; kind: string; detail: string }
  | { type: 'incident'; role?: string; id: string; resolved: boolean; category?: string }
  | { type: 'run_end'; ok: boolean; message?: string }
  | { type: 'info' | 'warn'; message: string };

/**
 * 每次运行写两个文件：
 * - <runId>.log：人看的文本日志，每行带时间
 * - <runId>.events.jsonl：结构化事件流（以后可选上报到遥测服务器）
 */
export class RunRecorder {
  private readonly logFile: string;
  private readonly eventFile: string;

  constructor(
    dir: string,
    readonly runId: string,
  ) {
    mkdirSync(dir, { recursive: true });
    this.logFile = join(dir, `${runId}.log`);
    this.eventFile = join(dir, `${runId}.events.jsonl`);
  }

  text(line: string): void {
    const ts = new Date().toISOString().slice(11, 23);
    const body = line
      .split('\n')
      .map((l) => `${ts} ${l}`)
      .join('\n');
    appendFileSync(this.logFile, `${body}\n`, { mode: 0o600 });
  }

  event(e: RunEvent): void {
    const record = { ts: new Date().toISOString(), runId: this.runId, ...e };
    appendFileSync(this.eventFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }

  get paths(): { log: string; events: string } {
    return { log: this.logFile, events: this.eventFile };
  }
}
