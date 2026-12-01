import { join } from 'node:path';
import {
  type AgentRuntime,
  DeploymentStore,
  dataDir,
  HostStore,
  IncidentBook,
  knowledgeDir,
  PiRuntime,
  PlanStore,
  ProviderStore,
  providerKeyName,
  Vault,
} from '@vps-pilot/core';

/** CLI 用到的全部本地存储。 */
export interface Env {
  dir: string;
  vault: Vault;
  hosts: HostStore;
  deployments: DeploymentStore;
  providers: ProviderStore;
  plans: PlanStore;
  incidents: IncidentBook;
  agent(): Promise<AgentRuntime | null>;
}

export async function openEnv(): Promise<Env> {
  const dir = dataDir();
  const vault = await Vault.open(dir);
  const providers = new ProviderStore(dir);
  return {
    dir,
    vault,
    hosts: new HostStore(dir),
    deployments: new DeploymentStore(dir),
    providers,
    plans: new PlanStore(dir),
    incidents: new IncidentBook(join(dir, 'incidents'), join(knowledgeDir(), 'incidents')),
    async agent() {
      const cfg = providers.active();
      if (!cfg) return null;
      const key = await vault.get(providerKeyName(cfg.id));
      if (!key) return null;
      return new PiRuntime(cfg, key);
    },
  };
}
