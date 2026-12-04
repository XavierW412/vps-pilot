import type { PlanSummary } from '../types.js';

export type PlanAction = 'deploy' | 'resume' | 'reset';

export interface PlanActionSpec {
  action: PlanAction;
  label: string;
  confirm?: string;
}

/** 还原不会重新部署：说清楚后果（会卸载节点、会影响同一主机上的其他计划）。 */
export const RESET_CONFIRM =
  '还原会对这个计划里的每台主机执行还原：撤销本工具做过的改动，并清除这些主机上的所有部署记录。' +
  '节点会被卸载，同一台主机上的其他计划也会受影响；还原后不会自动重新部署，需要时请重新部署。确定还原吗？';

const ACTIONS: PlanActionSpec[] = [
  { action: 'deploy', label: '开始部署' },
  { action: 'resume', label: '续跑' },
  { action: 'reset', label: '还原服务器（撤销本工具的改动）', confirm: RESET_CONFIRM },
];

/** 计划详情页显示的操作：draft 且状态未损坏时没有东西可还原，不显示还原按钮；state.json 损坏时允许还原清理。 */
export function planActions(status: PlanSummary['status'], stateCorrupt = false): PlanActionSpec[] {
  return ACTIONS.filter((a) => a.action !== 'reset' || status !== 'draft' || stateCorrupt);
}

export type RemoveHostResult =
  | { status: 'removed' }
  | { status: 'needConfirm'; message: string }
  | { status: 'error'; message: string };

/**
 * 删除主机：vault-key 主机（本工具管理的私钥是唯一凭据）后端先返回 E_CONFIRM_REQUIRED，
 * 界面二次确认（提示先 host export-key 导出私钥）后带 confirm 重发。
 */
export async function attemptRemoveHost(
  remove: (id: string, confirm: boolean) => Promise<unknown>,
  id: string,
  confirm: boolean,
  toError: (e: unknown) => { code: string; message: string },
): Promise<RemoveHostResult> {
  try {
    await remove(id, confirm);
    return { status: 'removed' };
  } catch (e) {
    const err = toError(e);
    if (err.code === 'E_CONFIRM_REQUIRED' && !confirm) {
      return { status: 'needConfirm', message: err.message };
    }
    return { status: 'error', message: err.message };
  }
}

export function hostAuthLabel(auth: string): string {
  switch (auth) {
    case 'password':
      return '密码';
    case 'key':
      return '私钥文件';
    case 'vault-key':
      return '本工具管理的密钥';
    default:
      return auth;
  }
}
