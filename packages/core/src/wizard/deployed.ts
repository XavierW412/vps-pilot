import { layoutFor } from '../engine/roles.js';
import type { Plan } from '../plan/types.js';
import type { LoadedScheme } from '../playbook/types.js';
import { type DeploymentRef, type DeploymentState, refFor } from '../store/deployments.js';

/** 该角色在部署状态里是否有“安装 3x-ui”步骤曾经成功（ok / satisfied）。 */
function installedBy(state: DeploymentState, role: string): boolean {
  return Object.entries(state.steps).some(
    ([key, rec]) =>
      key.startsWith(`${role}:`) &&
      key.endsWith('/install-3xui') &&
      (rec.status === 'ok' || rec.status === 'satisfied'),
  );
}

/**
 * 角色 → 这台机器上的 3x-ui 是否是本工具装的（detectConflicts 的 deployedByUs）。
 * 不要求整个部署完成：部分完成后续跑、`--only` 之后再跑，都不能把自己装的 3x-ui 当成冲突。
 */
export function deployedByUs(
  plan: Plan,
  scheme: LoadedScheme,
  store: { load(ref: DeploymentRef): DeploymentState | null },
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const layout = layoutFor(plan);
  for (const role of layout.roles) {
    const hostId = layout.hosts[role];
    if (!hostId) continue;
    const ref = refFor(plan, scheme);
    const state =
      'planName' in ref ? store.load(ref) : store.load({ hostId, schemeId: scheme.def.id });
    out[role] = Boolean(state && state.schemeId === scheme.def.id && installedBy(state, role));
  }
  return out;
}

/** 角色 → 该主机上除本方案之外的其他方案的部署记录（otherSchemeConflicts 的输入）。 */
export function otherSchemesDeployed(
  plan: Pick<Plan, 'hosts'>,
  scheme: Pick<LoadedScheme, 'def'>,
  store: { otherSchemesOn(hostId: string, schemeId: string): string[] },
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const layout = layoutFor(plan as Plan);
  for (const role of layout.roles) {
    const hostId = layout.hosts[role];
    if (hostId) out[role] = store.otherSchemesOn(hostId, scheme.def.id);
  }
  return out;
}
