/**
 * 一次巡检：探测 → 记入历史 → 判断 → 按“状态变化”生成通知 → 到期提醒。
 * applyResults / expiryReminders 是纯函数；inspectOnce 负责 IO。
 */
import { isIP } from 'node:net';
import { dataDir as defaultDataDir } from '../app.js';
import type { HostRecord, HostStore } from '../store/hosts.js';
import {
  type GroupJudgement,
  type GroupStatus,
  type JudgeTarget,
  judgeGroup,
  type TargetResult,
} from './judge.js';
import type { Notifier } from './notify.js';
import { httpProbe, mapLimit, parseHostPort, tcpProbe, tlsProbe } from './probe.js';
import {
  appendNotification,
  type DaemonConfig,
  type DaemonState,
  emptyState,
  type NotificationRecord,
  pushResult,
  readDaemonConfig,
  readState,
  writeState,
} from './state.js';
import { collectDeployedTargets, type ProbeTarget } from './targets.js';

export const PROBE_CONCURRENCY = 4;
export const PROBE_TIMEOUT_MS = 8_000;
/** 参照点探测超时（TLS 握手，短一些） */
export const REFERENCE_TIMEOUT_MS = 3_000;
/** 默认参照点：与 VPS 无关的常见公共服务（国内 + 国外），任一能连上就说明本机有网 */
export const DEFAULT_REFERENCE_HOSTS: readonly string[] = [
  '223.5.5.5:443',
  'www.baidu.com:443',
  '1.1.1.1:443',
];

// ---- 探测 ----

/** 把探测错误归类：超时 / 被拒绝 / 其他。 */
export function classifyError(detail: string): TargetResult['kind'] {
  if (/timeout|timed out|ETIMEDOUT|超时/i.test(detail)) return 'timeout';
  if (/ECONNREFUSED/i.test(detail)) return 'refused';
  return 'error';
}

export type ProbeFn = (
  target: ProbeTarget,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<TargetResult>;

/** 真实探测：Reality = TCP + TLS（不验证证书）；CDN = TCP + TLS（验证）+ HTTP；SSH = 仅 TCP；hy2 不探测。 */
export function createProbeTarget(tcpFn: typeof tcpProbe = tcpProbe): ProbeFn {
  return async (t, timeoutMs, signal) => {
    const at = new Date().toISOString();
    const res = (kind: TargetResult['kind'], detail: string): TargetResult => ({
      at,
      kind,
      detail,
    });
    if (signal?.aborted) return res('skipped', '已中断');
    if (t.kind === 'hysteria2') return res('skipped', 'UDP 入口无法从本机检测');
    const tcp = await tcpFn(t.host, t.port, timeoutMs, undefined, signal);
    if (signal?.aborted) return res('skipped', '已中断');
    if (tcp !== 'ok') {
      if (isIP(t.host) === 6 && /^(ENETUNREACH|EHOSTUNREACH|EADDRNOTAVAIL)$/i.test(tcp)) {
        return res('skipped', '本机无 IPv6 网络路由，跳过 IPv6 入口检测');
      }
      return res(classifyError(tcp), `TCP 连接失败：${tcp}`);
    }
    if (t.kind === 'ssh') return res('ok', 'TCP 连接成功');
    const sni = t.sni ?? t.host;
    const tls = await tlsProbe(t.host, t.port, sni, timeoutMs, {
      verify: t.kind === 'cdn',
      signal,
    });
    if (signal?.aborted) return res('skipped', '已中断');
    if (!tls.ok) return res(classifyError(tls.detail), tls.detail);
    if (t.kind === 'cdn') {
      const http = await httpProbe(t.host, t.port, sni, timeoutMs, { signal });
      if (signal?.aborted) return res('skipped', '已中断');
      if (!http.ok) return res(classifyError(http.detail), http.detail);
      return res('ok', `${tls.detail}；${http.detail}`);
    }
    if (t.kind === 'reality') {
      return res('ok', `端口 + TLS 可达（未验证 Reality 密钥；${tls.detail}）`);
    }
    return res('ok', tls.detail);
  };
}

export const probeTarget: ProbeFn = createProbeTarget();

/** 可注入的参照点探测：任一参照点 TLS 握手成功返回 true。 */
export type ReferenceProbeFn = (
  hosts: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<boolean>;

export const probeReferences: ReferenceProbeFn = async (hosts, timeoutMs, signal) => {
  // 用 TLS 握手而不是裸 TCP：TUN / 强制门户会替任意地址完成 TCP 握手；
  // 不验证证书（只看握手能否完成）；IP 不能作 SNI，留空
  const outcomes = await Promise.all(
    hosts.map(async (h) => {
      try {
        const hp = parseHostPort(h);
        if (!hp) return false;
        const sni = isIP(hp.host) ? '' : hp.host;
        return (await tlsProbe(hp.host, hp.port, sni, timeoutMs, { verify: false, signal })).ok;
      } catch {
        return false; // 单个参照点出错（如端口非法）不影响其他参照点
      }
    }),
  );
  return outcomes.some(Boolean);
};

export async function probeAll(
  targets: readonly ProbeTarget[],
  probe: ProbeFn = probeTarget,
  timeoutMs = PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<Map<string, TargetResult>> {
  const abortedResult = (): TargetResult => ({
    at: new Date().toISOString(),
    kind: 'skipped',
    detail: '已中断',
  });
  // 收到退出信号后不再发起新的探测，并及时结束正在等待的当前轮次
  const runOne = (t: ProbeTarget): Promise<TargetResult> => {
    if (signal?.aborted) return Promise.resolve(abortedResult());
    if (!signal) return probe(t, timeoutMs);
    return new Promise((resolve, reject) => {
      const onAbort = () => resolve(abortedResult());
      signal.addEventListener('abort', onAbort, { once: true });
      probe(t, timeoutMs, signal).then(
        (r) => {
          signal.removeEventListener('abort', onAbort);
          resolve(signal.aborted ? abortedResult() : r);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) resolve(abortedResult());
          else reject(err);
        },
      );
    });
  };
  const results = await mapLimit(targets, PROBE_CONCURRENCY, runOne);
  return new Map(targets.map((t, i) => [t.id, results[i] as TargetResult]));
}

// ---- 判断 + 通知 ----

export interface PendingNotification {
  type: NotificationRecord['type'];
  title: string;
  body: string;
}

export interface GroupReport {
  group: string;
  name: string;
  judgement: GroupJudgement;
}

const STATUS_TITLES: Record<GroupStatus, string> = {
  ok: '正常',
  degraded: '部分入口不通',
  down: '连不上',
  blocked_suspected: '疑似被墙',
  unknown: '未知',
};
export const statusTitle = (s: GroupStatus) => STATUS_TITLES[s];

/** relay 方案的落地组：疑似被墙的含义不同（直连入口是经中转的）。 */
export function describeJudgement(group: string, j: GroupJudgement): GroupJudgement {
  if (j.status === 'blocked_suspected' && group.endsWith('/landing')) {
    return {
      ...j,
      reason: '疑似被墙：落地机仍在运行（CDN 可达），经中转的入口与 SSH 不通',
    };
  }
  return j;
}

/**
 * 一轮里所有实际执行探测的目标（含 CDN、不含 skipped；且至少有 1 个非 skipped 目标）都失败。
 * 这只说明“可能断网”：单台 VPS 宕机 / 被封也会这样，必须再用与 VPS 无关的参照点确认才能判为本机断网。
 */
export function allProbesFailed(
  targets: readonly ProbeTarget[],
  results: ReadonlyMap<string, TargetResult>,
): boolean {
  const probed = targets.filter((t) => {
    const r = results.get(t.id);
    return r && r.kind !== 'skipped';
  });
  return probed.length > 0 && probed.every((t) => results.get(t.id)?.kind !== 'ok');
}

const proxyNote = '（如果本机开着全局代理 / TUN，探测结果可能不准）';

/**
 * 把本轮结果并入状态，返回新状态、各组判断和要发的通知。
 * 通知规则：组状态与“上次通知时的状态”不同才通知（ok → 失败、失败 → ok 恢复、失败类之间变化）；unknown 不通知。
 */
export function applyResults(
  prev: DaemonState,
  targets: readonly ProbeTarget[],
  results: ReadonlyMap<string, TargetResult>,
  threshold: number,
  now: Date,
): { state: DaemonState; groups: GroupReport[]; notifications: PendingNotification[] } {
  const next: DaemonState = {
    ...emptyState(),
    expiry: prev.expiry,
    lastCheckAt: now.toISOString(),
  };

  // 历史：沿用旧记录并追加（已不存在的目标被丢弃）
  for (const t of targets) {
    const old = prev.targets[t.id];
    const r = results.get(t.id);
    next.targets[t.id] = {
      group: t.group,
      groupName: t.groupName,
      kind: t.kind,
      label: t.label,
      host: t.host,
      port: t.port,
      history: r ? pushResult(old?.history ?? [], r) : (old?.history ?? []),
    };
  }

  const byGroup = new Map<string, ProbeTarget[]>();
  for (const t of targets) byGroup.set(t.group, [...(byGroup.get(t.group) ?? []), t]);

  const groups: GroupReport[] = [];
  const notifications: PendingNotification[] = [];
  for (const [group, members] of byGroup) {
    const name = (members[0] as ProbeTarget).groupName;
    const judgeTargets: JudgeTarget[] = members.map((m) => ({
      id: m.id,
      kind: m.kind,
      history: next.targets[m.id]?.history ?? [],
    }));
    const judgement = describeJudgement(group, judgeGroup(judgeTargets, threshold));
    groups.push({ group, name, judgement });

    const notified = prev.groups[group]?.notifiedStatus ?? 'ok';
    let notifiedNow = notified;
    if (judgement.status !== 'unknown' && judgement.status !== notified) {
      notifiedNow = judgement.status;
      if (judgement.status === 'ok') {
        notifications.push({
          type: 'recovered',
          title: `${name} 已恢复`,
          body: `「${name}」的入口已恢复正常。`,
        });
      } else {
        const failing = members
          .filter((m) => judgement.targets[m.id] === 'failed')
          .map((m) => `${m.label} ${m.host}:${m.port}`);
        notifications.push({
          type: 'status',
          title: `${name}：${statusTitle(judgement.status)}`,
          body: `${judgement.reason}。不通的：${failing.join('、')}。${proxyNote}`,
        });
      }
    }
    next.groups[group] = {
      name,
      status: judgement.status,
      reason: judgement.reason,
      notifiedStatus: notifiedNow,
    };
  }

  // 已不再巡检的组：保留其通知状态没有意义，丢弃
  return { state: next, groups, notifications };
}

// ---- 到期提醒 ----

/** 提醒档位（天）：提前 7 / 3 / 1 天，过期当天（0）。 */
export const EXPIRY_TIERS = [0, 1, 3, 7] as const;

/** 本地日期 YYYY-MM-DD 到到期日还剩几天（过期为负）。无法解析返回 undefined。 */
export function daysUntil(expiresAt: string, now: Date): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiresAt);
  if (!m) return undefined;
  const target = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((target - today) / 86_400_000);
}

/** 判断哪些主机该提醒到期；返回通知和新的“已提醒档位”。同一档位只提醒一次，改了到期日则重新计。 */
export function expiryReminders(
  hosts: readonly HostRecord[],
  prev: DaemonState['expiry'],
  now: Date,
): { notifications: PendingNotification[]; expiry: DaemonState['expiry'] } {
  const expiry: DaemonState['expiry'] = {};
  const notifications: PendingNotification[] = [];
  for (const h of hosts) {
    if (!h.expiresAt) continue;
    const old = prev[h.id];
    const notified = old && old.expiresAt === h.expiresAt ? [...old.notified] : [];
    const days = daysUntil(h.expiresAt, now);
    if (days !== undefined) {
      const tier = EXPIRY_TIERS.find((t) => days <= t);
      if (tier !== undefined && !notified.includes(tier)) {
        // 这个档位和更大的档位都算已提醒
        for (const t of EXPIRY_TIERS) if (t >= tier && !notified.includes(t)) notified.push(t);
        notifications.push({
          type: 'expiry',
          title: `${h.id} ${days < 0 ? '已到期' : days === 0 ? '今天到期' : `${days} 天后到期`}`,
          body:
            days < 0
              ? `主机 ${h.id}（${h.address}）已于 ${h.expiresAt} 到期，请尽快续费或迁移。`
              : `主机 ${h.id}（${h.address}）将于 ${h.expiresAt} 到期（剩 ${days} 天），请及时续费。`,
        });
      }
    }
    expiry[h.id] = { expiresAt: h.expiresAt, notified };
  }
  return { notifications, expiry };
}

// ---- 整体流程 ----

export interface InspectOptions {
  dataDir?: string;
  hosts: HostStore;
  /** 不传则只检查不发桌面通知 */
  notifier?: Notifier | null;
  /** true：把结果写进 state.json 并记录 / 发送通知；false：只探测判断（`daemon check` 默认） */
  persist?: boolean;
  /** 写 state / notifications 前检查：返回 false（如单实例锁已被接管）则跳过写入并返回 aborted */
  canPersist?: () => boolean;
  probe?: ProbeFn;
  now?: Date;
  config?: DaemonConfig;
  timeoutMs?: number;
  /** 收到退出信号后不再发起新探测，本轮不保存 */
  signal?: AbortSignal;
  /** 全部目标失败时用来确认本机是否有网（测试注入） */
  referenceProbe?: ReferenceProbeFn;
}

export interface InspectReport {
  at: string;
  targets: ProbeTarget[];
  results: Record<string, TargetResult>;
  groups: GroupReport[];
  notifications: PendingNotification[];
  /** 本机网络不可用（所有探测都失败，且参照点也全不通）：本轮没有写历史、没有判断 */
  networkDown?: boolean;
  /** 被退出信号中断 */
  aborted?: boolean;
}

async function deliver(
  dir: string,
  list: readonly PendingNotification[],
  config: DaemonConfig,
  notifier: Notifier | null | undefined,
  now: Date,
): Promise<void> {
  for (const n of list) {
    let delivered = false;
    if (config.notify && notifier) {
      await notifier.notify(n.title, n.body);
      delivered = notifier.lastDelivered ?? true;
    }
    appendNotification(dir, { at: now.toISOString(), ...n, delivered });
  }
}

export async function inspectOnce(opts: InspectOptions): Promise<InspectReport> {
  const dir = opts.dataDir ?? defaultDataDir();
  const now = opts.now ?? new Date();
  const config = opts.config ?? readDaemonConfig(dir);
  const targets = collectDeployedTargets(dir, opts.hosts);
  const results = await probeAll(targets, opts.probe, opts.timeoutMs, opts.signal);
  const prev = readState(dir);
  const empty = {
    at: now.toISOString(),
    targets: [...targets],
    results: Object.fromEntries(results),
    groups: [] as GroupReport[],
  };
  if (opts.signal?.aborted) return { ...empty, notifications: [], aborted: true };
  if (allProbesFailed(targets, results)) {
    // 全部失败：可能是本机断网，也可能只是这台 VPS 宕机 / 被封；用参照点区分
    const refs = config.referenceHosts?.length ? config.referenceHosts : DEFAULT_REFERENCE_HOSTS;
    const reachable = await (opts.referenceProbe ?? probeReferences)(
      refs,
      REFERENCE_TIMEOUT_MS,
      opts.signal,
    );
    if (opts.signal?.aborted) return { ...empty, notifications: [], aborted: true };
    if (!reachable) {
      // 本机网络不可用：不写入 state.json 历史、不发送通知
      return { ...empty, notifications: [], networkDown: true };
    }
  }
  const applied = applyResults(prev, targets, results, config.failThreshold, now);
  const expiry = expiryReminders(opts.hosts.list(), prev.expiry, now);
  applied.state.expiry = expiry.expiry;
  const notifications = [...applied.notifications, ...expiry.notifications];

  if (opts.persist) {
    if (opts.canPersist && !opts.canPersist())
      return { ...empty, notifications: [], aborted: true };
    await deliver(dir, notifications, config, opts.notifier, now);
    if (opts.canPersist && !opts.canPersist())
      return { ...empty, notifications: [], aborted: true };
    writeState(dir, applied.state);
  }

  return {
    at: now.toISOString(),
    targets: [...targets],
    results: Object.fromEntries(results),
    groups: applied.groups,
    notifications,
  };
}

// ---- 给界面 / CLI 用的读取接口 ----

export interface DaemonStatusReport {
  lastCheckAt?: string;
  config: DaemonConfig;
  groups: Array<{
    group: string;
    name: string;
    status: GroupStatus;
    reason: string;
    targets: Array<{
      id: string;
      kind: string;
      label: string;
      host: string;
      port: number;
      status: string;
      lastDetail?: string;
      lastAt?: string;
    }>;
  }>;
}

/** 最近一次巡检的结果与判断（界面 `GET /api/daemon` 直接用）。 */
export function readDaemonStatus(dataDir?: string): DaemonStatusReport {
  const dir = dataDir ?? defaultDataDir();
  const state = readState(dir);
  const config = readDaemonConfig(dir);
  const groups: DaemonStatusReport['groups'] = [];
  const byGroup = new Map<string, string[]>();
  for (const [id, t] of Object.entries(state.targets)) {
    byGroup.set(t.group, [...(byGroup.get(t.group) ?? []), id]);
  }
  for (const [group, ids] of byGroup) {
    const judgeTargets: JudgeTarget[] = ids.map((id) => {
      const t = state.targets[id] as DaemonState['targets'][string];
      return { id, kind: t.kind, history: t.history };
    });
    const j = describeJudgement(group, judgeGroup(judgeTargets, config.failThreshold));
    groups.push({
      group,
      name: state.groups[group]?.name ?? (state.targets[ids[0] as string]?.groupName as string),
      status: j.status,
      reason: j.reason,
      targets: ids.map((id) => {
        const t = state.targets[id] as DaemonState['targets'][string];
        const last = t.history[t.history.length - 1];
        return {
          id,
          kind: t.kind,
          label: t.label,
          host: t.host,
          port: t.port,
          status: j.targets[id] ?? 'unknown',
          lastDetail: last?.detail,
          lastAt: last?.at,
        };
      }),
    });
  }
  return { lastCheckAt: state.lastCheckAt, config, groups };
}
