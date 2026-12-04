/**
 * 凭据轮换的执行部分：生成新凭据 → 写密钥库 → 重跑受影响的步骤 → 失败时回滚。
 *
 * 这里不碰 SSH、不碰订阅、不碰交付包（那些由调用方做），方便单测。
 */
import type { LoadedScheme } from '../playbook/types.js';
import type { Vault } from '../secrets/vault.js';
import { deploySecretKey } from '../store/deployments.js';
import { generateSecretValues, type RotationAction } from './rotate.js';

/** 执行一步的接口（由编排器实现；单测里用假的）。 */
export interface RotationRunner {
  /** 执行一个步骤（选择器：角色:步骤 id）；返回是否成功 */
  run(
    selector: string,
    opts: {
      stepParams?: Record<string, Record<string, string>>;
      extraSecrets?: Record<string, string>;
    },
  ): Promise<{ ok: boolean; message?: string }>;
}

export interface ApplyRotationInput {
  vault: Vault;
  scheme: LoadedScheme;
  actions: RotationAction[];
  runner: RotationRunner;
  /** 额外传给步骤的参数（例如强制重置面板凭据） */
  stepParams?: Record<string, Record<string, string>>;
}

export interface ApplyRotationResult {
  ok: boolean;
  /** 已经切换成功的动作（远端与本地密钥库都是新凭据） */
  done: RotationAction[];
  /** 失败的动作（本地密钥库已回滚成旧值，远端仍是旧凭据） */
  failed?: RotationAction;
  message?: string;
  /** 旧凭据（名称 → 值），交给调用方登记到脱敏器 */
  extraSecrets: Record<string, string>;
  /** 每一步实际写入密钥库的新值（名称 → 值），供调用方展示 / 排查 */
  fresh: Record<string, string>;
}

/**
 * 轮换：每个动作单独进行（生成 → 写库 → 跑步骤）。
 * 某一步失败时，只回滚这一步的凭据（远端还没换，本地也要换回旧的），
 * 已经成功的步骤不回滚（远端已经是新凭据，回滚会让两边不一致）。
 */
export async function applyRotation(input: ApplyRotationInput): Promise<ApplyRotationResult> {
  const { vault, scheme, actions, runner } = input;
  const schemeId = scheme.def.id;

  // 先生成新值：才知道一共要写哪些键（x25519 会连公钥一起产出），
  // 这样旧值快照和回滚都覆盖到全部键，不会漏掉配对的公钥。
  const freshValues: Record<string, string>[] = actions.map((action) =>
    generateSecretValues(scheme.def.secrets, action.secretNames),
  );

  const olds: Record<string, string>[] = [];
  const extraSecrets: Record<string, string> = {};
  for (const [i, action] of actions.entries()) {
    const old: Record<string, string> = {};
    for (const name of Object.keys(freshValues[i] as Record<string, string>)) {
      const value = await vault.get(deploySecretKey(action.hostId, schemeId, name));
      if (!value) continue;
      old[name] = value;
      extraSecrets[`old.${action.role}.${name}`] = value;
    }
    olds.push(old);
  }

  const done: RotationAction[] = [];
  const fresh: Record<string, string> = {};
  for (const [i, action] of actions.entries()) {
    const values = freshValues[i] as Record<string, string>;
    const toSave: Record<string, string> = {};
    for (const [name, value] of Object.entries(values)) {
      toSave[deploySecretKey(action.hostId, schemeId, name)] = value;
      fresh[`${action.role}.${name}`] = value;
    }
    await vault.setMany(toSave);

    let result: { ok: boolean; message?: string };
    try {
      result = await runner.run(`${action.role}:${action.stepId}`, {
        ...(input.stepParams ? { stepParams: input.stepParams } : {}),
        extraSecrets,
      });
    } catch (err) {
      // 编排器在连不上机器、计划不合法等情况下会直接抛异常：
      // 这也是“这一步没切换成功”，必须走回滚，否则本地密钥库会停在从未下发的新凭据上
      result = { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
    if (!result.ok) {
      // 这一步远端没换成功：本地也要换回旧值，避免两边不一致
      const back: Record<string, string> = {};
      for (const [name, value] of Object.entries(olds[i] ?? {})) {
        back[deploySecretKey(action.hostId, schemeId, name)] = value;
      }
      if (Object.keys(back).length) await vault.setMany(back);
      return {
        ok: false,
        done,
        failed: action,
        message: result.message,
        extraSecrets,
        fresh,
      };
    }
    done.push(action);
  }
  return { ok: true, done, extraSecrets, fresh };
}
