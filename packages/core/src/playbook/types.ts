import { z } from 'zod';

const kebab = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const RiskSchema = z.enum(['safe', 'normal', 'dangerous']);
export type Risk = z.infer<typeof RiskSchema>;

const withSchema = z.record(z.string(), z.string()).default({});

const StepDefSchema = z
  .object({
    id: z.string().regex(kebab),
    title: z.string().min(1),
    script: z.string().optional(),
    local: z.string().optional(),
    risk: RiskSchema.default('normal'),
    timeoutSec: z.number().int().positive().default(300),
  })
  .refine((s) => Boolean(s.script) !== Boolean(s.local), {
    message: 'script 和 local 必须二选一',
  });
export type StepDef = z.infer<typeof StepDefSchema>;

export const ModuleSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/),
  version: z.string(),
  title: z.string(),
  description: z.string().optional(),
  osAdapter: z.boolean().default(true),
  params: z
    .record(
      z.string(),
      z.object({
        description: z.string().optional(),
        required: z.boolean().default(false),
        default: z.string().optional(),
      }),
    )
    .default({}),
  steps: z.array(StepDefSchema).min(1),
});
export type ModuleDef = z.infer<typeof ModuleSchema>;

export const InputDefSchema = z.object({
  type: z.enum(['string', 'port', 'hostname', 'enum', 'boolean']),
  title: z.string(),
  description: z.string().optional(),
  default: z.string().optional(),
  options: z.array(z.string()).optional(),
  suggestions: z.array(z.string()).optional(),
});
export type InputDef = z.infer<typeof InputDefSchema>;

export const SecretDefSchema = z.discriminatedUnion('generate', [
  z.object({ generate: z.literal('token'), length: z.number().int().min(4).max(128) }),
  z.object({ generate: z.literal('hex'), length: z.number().int().min(2).max(64) }),
  z.object({ generate: z.literal('uuid') }),
  z.object({
    generate: z.literal('port'),
    min: z.number().int().min(1024),
    max: z.number().int().max(65535),
  }),
  z.object({ generate: z.literal('x25519'), pair: z.string() }),
]);
export type SecretDef = z.infer<typeof SecretDefSchema>;

const PipelineModuleSchema = z.object({
  module: z.string(),
  with: withSchema,
  when: z.string().optional(),
});

const PipelineStepSchema = z
  .object({
    step: z.string().regex(kebab),
    title: z.string(),
    script: z.string().optional(),
    local: z.string().optional(),
    risk: RiskSchema.default('normal'),
    timeoutSec: z.number().int().positive().default(300),
    with: withSchema,
    when: z.string().optional(),
  })
  .refine((s) => Boolean(s.script) !== Boolean(s.local), {
    message: 'script 和 local 必须二选一',
  });

export const SchemeSchema = z.object({
  id: z.string().regex(kebab),
  version: z.string(),
  title: z.string(),
  description: z.string().optional(),
  hosts: z.array(z.string()).min(1),
  inputs: z.record(z.string(), InputDefSchema).default({}),
  secrets: z.record(z.string(), SecretDefSchema).default({}),
  pipeline: z.array(z.union([PipelineModuleSchema, PipelineStepSchema])).min(1),
});
export type SchemeDef = z.infer<typeof SchemeSchema>;

export const VersionsLockSchema = z.object({
  schemaVersion: z.literal(1),
  components: z.record(z.string(), z.record(z.string(), z.string())),
  supportedOs: z.record(z.string(), z.array(z.string())),
  supportedArch: z.array(z.string()),
});
export type VersionsLock = z.infer<typeof VersionsLockSchema>;

/** 展开后的单个可执行步骤。 */
export interface ResolvedStep {
  /** 全局唯一键：common/init/apt-prepare、single-3xui/install-3xui */
  key: string;
  title: string;
  kind: 'remote' | 'local';
  /** remote：脚本绝对路径 */
  scriptFile?: string;
  /** local：本地动作名 */
  localAction?: string;
  risk: Risk;
  timeoutSec: number;
  osAdapter: boolean;
  /** 未解析的参数模板，运行时根据最新事实解析 */
  withRaw: Record<string, string>;
  whenRaw?: string;
  /** 所属模块（或方案）及其版本，写入错题本 */
  origin: { id: string; version: string };
}

export interface LoadedScheme {
  def: SchemeDef;
  dir: string;
  steps: ResolvedStep[];
  lock: VersionsLock;
  /** 给排错 agent 的指南文件（通用 + 方案） */
  agentGuides: string[];
}
