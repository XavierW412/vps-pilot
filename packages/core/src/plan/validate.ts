import { resolveInputs } from '../playbook/inputs.js';
import type { LoadedScheme } from '../playbook/types.js';
import type { HostStore } from '../store/hosts.js';
import { portInputValues } from './ssh-port.js';
import type { Plan } from './types.js';

/** 校验部署计划与方案、主机库是否一致；返回中文错误列表（空 = 合法）。 */
export function validatePlan(
  plan: Plan,
  scheme: LoadedScheme,
  hosts: Pick<HostStore, 'get'>,
): string[] {
  const errors: string[] = [];

  if (plan.scheme !== scheme.def.id) {
    errors.push(`计划的方案（${plan.scheme}）与加载的方案（${scheme.def.id}）不一致`);
  }

  const roles = Object.keys(plan.hosts);
  for (const r of scheme.def.hosts) {
    if (!roles.includes(r)) errors.push(`缺少角色的主机：${r}`);
  }
  for (const r of roles) {
    if (!scheme.def.hosts.includes(r)) errors.push(`方案没有这个角色：${r}`);
  }

  const byHost = new Map<string, string>();
  for (const [role, id] of Object.entries(plan.hosts)) {
    if (!hosts.get(id)) errors.push(`找不到主机：${id}（角色 ${role}）`);
    const prev = byHost.get(id);
    if (prev !== undefined) errors.push(`主机 ${id} 不能同时担任两个角色：${prev}、${role}`);
    else byHost.set(id, role);
  }

  const hostIds = new Set(Object.values(plan.hosts));
  for (const id of hostIds) {
    if (!(id in plan.systemState)) errors.push(`缺少主机的系统状态（fresh / existing）：${id}`);
  }
  for (const id of Object.keys(plan.systemState)) {
    if (!hostIds.has(id)) errors.push(`系统状态里有计划之外的主机：${id}`);
  }

  const sec = plan.security;
  if (sec.disablePassword && !sec.sshKeyLogin) {
    errors.push('禁用密码登录需要先开启密钥登录');
  }
  if (sec.sshPort !== 22 && !sec.sshKeyLogin) {
    errors.push('修改 SSH 端口需要开启密钥登录（改端口流程依赖密钥连接）');
  }

  if (sec.sshPort !== 22 && portInputValues(scheme, plan.inputs).includes(sec.sshPort)) {
    errors.push(`SSH 端口不能与节点端口相同（${sec.sshPort}）`);
  }

  for (const k of Object.keys(plan.inputs)) {
    if (!(k in scheme.def.inputs)) errors.push(`方案没有这个输入：${k}`);
  }
  try {
    resolveInputs(scheme, plan.inputs);
  } catch (e) {
    errors.push((e as Error).message);
  }

  return errors;
}
