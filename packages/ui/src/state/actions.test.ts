import { describe, expect, it, vi } from 'vitest';
import { ApiError, api, setFetch } from '../api.js';
import { attemptRemoveHost, hostAuthLabel, planActions, RESET_CONFIRM } from './actions.js';

const toError = (e: unknown) => e as ApiError;

describe('planActions', () => {
  it('draft 不显示还原；其余状态显示，文案是“还原服务器”而不是“重置并重新部署”', () => {
    expect(planActions('draft').map((a) => a.action)).toEqual(['deploy', 'resume']);
    expect(planActions('draft', false).map((a) => a.action)).toEqual(['deploy', 'resume']);
    const corruptReset = planActions('draft', true).find((a) => a.action === 'reset');
    expect(corruptReset?.confirm).toBe(RESET_CONFIRM);
    for (const st of ['deployed', 'failed', 'running']) {
      const reset = planActions(st).find((a) => a.action === 'reset');
      expect(reset?.label).toBe('还原服务器（撤销本工具的改动）');
      expect(reset?.label).not.toContain('重新部署');
      expect(reset?.confirm).toBe(RESET_CONFIRM);
    }
  });
  it('确认文案写明：卸载节点、影响同一主机的其他计划、不会自动重新部署', () => {
    expect(RESET_CONFIRM).toContain('卸载');
    expect(RESET_CONFIRM).toContain('其他计划');
    expect(RESET_CONFIRM).toContain('不会自动重新部署');
  });
});

describe('attemptRemoveHost', () => {
  it('成功', async () => {
    const remove = vi.fn(async () => undefined);
    expect(await attemptRemoveHost(remove, 'h', false, toError)).toEqual({ status: 'removed' });
    expect(remove).toHaveBeenCalledWith('h', false);
  });

  it('E_CONFIRM_REQUIRED：要求二次确认；确认后带 confirm 重发', async () => {
    const calls: boolean[] = [];
    const remove = async (_id: string, confirm: boolean) => {
      calls.push(confirm);
      if (!confirm) throw new ApiError('E_CONFIRM_REQUIRED', '先导出私钥', 409);
    };
    const first = await attemptRemoveHost(remove, 'vk', false, toError);
    expect(first).toEqual({ status: 'needConfirm', message: '先导出私钥' });
    expect(await attemptRemoveHost(remove, 'vk', true, toError)).toEqual({ status: 'removed' });
    expect(calls).toEqual([false, true]);
  });

  it('其他错误原样报告（已确认后仍 E_CONFIRM_REQUIRED 也当错误，不循环）', async () => {
    const remove = async () => {
      throw new ApiError('E_RUN_ACTIVE', '正在使用', 409);
    };
    expect(await attemptRemoveHost(remove, 'h', false, toError)).toEqual({
      status: 'error',
      message: '正在使用',
    });
    const again = async () => {
      throw new ApiError('E_CONFIRM_REQUIRED', 'x', 409);
    };
    expect((await attemptRemoveHost(again, 'h', true, toError)).status).toBe('error');
  });
});

describe('api.removeHost', () => {
  it('confirm=true 时带 ?confirm=1', async () => {
    const fn = vi.fn(async () => new Response(null, { status: 204 }));
    setFetch(fn as unknown as typeof fetch);
    await api.removeHost('a b', true);
    await api.removeHost('a b');
    expect(fn.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      '/api/hosts/a%20b?confirm=1',
      '/api/hosts/a%20b',
    ]);
    setFetch(undefined);
  });
});

describe('hostAuthLabel', () => {
  it('vault-key 显示“本工具管理的密钥”', () => {
    expect(hostAuthLabel('vault-key')).toBe('本工具管理的密钥');
    expect(hostAuthLabel('password')).toBe('密码');
    expect(hostAuthLabel('key')).toBe('私钥文件');
  });
});
