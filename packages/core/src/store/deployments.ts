import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { StepStatus } from '../playbook/output.js';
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
  version: 1;
  hostId: string;
  schemeId: string;
  schemeVersion: string;
  inputs: Record<string, string>;
  facts: Record<string, string>;
  steps: Record<string, StepRecord>;
  /** 本次部署生成的密钥名称（值在密钥库里） */
  secretNames: string[];
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}

export const deploySecretKey = (hostId: string, schemeId: string, name: string) =>
  `deploy/${hostId}/${schemeId}/${name}`;

/** 每台主机 + 每个方案一个目录：state.json、logs/、outputs/ */
export class DeploymentStore {
  constructor(private readonly dir: string) {}

  deploymentDir(hostId: string, schemeId: string): string {
    return join(this.dir, 'deployments', hostId, schemeId);
  }

  outputsDir(hostId: string, schemeId: string): string {
    return join(this.deploymentDir(hostId, schemeId), 'outputs');
  }

  load(hostId: string, schemeId: string): DeploymentState | null {
    return readJson<DeploymentState | null>(
      join(this.deploymentDir(hostId, schemeId), 'state.json'),
      null,
    );
  }

  save(state: DeploymentState): void {
    state.updatedAt = new Date().toISOString();
    writeJson(join(this.deploymentDir(state.hostId, state.schemeId), 'state.json'), state);
  }

  /** 本次运行的记录器（文本日志 + 结构化事件流）。调用方负责先脱敏。 */
  recorder(hostId: string, schemeId: string, runId: string): RunRecorder {
    return new RunRecorder(join(this.deploymentDir(hostId, schemeId), 'logs'), runId);
  }

  /** 删除部署状态（reset 之后调用；密钥保留，重新部署时凭据不变）。 */
  clear(hostId: string, schemeId: string): void {
    rmSync(join(this.deploymentDir(hostId, schemeId), 'state.json'), { force: true });
  }
}

/** 遥测 / 排查用的事件（全部已脱敏）。 */
export type RunEvent =
  | {
      type: 'run_start';
      scheme: string;
      schemeVersion: string;
      host: string;
      options: Record<string, unknown>;
    }
  | { type: 'step_start'; step: string; index: number; total: number }
  | {
      type: 'step_end';
      step: string;
      status: string;
      code?: string;
      message?: string;
      warnings?: string[];
    }
  | { type: 'reconnect'; ok: boolean; detail?: string }
  | { type: 'agent'; kind: string; detail: string }
  | { type: 'incident'; id: string; resolved: boolean; category?: string }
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
