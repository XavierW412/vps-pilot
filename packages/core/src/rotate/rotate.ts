/**
 * 凭据轮换的纯逻辑：算清楚「轮换哪些角色的哪些凭据、要重跑哪些远端步骤」。
 *
 * 这里只做计算，不碰密钥库、不连 SSH；真正执行在 CLI 的 rotate 命令里。
 */
import type { SecretDef } from '../playbook/types.js';
import { randomHex, randomToken, uuid, x25519KeyPair } from '../util/random.js';

/** 可轮换的凭据种类。 */
export type RotateKind = 'reality' | 'hy2' | 'cdn' | 'panel';

export const ROTATE_KINDS: readonly RotateKind[] = ['reality', 'hy2', 'cdn', 'panel'];

/** 每种凭据对应的密钥名（reality 的公钥是私钥的配对项，生成时自动一起产出）。 */
export const ROTATE_SECRETS: Record<RotateKind, readonly string[]> = {
  reality: ['clientUuid', 'realityPrivateKey', 'realityShortId'],
  hy2: ['hy2Password'],
  cdn: ['cdnClientUuid', 'cdnPath'],
  panel: ['panelPassword'],
};

/** 每种凭据对应的远端步骤（步骤 id；脚本在 single-3xui 方案里）。 */
export const ROTATE_STEPS: Record<RotateKind, string> = {
  reality: 'add-inbound',
  hy2: 'add-hysteria2',
  cdn: 'add-cdn-inbound',
  panel: 'panel-lockdown',
};

/** 部署状态里的步骤状态。 */
export interface StepState {
  status: string;
}

/** 一次轮换要做的事：某个角色的某类凭据。 */
export interface RotationAction {
  role: string;
  hostId: string;
  kind: RotateKind;
  /** 要重跑的远端步骤 id */
  stepId: string;
  /** 要轮换的密钥名 */
  secretNames: string[];
}

/**
 * 判断某个步骤键属于哪个角色。
 * 状态里的键是 `角色:步骤key`（多出口时是 `角色:出口:步骤key`），角色名本身可能带冒号（landing:lisa），
 * 所以用「已知角色名」从长到短匹配，避免把 landing:lisa 的步骤算到 landing 上。
 */
export function roleOfStepKey(key: string, roles: readonly string[]): string | undefined {
  const hit = roles
    .filter((r) => key === r || key.startsWith(`${r}:`))
    .sort((a, b) => b.length - a.length)[0];
  return hit;
}

/** 某个角色是否跑过某个步骤（按步骤 id 精确匹配，例如 add-inbound 不匹配 add-cdn-inbound）。 */
export function roleStepStatus(
  steps: Record<string, StepState>,
  roles: readonly string[],
  role: string,
  stepId: string,
): string | undefined {
  const suffix = `/${stepId}`;
  for (const [key, st] of Object.entries(steps)) {
    if (!key.endsWith(suffix)) continue;
    if (roleOfStepKey(key, roles) !== role) continue;
    return st.status;
  }
  return undefined;
}

/** 步骤状态算“已启用”：跑成功或重跑时检查通过（satisfied）都算；skipped / failed 不算。 */
const ENABLED_STATUSES = new Set(['ok', 'satisfied']);

/** 该角色上启用的凭据种类（按上次部署的步骤状态判断）。 */
export function enabledKindsFor(
  steps: Record<string, StepState>,
  roles: readonly string[],
  role: string,
): RotateKind[] {
  const out: RotateKind[] = [];
  for (const kind of ROTATE_KINDS) {
    const status = roleStepStatus(steps, roles, role, ROTATE_STEPS[kind]);
    // skipped / failed 都视为没启用（例如没开 CDN 时 add-cdn-inbound 是 skipped）
    if (status !== undefined && ENABLED_STATUSES.has(status)) out.push(kind);
  }
  return out;
}

export interface PlanRotationInput {
  /** 参与本次部署的角色 */
  roles: readonly string[];
  /** 角色 → 主机 id */
  hosts: Record<string, string>;
  /** 上次部署的步骤状态 */
  steps: Record<string, StepState>;
  /** 用户选择的凭据种类 */
  kinds: readonly RotateKind[];
}

/**
 * 算出要轮换的动作列表。
 * 只轮换「该角色上确实启用过」的凭据（例如没开 CDN 就不碰 CDN 的 UUID 和路径）。
 */
export function planRotation(input: PlanRotationInput): RotationAction[] {
  const actions: RotationAction[] = [];
  for (const role of input.roles) {
    const hostId = input.hosts[role];
    if (!hostId) continue;
    const enabled = enabledKindsFor(input.steps, input.roles, role);
    for (const kind of input.kinds) {
      if (!enabled.includes(kind)) continue;
      actions.push({
        role,
        hostId,
        kind,
        stepId: ROTATE_STEPS[kind],
        secretNames: [...ROTATE_SECRETS[kind]],
      });
    }
  }
  return actions;
}

/**
 * 按方案里的密钥定义生成新的值。
 * 只支持本地可生成的类型（token / hex / uuid / x25519）；external 的（证书等）不轮换。
 */
export function generateSecretValues(
  defs: Record<string, SecretDef>,
  names: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const def = defs[name];
    if (!def) throw new Error(`方案里没有密钥 ${name}，不能轮换`);
    switch (def.generate) {
      case 'token':
        out[name] = randomToken(def.length);
        break;
      case 'hex':
        out[name] = randomHex(def.length);
        break;
      case 'uuid':
        out[name] = uuid();
        break;
      case 'x25519': {
        const pair = x25519KeyPair();
        out[name] = pair.privateKey;
        out[def.pair] = pair.publicKey;
        break;
      }
      default:
        throw new Error(`密钥 ${name} 不能自动轮换（generate=${def.generate}）`);
    }
  }
  return out;
}

/** 解析 --only 的参数：逗号分隔的凭据种类。 */
export function parseRotateKinds(raw: string): RotateKind[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length) throw new Error('--only 后面要写凭据种类');
  const out: RotateKind[] = [];
  for (const p of parts) {
    if (!ROTATE_KINDS.includes(p as RotateKind)) {
      throw new Error(`不知道的凭据种类 ${p}（可选：${ROTATE_KINDS.join('、')}）`);
    }
    if (!out.includes(p as RotateKind)) out.push(p as RotateKind);
  }
  return out;
}
