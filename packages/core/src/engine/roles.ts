import type { ExitSpec, Plan } from '../plan/types.js';

/**
 * 角色展开：把计划里的「中转机 + N 个出口（落地机）」变成编排器能用的具体角色。
 *
 * - 单机方案：角色 = ['main']
 * - 中转方案（老格式，没有 exits）：角色 = 计划里写的键（relay + landing；自定义方案可以是任意角色名）
 * - 中转方案（多出口）：角色 = ['relay', 'landing:<出口 id>' …]
 *
 * 角色组（剧本里的 hosts 列表）是给剧本用的抽象名：
 *   - 'relay'  → 中转机
 *   - 'landing' → 所有落地机（多出口时每个落地机一份密钥、一份事实）
 * 剧本里的 stage.on 写角色组，编排器展开成具体角色；stage.forEach 写角色组时，
 * 步骤会对组里的每个角色各跑一次（参数里的 ${exit.*} 取当前出口）。
 */

/** 角色组名（与剧本里的 hosts 一致）。 */
export const ROLE_GROUP_RELAY = 'relay';
export const ROLE_GROUP_LANDING = 'landing';

export interface ExitRole {
  /** 具体角色名（多出口时是 landing:<id>） */
  role: string;
  /** 出口定义 */
  spec: ExitSpec;
}

export interface RoleLayout {
  /** 具体角色（执行顺序：中转机在前，落地机按计划顺序） */
  roles: string[];
  /** 角色组 → 具体角色 */
  groups: Record<string, string[]>;
  /** 具体角色 → 主机 id */
  hosts: Record<string, string>;
  /** 出口（落地机）列表 */
  exits: ExitRole[];
  /** 中转机角色 */
  relayRole?: string;
}

/**
 * 出口 id 对应的具体角色名：显式写了 exits 的计划一律用 landing:<id>（向导与状态里的口径要一致，
 * 否则查不到上次部署的端口）；老格式的计划（没有 exits）沿用 landing。
 */
export function exitRoleName(id: string, total: number, explicit = false): string {
  if (total <= 1 && !explicit) return ROLE_GROUP_LANDING;
  return `${ROLE_GROUP_LANDING}:${id}`;
}

/** 计划的有效出口列表：多出口时用 exits，老格式（hosts.landing）合成一个。 */
export function exitsOf(plan: Plan): ExitSpec[] {
  if (plan.exits?.length) return plan.exits;
  const landingHost = plan.hosts[ROLE_GROUP_LANDING];
  if (!landingHost) return [];
  return [
    {
      id: ROLE_GROUP_LANDING,
      host: landingHost,
      relayPort: plan.inputs.relayPort ?? '',
      direct: 'false',
      cdn: plan.features.cdn ? 'true' : 'false',
      ...(plan.hy2HopRange ? { hy2HopRange: plan.hy2HopRange } : {}),
    },
  ];
}

/** 展开计划的角色。 */
export function layoutFor(plan: Plan): RoleLayout {
  const hostKeys = Object.keys(plan.hosts);

  if (plan.topology !== 'relay') {
    // 单机：角色就是计划里写的键（一般是 main）
    const roles = hostKeys.length ? hostKeys : ['main'];
    const groups: Record<string, string[]> = {};
    for (const r of roles) groups[r] = [r];
    return {
      roles,
      groups,
      hosts: { ...plan.hosts },
      exits: [],
    };
  }

  // 多出口：中转机 + 每个落地机一个角色
  if (plan.exits?.length) {
    const relayRole = ROLE_GROUP_RELAY;
    const relayHost = plan.hosts[relayRole];
    if (!relayHost) throw new Error('多出口的计划里缺少中转机（hosts.relay）');
    const total = plan.exits.length;
    const exits: ExitRole[] = plan.exits.map((spec) => ({
      role: exitRoleName(spec.id, total, true),
      spec,
    }));
    const hosts: Record<string, string> = { [relayRole]: relayHost };
    for (const e of exits) hosts[e.role] = e.spec.host;
    return {
      roles: [relayRole, ...exits.map((e) => e.role)],
      groups: {
        [relayRole]: [relayRole],
        [ROLE_GROUP_LANDING]: exits.map((e) => e.role),
      },
      hosts,
      exits,
      relayRole,
    };
  }

  // 老格式：角色就是计划里写的键（relay + landing；自定义方案可以是任意角色名）
  const roles = hostKeys;
  const groups: Record<string, string[]> = {};
  for (const r of roles) groups[r] = [r];
  const exits: ExitRole[] = exitsOf(plan).map((spec) => ({ role: ROLE_GROUP_LANDING, spec }));
  return {
    roles,
    groups,
    hosts: { ...plan.hosts },
    exits,
    relayRole: roles.includes(ROLE_GROUP_RELAY) ? ROLE_GROUP_RELAY : undefined,
  };
}

/** 角色属于哪个出口（不是落地机则 undefined）。 */
export function exitOfRole(layout: RoleLayout, role: string): ExitRole | undefined {
  return layout.exits.find((e) => e.role === role);
}
