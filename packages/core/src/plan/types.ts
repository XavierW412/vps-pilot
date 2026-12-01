import { z } from 'zod';

export const SystemStateSchema = z.enum(['fresh', 'existing']);
export type SystemState = z.infer<typeof SystemStateSchema>;

export const SecuritySchema = z.object({
  sshKeyLogin: z.boolean().default(true),
  disablePassword: z.boolean().default(true),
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

export const RECOMMENDED_SECURITY: Security = {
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
