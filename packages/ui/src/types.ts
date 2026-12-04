// 与后端的 API 契约一一对应（docs/specs/ui-api.md）。前端不依赖 @vps-pilot/core。

export interface HostSummary {
  id: string;
  address: string;
  port: number;
  username: string;
  provider?: string;
  /** password 密码；key 本机私钥文件；vault-key 本工具管理的密钥（存于密钥库） */
  auth: 'key' | 'password' | 'vault-key' | string;
  expiresAt: string | null;
}

export interface PlanSummary {
  name: string;
  topology: 'single' | 'relay' | string;
  scheme: string;
  features: { cdn?: boolean; relayOwnNode?: boolean };
  hosts: Record<string, string>;
  status: 'draft' | 'deployed' | 'failed' | 'running' | string;
  stateCorrupt?: boolean;
  stateError?: string;
  updatedAt: string;
}

export interface AppState {
  app: { name: string; version: string };
  hosts: HostSummary[];
  plans: PlanSummary[];
  providers: { active: string | null; names: string[] };
  telemetry: { enabled: boolean };
  activeRun: { runId: string; plan: string } | null;
}

export interface OverviewStep {
  key: string;
  title: string;
  risk: string;
  protected: boolean;
  maybe: boolean;
}

export interface OverviewEntry {
  id: string;
  label: string;
  protocol: string;
  transport: 'tcp' | 'udp' | string;
  exitRole: string;
  connectRole: string;
  connectHostId?: string;
  connectAddress: string;
  port: string;
}

export interface OverviewOpenPorts {
  role: string;
  hostId: string;
  address: string;
  tcp: number[];
  udp: number[];
  cloudflareOnly: number[];
  udpRanges?: string[];
}

export interface OverviewConflict {
  role: string;
  hostId: string;
  severity: 'error' | 'warn';
  code: string;
  message: string;
  suggestion?: string;
}

export interface Overview {
  hosts: {
    role: string;
    hostId: string;
    address: string;
    systemState: 'fresh' | 'existing';
    steps: OverviewStep[];
    estimateSec: number;
  }[];
  entries: OverviewEntry[];
  openPorts: OverviewOpenPorts[];
  userActions: string[];
  conflicts: OverviewConflict[];
  preflightFailures: { role: string; step: string; message: string }[];
  estimateSec: number;
  blocking: boolean;
}

export interface PlanDetail {
  plan: Record<string, unknown>;
  status: PlanSummary['status'];
  stateCorrupt?: boolean;
  stateError?: string;
  overview: Overview;
}

export interface OutputEntry {
  kind: 'reality' | 'hysteria2' | 'cdn' | string;
  name: string;
  backup: boolean;
  shareLink: string;
  qrSvg: string;
}

export interface CompatRow {
  feature: string;
  mihomo: string;
  singBox: string;
  shadowrocket: string;
  v2ray: string;
}

export interface OutputsResponse {
  exits: { id: string; name: string; entries: OutputEntry[] }[];
  files: { name: string; size: number }[];
  compat?: CompatRow[];
}

export interface ServerInfoHost {
  id: string;
  role: string;
  address: string;
  sshPort: number;
  username: string;
  auth: string;
  hostKeyFingerprint?: string;
  hasVaultPrivateKey: boolean;
  ports: { proto: 'TCP' | 'UDP'; port: number; purpose: string }[];
  panel?: {
    port: number;
    basePath: string;
    username: string;
    tunnelCommand: string;
    localUrl: string;
  };
}

export interface ServerInfoResponse {
  planName: string;
  hosts: ServerInfoHost[];
  entries: { name: string; kind: string; server?: string; port?: number; backup?: boolean }[];
  compat: CompatRow[];
}

export interface IncidentRow {
  id: string;
  step: string;
  errorCode: string;
  category: string;
  resolved: boolean;
  occurrences: number;
  updatedAt: string;
  symptom: string;
  rootCause: string;
}

export interface IncidentPreview {
  summary: string;
  bundle: unknown;
}

// ---- 向导 ----

export type NodeView =
  | {
      id: string;
      kind: 'select';
      question: string;
      options: { value: string; label: string; hint?: string; disabled?: string }[];
      initial?: string;
      canBack: boolean;
    }
  | {
      id: string;
      kind: 'text';
      question: string;
      initial?: string;
      secret?: boolean;
      canBack: boolean;
    }
  | { id: string; kind: 'confirm'; question: string; initial?: boolean; canBack: boolean }
  | {
      id: string;
      kind: 'hostPick';
      question: string;
      hosts: { id: string; address: string; hint?: string }[];
      canBack: boolean;
    };

export type WizardStep =
  | { wid: string; done: false; node: NodeView; notice?: string; progress: { asked: number } }
  | { wid: string; done: true; planName: string; overview: Overview };

/** nodeId：回答的是哪个问题；与后端当前问题不一致返回 409。 */
export type WizardAnswer =
  | { value: string | boolean; nodeId?: string }
  | { back: true; nodeId?: string };

export interface NewHostInput {
  id: string;
  address: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  provider?: string;
  trustFingerprint?: string;
}

// ---- 运行事件 ----

export interface Recovery {
  role: string;
  step: string;
  verdict: string;
  summary: string;
  inherited?: boolean;
}

/** 运行类型：部署 / 续跑 / 还原。 */
export type RunMode = 'deploy' | 'resume' | 'reset';

/** 与 core 的 StepOutcome.status 一致。 */
export type StepEndStatus = 'ok' | 'satisfied' | 'not_applicable' | 'skipped' | 'failed';

export type UiEventBody =
  | { t: 'begin'; roles: string[]; plan: string; mode?: RunMode }
  | {
      t: 'step_start';
      role?: string;
      step: string;
      title: string;
      index: number;
      total: number;
    }
  | { t: 'step_log'; role?: string; step: string; line: string }
  | {
      t: 'step_end';
      role?: string;
      step: string;
      status: StepEndStatus | string;
      code?: string;
      message?: string;
      warnings?: string[];
    }
  | { t: 'info' | 'warn'; message: string; role?: string }
  | { t: 'agent'; role?: string; kind: string; detail: string }
  | { t: 'confirm'; requestId: string; message: string }
  | { t: 'ask'; requestId: string; question: string; secret?: boolean }
  | { t: 'answered'; requestId: string }
  | { t: 'incident'; role?: string; id: string; resolved: boolean; category?: string }
  | {
      t: 'run_end';
      mode?: RunMode;
      ok: boolean;
      message?: string;
      failedRole?: string;
      failedStep?: string;
      userAction?: string;
      recoveries?: Recovery[];
      outputsReady: boolean;
    };

/** 每个事件带递增 seq（从 1 开始）。 */
export type UiEvent = UiEventBody & { seq: number };

/** 历史运行日志里的事件（core 的 RunEvent）；前端只把它转成文本展示。 */
export type RunEvent = Record<string, unknown>;
