import { z } from 'zod';
import { randomPort } from '../util/random.js';

export const SystemStateSchema = z.enum(['fresh', 'existing']);
export type SystemState = z.infer<typeof SystemStateSchema>;

export const SecuritySchema = z.object({
  sshKeyLogin: z.boolean().default(true),
  disablePassword: z.boolean().default(true),
  /**
   * schema 默认 22（手写 YAML 省略时不改端口）。
   * 所有“生成”计划的入口（向导、deploy 快捷方式）都要显式写入端口，默认是随机高位端口。
   */
  sshPort: z.number().int().min(1).max(65535).default(22),
  fail2ban: z.boolean().default(true),
  /** 测试记录问题 3 查明前默认关闭 */
  firewall: z.boolean().default(false),
});
export type Security = z.infer<typeof SecuritySchema>;

export const PlanOptionsSchema = z.object({
  agent: z.boolean().default(true),
  /** false = agent 想执行需确认的命令时一律拒绝 */
  agentConfirm: z.boolean().default(true),
});
export type PlanOptions = z.infer<typeof PlanOptionsSchema>;

export const PlanSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    scheme: z.string(),
    /** 角色 → 主机 id */
    hosts: z.record(z.string(), z.string()),
    /** 主机 id → 系统状态 */
    systemState: z.record(z.string(), SystemStateSchema).default({}),
    // zod 4 的 default 不会再解析默认值，用 prefault 才能得到内层的全部默认值
    security: SecuritySchema.prefault({}),
    inputs: z.record(z.string(), z.string()).default({}),
    options: PlanOptionsSchema.prefault({}),
  })
  .strict();
export type Plan = z.infer<typeof PlanSchema>;

/** 随机 SSH 端口范围：与 3x-ui 面板端口（20000–60000）不重叠，避开 443 等常用端口。 */
export const RANDOM_SSH_PORT_MIN = 10000;
export const RANDOM_SSH_PORT_MAX = 19999;

export function randomSshPort(): number {
  return randomPort(RANDOM_SSH_PORT_MIN, RANDOM_SSH_PORT_MAX);
}

/** 推荐的安全选项；SSH 端口每次调用随机（新计划用）。 */
export function recommendedSecurity(): Security {
  return {
    sshKeyLogin: true,
    disablePassword: true,
    sshPort: randomSshPort(),
    fail2ban: true,
    firewall: false,
  };
}

/**
 * 不改端口的固定安全选项（sshPort 22）。用于 v1 状态迁移（老部署没有改过端口）
 * 和测试基线；不要用它生成新计划。
 */
export const LEGACY_SECURITY: Security = {
  sshKeyLogin: true,
  disablePassword: true,
  sshPort: 22,
  fail2ban: true,
  firewall: false,
};

/** 模板 ${security.*} 用的扁平字符串表。 */
export function securityTemplateValues(s: Security): Record<string, string> {
  return {
    sshKeyLogin: String(s.sshKeyLogin),
    disablePassword: String(s.disablePassword),
    sshPort: String(s.sshPort),
    fail2ban: String(s.fail2ban),
    firewall: String(s.firewall),
    sshPortChanged: String(s.sshPort !== 22),
  };
}
