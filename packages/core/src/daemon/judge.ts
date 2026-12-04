/**
 * 巡检结果判断（纯函数）。
 *
 * 一个“组”= 一个出口的全部探测目标：直连入口（Reality）、该出口所在主机的 SSH 端口、CDN 入口。
 * Hysteria2 是 UDP，Node 没有 QUIC 客户端，不探测（kind = 'skipped'），不参与判断。
 *
 * 局限（写进通知 / 界面）：
 * - 本机开着全局代理 / TUN 时，探测可能走代理出口，结果不准；
 * - 没有 CDN 入口时，无法区分“服务器宕机”和“被墙”。
 */

export type TargetKind = 'reality' | 'cdn' | 'hysteria2' | 'ssh';

/** ok：通；timeout：超时（疑似被丢包 / 封锁）；refused：被拒绝（服务器活着但端口没服务）；error：其他错误；skipped：不探测 */
export type ResultKind = 'ok' | 'timeout' | 'refused' | 'error' | 'skipped';

export interface TargetResult {
  /** ISO 时间 */
  at: string;
  kind: ResultKind;
  detail: string;
}

export type GroupStatus = 'ok' | 'degraded' | 'down' | 'blocked_suspected' | 'unknown';

/** 单个目标的状态：flaky = 最近失败但还没到阈值（不报） */
export type TargetStatus = 'ok' | 'flaky' | 'failed' | 'skipped' | 'unknown';

export interface JudgeTarget {
  id: string;
  kind: TargetKind;
  /** 旧 → 新 */
  history: readonly TargetResult[];
}

export interface GroupJudgement {
  status: GroupStatus;
  /** 中文说明（给通知和界面用） */
  reason: string;
  targets: Record<string, TargetStatus>;
}

export const DEFAULT_FAIL_THRESHOLD = 2;

const isFail = (r: TargetResult) => r.kind !== 'ok' && r.kind !== 'skipped';

/** 末尾连续失败的次数 */
export function consecutiveFailures(history: readonly TargetResult[]): number {
  let n = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (!isFail(history[i] as TargetResult)) break;
    n++;
  }
  return n;
}

export function targetStatus(t: JudgeTarget, threshold: number): TargetStatus {
  if (t.kind === 'hysteria2') return 'skipped';
  const last = t.history[t.history.length - 1];
  if (!last) return 'unknown';
  if (last.kind === 'skipped') return 'skipped';
  if (last.kind === 'ok') return 'ok';
  return consecutiveFailures(t.history) >= threshold ? 'failed' : 'flaky';
}

/** 连续失败的最近 threshold 次是否全是超时 */
function allTimeouts(t: JudgeTarget, threshold: number): boolean {
  const recent = t.history.slice(-threshold);
  return recent.length >= threshold && recent.every((r) => r.kind === 'timeout');
}

export function judgeGroup(
  targets: readonly JudgeTarget[],
  threshold = DEFAULT_FAIL_THRESHOLD,
): GroupJudgement {
  const statuses: Record<string, TargetStatus> = {};
  for (const t of targets) statuses[t.id] = targetStatus(t, threshold);

  const probed = targets.filter((t) => !['skipped', 'unknown'].includes(statuses[t.id] as string));
  if (probed.length === 0) {
    return { status: 'unknown', reason: '还没有探测结果', targets: statuses };
  }

  const direct = probed.filter((t) => t.kind === 'reality' || t.kind === 'ssh');
  const cdn = probed.filter((t) => t.kind === 'cdn');
  const failed = probed.filter((t) => statuses[t.id] === 'failed');
  if (failed.length === 0) {
    const hasReality = probed.some((t) => t.kind === 'reality');
    return {
      status: 'ok',
      reason: hasReality ? '端口 + TLS 可达（未验证 Reality 密钥）' : '全部正常',
      targets: statuses,
    };
  }

  const failedDirect = direct.filter((t) => statuses[t.id] === 'failed');
  const allDirectFailed = direct.length > 0 && failedDirect.length === direct.length;

  if (!allDirectFailed) {
    return {
      status: 'degraded',
      reason: `部分入口连续 ${threshold} 次不通`,
      targets: statuses,
    };
  }

  if (cdn.length === 0) {
    return {
      status: 'down',
      reason:
        '直连入口和 SSH 端口都连不上，且没有 CDN 备用入口，无法区分宕机和被墙（也可能是本机网络问题）',
      targets: statuses,
    };
  }

  const cdnOk = cdn.every((t) => statuses[t.id] === 'ok' || statuses[t.id] === 'flaky');
  if (!cdnOk) {
    return {
      status: 'down',
      reason: '直连入口、SSH 端口和 CDN 入口都连不上（服务器可能宕机，或本机网络有问题）',
      targets: statuses,
    };
  }

  if (failedDirect.every((t) => allTimeouts(t, threshold))) {
    return {
      status: 'blocked_suspected',
      reason: `疑似被墙：直连入口和 SSH 端口连续 ${threshold} 次超时，但经 Cloudflare 的 CDN 入口仍然通（服务器活着）`,
      targets: statuses,
    };
  }

  return {
    status: 'down',
    reason: '服务器可达（CDN 入口通），但直连入口被拒绝或出错，服务可能没有运行',
    targets: statuses,
  };
}

export const isFailureStatus = (s: GroupStatus): boolean =>
  s === 'degraded' || s === 'down' || s === 'blocked_suspected';
