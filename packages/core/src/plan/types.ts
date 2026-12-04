import { z } from 'zod';
import { randomPort } from '../util/random.js';

export const SystemStateSchema = z.enum(['fresh', 'existing']);
export type SystemState = z.infer<typeof SystemStateSchema>;

const portSchema = z.number().int().min(1).max(65535);

export const SecuritySchema = z.object({
  sshKeyLogin: z.boolean().default(true),
  disablePassword: z.boolean().default(true),
  /**
   * schema 默认 22（手写 YAML 省略时不改端口）。
   * 所有“生成”计划的入口（向导、deploy 快捷方式）都要显式写入端口，默认是随机高位端口。
   */
  sshPort: portSchema.default(22),
  /**
   * 每台主机单独的 SSH 端口（主机 id → 端口）。某台主机的实际端口 = sshPorts[主机 id] ?? sshPort。
   * 多主机计划里每台机器各取各的，互不相同。
   */
  sshPorts: z.record(z.string(), portSchema).default({}),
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

/** 拓扑：single = 单机直连；relay = 中转 + 落地。 */
export const TopologySchema = z.enum(['single', 'relay']);
export type Topology = z.infer<typeof TopologySchema>;

/** 拓扑对应的方案 id（方案由拓扑决定）。 */
export const SCHEME_BY_TOPOLOGY: Record<Topology, string> = {
  single: 'single-3xui',
  relay: 'relay-landing',
};

export function schemeForTopology(topology: Topology): string {
  return SCHEME_BY_TOPOLOGY[topology];
}

/** 可选配置（入口按它自动添加，用户不直接选入口）。 */
export const FeaturesSchema = z
  .object({
    /** Cloudflare CDN 备用入口（single：主机；relay：落地机，不经中转） */
    cdn: z.boolean().default(false),
    /** relay：中转机自己也提供一个节点 */
    relayOwnNode: z.boolean().default(false),
    /** Hysteria2 端口跳跃（默认关闭，遵守 D52） */
    hy2PortHopping: z.boolean().optional(),
    /** IPv6 备用入口（默认关闭，D61） */
    ipv6: z.boolean().optional(),
  })
  .strict();
export type Features = z.infer<typeof FeaturesSchema>;

export const CdnSchema = z
  .object({
    /** 托管在 Cloudflare 的域名，例如 example.com */
    domain: z.string().regex(/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/),
    /** 节点用的子域名前缀（kebab-case）；不填由剧本决定 */
    subdomain: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .optional(),
    /** true = 允许工具把该域名的 Cloudflare SSL/TLS 模式改成 Full (strict)（整个域名的设置）；默认只检查并提示 */
    setSslStrict: z.boolean().optional(),
  })
  .strict();
export type CdnConfig = z.infer<typeof CdnSchema>;

/**
 * 一个出口（落地机）。中转 + 落地方案支持多个出口：每台落地机有自己的节点端口、
 * 在中转机上的转发端口，以及是否允许直连 / 是否开 CDN 备用入口。
 */
export const ExitSpecSchema = z
  .object({
    /** 出口 id（kebab-case），用于角色名、导出分组名 */
    id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    /** 落地机的主机 id */
    host: z.string().min(1),
    /** 中转机上对外的转发端口（TCP + UDP 同号），客户端连中转机的这个端口 */
    relayPort: z.string().regex(/^\d+$/),
    /** 落地机的节点端口是否允许直连（true = 直连 + 中转都允许；false = 只允许中转机连） */
    direct: z.enum(['true', 'false']).default('false'),
    /** 是否给这个出口开 Cloudflare CDN 备用入口（不经中转） */
    cdn: z.enum(['true', 'false']).default('false'),
    /** 可选：Hysteria2 端口跳跃区间（例如 "30000-30999"） */
    hy2HopRange: z.string().optional(),
  })
  .strict();
export type ExitSpec = z.infer<typeof ExitSpecSchema>;

export const PlanSchema = z
  .object({
    schemaVersion: z.literal(2),
    name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    topology: TopologySchema,
    /** 由拓扑决定（schemeForTopology）；保留字段便于直接读计划文件 */
    scheme: z.string(),
    /** 角色 → 主机 id */
    hosts: z.record(z.string(), z.string()),
    /**
     * 中转方案的出口列表（落地机）。有它时 hosts 里只写中转机（hosts.relay），
     * 每个出口的落地机由 exits[].host 指定。没写时按老格式：hosts.landing 是唯一的落地机。
     */
    exits: z.array(ExitSpecSchema).max(8).optional(),
    /** 主机 id → 系统状态 */
    systemState: z.record(z.string(), SystemStateSchema).default({}),
    // zod 4 的 default 不会再解析默认值，用 prefault 才能得到内层的全部默认值
    security: SecuritySchema.prefault({}),
    features: FeaturesSchema.prefault({}),
    cdn: CdnSchema.optional(),
    /** 可选：单机 / 兼容中转 / 中转自有节点的 Hysteria2 端口跳跃区间（例如 "30000-30999"） */
    hy2HopRange: z.string().optional(),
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
    sshPorts: {},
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
  sshPorts: {},
  fail2ban: true,
  firewall: false,
};

/**
 * 计划里用到的全部主机 id：hosts 的值 + 多出口方案里 exits[].host 指向的落地机。
 */
export function planHostIds(plan: Pick<Plan, 'hosts' | 'exits'>): string[] {
  return [...new Set([...Object.values(plan.hosts), ...(plan.exits ?? []).map((e) => e.host)])];
}

/** 某台主机的实际 SSH 端口（计划里的“目标端口”）。旧状态文件没有 sshPorts，按空处理。 */
export function sshPortFor(s: Pick<Security, 'sshPort' | 'sshPorts'>, hostId: string): number {
  return s.sshPorts?.[hostId] ?? s.sshPort;
}

/** 模板 ${security.*} 用的扁平字符串表；sshPort / sshPortChanged 是 hostId 这台主机的值。 */
export function securityTemplateValues(s: Security, hostId: string): Record<string, string> {
  const port = sshPortFor(s, hostId);
  return {
    sshKeyLogin: String(s.sshKeyLogin),
    disablePassword: String(s.disablePassword),
    sshPort: String(port),
    fail2ban: String(s.fail2ban),
    firewall: String(s.firewall),
    sshPortChanged: String(port !== 22),
  };
}

/** 模板 ${features.*} 用的扁平字符串表。 */
export function featuresTemplateValues(f: Features): Record<string, string> {
  return {
    cdn: String(f.cdn),
    relayOwnNode: String(f.relayOwnNode),
    hy2PortHopping: String(Boolean(f.hy2PortHopping)),
    ipv6: String(Boolean(f.ipv6)),
  };
}

/**
 * 计划 schemaVersion 1 → 2：topology 由 scheme 推出（没有已知方案时按角色数），features 全关。
 * 其他输入原样返回，交给 PlanSchema 校验。
 */
export function migratePlan(raw: unknown): unknown {
  if (
    typeof raw !== 'object' ||
    raw === null ||
    (raw as { schemaVersion?: unknown }).schemaVersion !== 1
  ) {
    return raw;
  }
  const v1 = raw as { scheme?: unknown; hosts?: unknown; inputs?: unknown };
  const roleCount =
    typeof v1.hosts === 'object' && v1.hosts !== null ? Object.keys(v1.hosts).length : 1;
  const topology: Topology =
    v1.scheme === SCHEME_BY_TOPOLOGY.relay || roleCount > 1 ? 'relay' : 'single';
  // v1 的 single-3xui 省略 inboundPort 时表示旧默认值 443：无损迁移，避免之后被随机分配换掉
  let inputs = v1.inputs;
  if (v1.scheme === SCHEME_BY_TOPOLOGY.single) {
    const given = typeof inputs === 'object' && inputs !== null ? (inputs as object) : {};
    if (!('inboundPort' in given)) inputs = { ...given, inboundPort: '443' };
  }
  return {
    ...(raw as object),
    ...(inputs === undefined ? {} : { inputs }),
    schemaVersion: 2,
    topology,
    features: {},
  };
}
