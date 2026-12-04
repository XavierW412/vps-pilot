import { layoutFor } from '../engine/roles.js';
import type { Conflict } from '../plan/conflicts.js';
import { type Entry, entriesFor, openPorts } from '../plan/entries.js';
import { resolvePlanInputs } from '../plan/ports.js';
import {
  featuresTemplateValues,
  type Plan,
  securityTemplateValues,
  sshPortFor,
} from '../plan/types.js';
import { isTruthy, resolveTemplate, type TemplateContext } from '../playbook/template.js';
import type { LoadedScheme, ResolvedStage, ResolvedStep, Risk } from '../playbook/types.js';
import type { HostRecord } from '../store/hosts.js';

export const DEFAULT_STEP_SEC = 30;

export interface OverviewStep {
  key: string;
  title: string;
  risk: Risk;
  /** dangerous 步骤：有自动回滚保护 */
  protected: boolean;
  /** 条件引用了运行时才知道的事实，这里无法确定是否执行（按“可能执行”保留） */
  maybe: boolean;
}

export interface PreflightFailure {
  role: string;
  step: string;
  message: string;
}

/** 总览里的一个入口：客户端连哪里、用什么协议。 */
export interface OverviewEntry {
  id: string;
  label: string;
  protocol: Entry['protocol'];
  transport: Entry['transport'];
  /** 出口所在角色（出口 IP） */
  exitRole: string;
  /** 客户端连接的角色；CDN 入口为 'cdn' */
  connectRole: string;
  /** 客户端连接的主机 id（CDN 入口为空） */
  connectHostId?: string;
  /** 客户端连接的地址：主机地址；CDN 入口为域名 */
  connectAddress: string;
  /** 客户端连接的端口；缺值时为空串 */
  port: string;
}

/** 某台机器需要在云厂商安全组放行的端口。 */
export interface OverviewOpenPorts {
  role: string;
  hostId: string;
  address: string;
  tcp: number[];
  udp: number[];
  /** tcp 里只需要对 Cloudflare 开放的端口 */
  cloudflareOnly: number[];
  /** 需放行的 UDP 端口跳跃段 */
  udpRanges?: string[];
}

export interface Overview {
  hosts: Array<{
    role: string;
    hostId: string;
    address: string;
    systemState: 'fresh' | 'existing';
    steps: OverviewStep[];
    estimateSec: number;
  }>;
  /** 入口：按拓扑与可选配置自动添加 */
  entries: OverviewEntry[];
  /** 每台机器需要放行的端口（含 SSH） */
  openPorts: OverviewOpenPorts[];
  /** 需要用户自己做的事 */
  userActions: string[];
  conflicts: Conflict[];
  /** 预检（现状盘点）失败的主机：无法确认现状 */
  preflightFailures: PreflightFailure[];
  /** 总计：stage 之间相加，同一 stage 内各角色取最大 */
  estimateSec: number;
  /** 有 error 级冲突或预检失败 */
  blocking: boolean;
}

/** 与引擎一致：on: local 的 stage 在第一个角色的主机上执行；角色组展开成具体角色。 */
function stageRoles(
  stage: ResolvedStage,
  scheme: LoadedScheme,
  layout: { groups: Record<string, string[]> },
): string[] {
  if (stage.on === 'local') return [scheme.def.hosts[0] as string];
  const out: string[] = [];
  for (const r of stage.on) {
    const group = layout.groups[r];
    if (group) out.push(...group);
    else out.push(r);
  }
  return out;
}

type Verdict = 'yes' | 'no' | 'maybe';

function evalStatic(whenRaw: string | undefined, ctx: TemplateContext): Verdict {
  if (whenRaw === undefined) return 'yes';
  try {
    return isTruthy(resolveTemplate(whenRaw, ctx)) ? 'yes' : 'no';
  } catch {
    // 引用了 facts 等运行时才有的值：视为可能执行
    return 'maybe';
  }
}

function both(a: Verdict, b: Verdict): Verdict {
  if (a === 'no' || b === 'no') return 'no';
  return a === 'maybe' || b === 'maybe' ? 'maybe' : 'yes';
}

/** 总览页数据：每台主机要做什么、有风险的步骤、需要你自己做的事、预计时间。 */
export function buildOverview(
  plan: Plan,
  scheme: LoadedScheme,
  /** 主机 id → 主机记录 */
  hosts: Record<string, HostRecord>,
  conflicts: Conflict[] = [],
  preflightFailures: PreflightFailure[] = [],
): Overview {
  const layout = layoutFor(plan);
  const roles = layout.roles;
  let inputs: Record<string, string>;
  try {
    inputs = resolvePlanInputs(plan, scheme, plan.inputs);
  } catch {
    inputs = { ...plan.inputs };
  }
  const hostInfo = (role: string): Record<string, string> => {
    const h = hosts[layout.hosts[role] as string];
    return h
      ? { id: h.id, address: h.address, sshPort: String(h.sshPort), username: h.username }
      : {};
  };
  const tctx = (role: string, exitRole?: string): TemplateContext => ({
    inputs,
    facts: {},
    lock: scheme.lock,
    host: hostInfo(role),
    hosts: Object.fromEntries(roles.map((r) => [r, hostInfo(r)])),
    roles,
    roleFacts: {},
    security: securityTemplateValues(plan.security, layout.hosts[role] as string),
    features: featuresTemplateValues(plan.features),
    exit: exitFieldsOf(layout, exitRole ?? role, hosts),
  });

  const perRole: Record<string, { steps: OverviewStep[]; estimateSec: number }> =
    Object.fromEntries(roles.map((r) => [r, { steps: [], estimateSec: 0 }]));
  let total = 0;
  for (const stage of scheme.stages) {
    let stageMax = 0;
    for (const role of stageRoles(stage, scheme, layout)) {
      const iterations: Array<string | undefined> = stage.forEach
        ? (layout.groups[stage.forEach] ?? [])
        : [undefined];
      let roleSec = 0;
      for (const exitRole of iterations) {
        const ctx = tctx(role, exitRole);
        const stageVerdict = evalStatic(stage.whenRaw, ctx);
        if (stageVerdict === 'no') continue;
        for (const step of stage.steps) {
          const v = both(stageVerdict, evalStatic(step.whenRaw, ctx));
          if (v === 'no') continue;
          const entry = perRole[role] as { steps: OverviewStep[]; estimateSec: number };
          entry.steps.push(toOverviewStep(step, v === 'maybe', exitRole));
          const sec = step.estimateSec ?? DEFAULT_STEP_SEC;
          entry.estimateSec += sec;
          roleSec += sec;
        }
      }
      stageMax = Math.max(stageMax, roleSec);
    }
    total += stageMax;
  }

  const userActions: string[] = [];
  const multiHost = roles.length > 1;
  for (const role of roles) {
    const id = layout.hosts[role] as string;
    const port = sshPortFor(plan.security, id);
    if (port === 22) continue;
    const who = multiHost ? `${id}（${role}）` : '';
    userActions.push(
      `在云厂商安全组放行 ${who}TCP ${port}（部署到改端口这一步时会检查）`,
      `部署完成后 SSH 登录${who ? ` ${who}` : ''}请使用新端口 ${port}（ssh -p ${port} ...）`,
    );
  }
  const hostIds = [...new Set(roles.map((r) => layout.hosts[r] as string))];
  if (plan.security.disablePassword) {
    for (const id of hostIds) {
      userActions.push(`部署后密码登录会关闭；自己登录请先运行 vps-pilot host export-key ${id}`);
    }
  }
  if (plan.security.firewall && !scheme.steps.some((st) => st.origin.id === 'common/firewall')) {
    userActions.push(
      '本方案不支持“启用防火墙”选项，已忽略（不会开启 ufw）；请用云厂商安全组限制端口',
    );
  }
  if (hostIds.some((id) => plan.systemState[id] === 'existing')) {
    userActions.push('已做加强备份；reset 只撤销本工具的改动');
  }
  if (plan.features.cdn && scheme.def.capabilities.features.includes('cdn')) {
    userActions.push(
      `CDN 备用入口需要 Cloudflare：域名 ${plan.cdn?.domain ?? '（未填）'} 要托管在 Cloudflare，` +
        '并在本机保存 API Token（权限：Zone:Read、DNS:Edit、SSL and Certificates:Edit、Zone Settings:Read）',
    );
  }

  const addressOf = (role: string) => hosts[layout.hosts[role] as string]?.address ?? '';
  const entries: OverviewEntry[] = entriesFor(plan, scheme.def.capabilities.protocols).map((e) => {
    const cdn = e.connectRole === 'cdn';
    return {
      id: e.id,
      label: e.label,
      protocol: e.protocol,
      transport: e.transport,
      exitRole: e.exitRole,
      connectRole: e.connectRole,
      connectHostId: cdn ? undefined : layout.hosts[e.connectRole],
      connectAddress: cdn ? (plan.cdn?.domain ?? '') : addressOf(e.connectRole),
      // 客户端与 Cloudflare 回源共用同一个 cdnPort（例如 2053 / 2087 / 8443）
      port: e.portValue ?? inputs[e.portInput] ?? '',
    };
  });
  const open = openPorts(plan, inputs, scheme.def.capabilities.protocols);
  const openList: OverviewOpenPorts[] = roles.map((role) => ({
    role,
    hostId: layout.hosts[role] as string,
    address: addressOf(role),
    ...(open[role] ?? { tcp: [], udp: [], cloudflareOnly: [] }),
  }));

  return {
    hosts: roles.map((role) => {
      const hostId = layout.hosts[role] as string;
      const entry = perRole[role] as { steps: OverviewStep[]; estimateSec: number };
      return {
        role,
        hostId,
        address: hosts[hostId]?.address ?? '',
        systemState: plan.systemState[hostId] ?? 'fresh',
        steps: entry.steps,
        estimateSec: entry.estimateSec,
      };
    }),
    entries,
    openPorts: openList,
    userActions,
    conflicts,
    preflightFailures,
    estimateSec: total,
    blocking: conflicts.some((c) => c.severity === 'error') || preflightFailures.length > 0,
  };
}

/** 当前角色的出口属性（${exit.*} 用）。 */
function exitFieldsOf(
  layout: ReturnType<typeof layoutFor>,
  role: string,
  hosts: Record<string, HostRecord>,
): Record<string, string> | undefined {
  const found = layout.exits.find((e) => e.role === role);
  if (!found) return undefined;
  return {
    id: found.spec.id,
    role: found.role,
    host: found.spec.host,
    address: hosts[found.spec.host]?.address ?? '',
    relayPort: found.spec.relayPort,
    direct: found.spec.direct,
    cdn: found.spec.cdn,
  };
}

function toOverviewStep(step: ResolvedStep, maybe: boolean, exitRole?: string): OverviewStep {
  if (!exitRole) {
    return {
      key: step.key,
      title: step.title,
      risk: step.risk,
      protected: step.risk === 'dangerous',
      maybe,
    };
  }
  const exitId = exitRole.startsWith('landing:') ? exitRole.slice('landing:'.length) : exitRole;
  const title = exitId
    ? step.title.endsWith('）') || step.title.endsWith(')')
      ? `${step.title} · ${exitId}`
      : `${step.title}（${exitId}）`
    : step.title;
  return {
    key: `${exitRole}:${step.key}`,
    title,
    risk: step.risk,
    protected: step.risk === 'dangerous',
    maybe,
  };
}
