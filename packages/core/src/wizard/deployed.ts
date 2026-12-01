import type { Plan } from '../plan/types.js';
import type { LoadedScheme } from '../playbook/types.js';
import { type DeploymentRef, type DeploymentState, refFor } from '../store/deployments.js';

/** 角色 → 这台机器上是否已有本工具完成的同方案部署（detectConflicts 的 deployedByUs）。 */
export function deployedByUs(
  plan: Plan,
  scheme: LoadedScheme,
  store: { load(ref: DeploymentRef): DeploymentState | null },
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const role of scheme.def.hosts) {
    const hostId = plan.hosts[role];
    if (!hostId) continue;
    const ref = refFor(plan, scheme);
    const state =
      'planName' in ref ? store.load(ref) : store.load({ hostId, schemeId: scheme.def.id });
    out[role] = Boolean(state?.completedAt && state.schemeId === scheme.def.id);
  }
  return out;
}
