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
    estimateSec: z.number().int().positive().optional(),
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

export const InputDefSchema = z
  .object({
    type: z.enum(['string', 'port', 'hostname', 'enum', 'boolean']),
    title: z.string(),
    description: z.string().optional(),
    default: z.string().optional(),
    options: z.array(z.string()).optional(),
    suggestions: z.array(z.string()).optional(),
    /** port 类型：没有填写时在 [min, max] 内随机分配（allocatePorts） */
    random: z
      .object({ min: z.number().int().min(1).max(65535), max: z.number().int().min(1).max(65535) })
      .refine((r) => r.min <= r.max, { message: 'random.min 不能大于 max' })
      .optional(),
    /** port 类型：没有填写时从这些端口里随机选一个 */
    choices: z.array(z.string().regex(/^\d+$/)).min(1).optional(),
  })
  .refine((d) => (d.random === undefined && d.choices === undefined) || d.type === 'port', {
    message: 'random / choices 只能用于 port 类型的输入',
  })
  .refine((d) => d.random === undefined || d.choices === undefined, {
    message: 'random 与 choices 只能二选一',
  });
export type InputDef = z.infer<typeof InputDefSchema>;

/**
 * 多主机方案里，密钥属于哪个角色。
 * 写成数组（`on: [relay, landing]`）表示每个角色各生成一份：名字相同、值不同，
 * 各存到该角色主机的密钥库键下，只注入该角色。
 */
const onField = z.union([z.string(), z.array(z.string()).min(1)]).optional();

/** 密钥归属的角色列表（没写 on 时由调用方决定默认角色）。 */
export function secretRoles(on: string | string[] | undefined): string[] | undefined {
  if (on === undefined) return undefined;
  return Array.isArray(on) ? on : [on];
}

export const SecretDefSchema = z.discriminatedUnion('generate', [
  z.object({
    generate: z.literal('token'),
    length: z.number().int().min(4).max(128),
    on: onField,
  }),
  z.object({
    generate: z.literal('hex'),
    length: z.number().int().min(2).max(64),
    on: onField,
  }),
  z.object({ generate: z.literal('uuid'), on: onField }),
  z.object({
    generate: z.literal('port'),
    min: z.number().int().min(1024),
    max: z.number().int().max(65535),
    on: onField,
  }),
  z.object({ generate: z.literal('x25519'), pair: z.string(), on: onField }),
  /** 由本地动作写入密钥库（例如 CDN 的 Origin 证书）：有就加载，没有不生成 */
  z.object({ generate: z.literal('external'), on: onField }),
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
    title: z.string().min(1),
    script: z.string().optional(),
    local: z.string().optional(),
    risk: RiskSchema.default('normal'),
    timeoutSec: z.number().int().positive().default(300),
    estimateSec: z.number().int().positive().optional(),
    with: withSchema,
    when: z.string().optional(),
  })
  .refine((s) => Boolean(s.script) !== Boolean(s.local), {
    message: 'script 和 local 必须二选一',
  });

/** 复用另一个方案的步骤：use: "<方案id>/<步骤id>"。 */
const PipelineUseSchema = z
  .object({
    use: z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/, '应为 <方案id>/<步骤id>'),
    with: z.record(z.string(), z.string()).optional(),
    when: z.string().optional(),
  })
  .strict();

const StageSchema = z
  .object({
    stage: z.string().regex(kebab),
    on: z.union([z.string(), z.array(z.string()).min(1)]),
    /**
     * 阶段里的步骤对某个角色组里的每个角色各跑一次（多出口方案用）。
     * 步骤参数里的 ${exit.*} 取当前出口的属性。
     */
    forEach: z.string().optional(),
    when: z.string().optional(),
    modules: z.array(PipelineModuleSchema).optional(),
    steps: z.array(z.union([PipelineStepSchema, PipelineUseSchema])).optional(),
  })
  .refine((s) => (s.modules?.length ?? 0) + (s.steps?.length ?? 0) > 0, {
    message: 'stage 的 modules 和 steps 至少要有一个',
  });

export type PipelineModule = z.infer<typeof PipelineModuleSchema>;
export type PipelineStep = z.infer<typeof PipelineStepSchema>;
export type PipelineUse = z.infer<typeof PipelineUseSchema>;
export type Stage = z.infer<typeof StageSchema>;

/** 方案当前的剧本真正实现了哪些可选配置与协议（P3/P4 加剧本时再打开）。 */
export const CapabilitiesSchema = z
  .object({
    features: z.array(z.enum(['cdn', 'relayOwnNode', 'hy2PortHopping', 'ipv6'])).default([]),
    protocols: z.array(z.enum(['reality', 'hysteria2', 'cdn-xhttp'])).default([]),
  })
  .strict();
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

export const SchemeSchema = z.object({
  id: z.string().regex(kebab),
  version: z.string(),
  title: z.string(),
  description: z.string().optional(),
  hosts: z
    .array(z.string().regex(kebab, '角色名必须是 kebab-case'))
    .min(1)
    .refine((h) => !h.includes('local'), { message: 'local 是保留名，不能作为角色名' })
    .refine((h) => new Set(h).size === h.length, { message: '角色名不能重复' }),
  capabilities: CapabilitiesSchema.prefault({}),
  inputs: z.record(z.string(), InputDefSchema).default({}),
  secrets: z.record(z.string(), SecretDefSchema).default({}),
  pipeline: z
    .array(z.union([PipelineModuleSchema, PipelineStepSchema, StageSchema]))
    .min(1)
    .refine((p) => p.every((e) => 'stage' in e) || p.every((e) => !('stage' in e)), {
      message: 'pipeline 不能混用旧写法（module/step）和 stage 写法',
    }),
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
  /** 预计耗时（秒），用于进度显示 */
  estimateSec?: number;
  /** 所属模块（或方案）及其版本，写入错题本 */
  origin: { id: string; version: string };
  /**
   * 当前步骤对应的出口角色（forEach 阶段展开时写入）。
   * 参数模板里的 ${exit.*} 取这个出口的属性。
   */
  exitRole?: string;
}

/** 一个阶段：同一组主机上顺序执行的一批步骤。 */
export interface ResolvedStage {
  id: string;
  /** 角色列表；'local' = 本机。角色组名在展开时替换成具体角色。 */
  on: string[] | 'local';
  /** 阶段条件：与步骤自己的 when 都要满足 */
  whenRaw?: string;
  /** 对某个角色组里的每个角色各跑一次（多出口方案用） */
  forEach?: string;
  steps: ResolvedStep[];
}

export interface LoadedScheme {
  def: SchemeDef;
  dir: string;
  /** 所有阶段的步骤按顺序扁平拼接 */
  steps: ResolvedStep[];
  stages: ResolvedStage[];
  lock: VersionsLock;
  /** 给排错 agent 的指南文件（通用 + 方案） */
  agentGuides: string[];
}
