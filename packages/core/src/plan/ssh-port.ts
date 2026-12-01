import type { LoadedScheme } from '../playbook/types.js';
import { RANDOM_SSH_PORT_MAX, RANDOM_SSH_PORT_MIN, randomSshPort } from './types.js';

/** 方案所有 `type: port` 输入的取值（用户值，没有则默认值）。 */
export function portInputValues(scheme: LoadedScheme, inputs: Record<string, string>): number[] {
  const out: number[] = [];
  for (const [name, def] of Object.entries(scheme.def.inputs)) {
    if (def.type !== 'port') continue;
    const n = Number((inputs[name] ?? def.default ?? '').trim());
    if (Number.isInteger(n) && n > 0) out.push(n);
  }
  return out;
}

/** 随机端口撞上 taken 时顺延到下一个不冲突的（在 10000–19999 内循环），结果是确定的。 */
export function avoidPorts(port: number, taken: number[]): number {
  let p = port;
  for (let i = 0; i <= RANDOM_SSH_PORT_MAX - RANDOM_SSH_PORT_MIN && taken.includes(p); i++) {
    p = p >= RANDOM_SSH_PORT_MAX ? RANDOM_SSH_PORT_MIN : p + 1;
  }
  return p;
}

/**
 * 新部署的 SSH 端口默认值，按顺序：
 * ① 主机记录里的端口 ≠ 22（等于不改）；② 同方案上次部署状态里的端口；③ 随机（避开节点端口）。
 */
export function defaultSshPort(o: {
  hostPorts: number[];
  previousPort?: number;
  taken?: number[];
  random?: number;
}): number {
  const current = o.hostPorts.find((p) => p !== 22);
  if (current !== undefined) return current;
  if (o.previousPort !== undefined) return o.previousPort;
  return avoidPorts(o.random ?? randomSshPort(), o.taken ?? []);
}
