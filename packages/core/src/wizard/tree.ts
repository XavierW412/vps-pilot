import { randomInt } from 'node:crypto';
import { ROLE_GROUP_LANDING } from '../engine/roles.js';
import {
  allocatePorts,
  CLOUDFLARE_HTTPS_PORTS,
  nodePortUses,
  parseHopRange,
  portSlots,
} from '../plan/ports.js';
import { defaultSshPort, portInputValues } from '../plan/ssh-port.js';
import {
  type Features,
  type Plan,
  PlanSchema,
  RANDOM_SSH_PORT_MAX,
  RANDOM_SSH_PORT_MIN,
  randomSshPort,
  recommendedSecurity,
  SCHEME_BY_TOPOLOGY,
  type Security,
  schemeForTopology,
  sshPortFor,
  type Topology,
} from '../plan/types.js';
import { checkInputValue } from '../playbook/inputs.js';
import type { InputDef, LoadedScheme } from '../playbook/types.js';
import type { HostRecord } from '../store/hosts.js';

export interface WizardOption {
  value: string;
  label: string;
  hint?: string;
  recommended?: boolean;
  /** 禁用原因；有值表示这个选项暂时不能选 */
  disabled?: string;
}

/** 构造 Plan 用的可变草稿。 */
/** 向导里的一个出口（落地机）。 */
export interface DraftExit {
  /** 出口 id（kebab-case） */
  id: string;
  /** 落地机的主机 id */
  host: string;
  /** 是否允许直连（直连 + 中转都允许） */
  direct: boolean;
  /** 是否开 CDN 备用入口 */
  cdn: boolean;
}

export interface Draft {
  topology?: Topology;
  /** 由拓扑决定（schemeForTopology） */
  scheme?: string;
  name?: string;
  /** 角色 → 主机 id */
  hosts: Record<string, string>;
  /** 中转方案的出口（落地机）：向导里逐台选择 */
  exits?: DraftExit[];
  /** 主机 id → 系统状态 */
  systemState: Record<string, 'fresh' | 'existing'>;
  security: Security;
  /** 随机选好的 SSH 端口（创建草稿时生成一次；推荐配置和自定义的默认值都用它） */
  suggestedSshPort: number;
  /** 随机端口分配的种子（创建草稿时生成一次，返回上一步不会变） */
  portSeed: number;
  /** 可选配置 */
  features: Features;
  /** 开启 CDN 时的域名 */
  cdnDomain?: string;
  /** 可选：Hysteria2 端口跳跃区间 */
  hy2HopRange?: string;
  /** “自定义”安全模式下用户选择逐个修改端口 */
  customPorts?: boolean;
  inputs: Record<string, string>;
  options: { agent: boolean; agentConfirm: boolean };
  securityMode?: 'recommended' | 'custom';
  /** 内部：用户在“带建议值的输入”里选了“自己填写…”，等待接下来的文本节点 */
  customInput?: string;
}

export interface WizardContext {
  schemes: LoadedScheme[];
  hosts: HostRecord[];
  /** 是否配置了排错用的模型供应商 */
  hasProvider: boolean;
  existingPlanNames: string[];
  /** 该主机同方案上次部署状态里的 SSH 端口（没有则 undefined） */
  previousSshPort?(hostId: string, schemeId: string): number | undefined;
  /** 该主机同方案上次部署状态里的输入（端口沿用它，不重新随机）；没有则 undefined */
  previousInputs?(hostId: string, schemeId: string): Record<string, string> | undefined;
  /**
   * 多主机方案（relay-landing）：方案 + 角色→主机组合完全一致的上次部署状态里的输入。
   * 这类状态按计划名存放，按“主机 + 方案”查不到。
   */
  previousPlanInputs?(
    schemeId: string,
    hosts: Record<string, string>,
  ): Record<string, string> | undefined;
  /** 多出口方案上次部署的各出口中转端口（出口 id → 端口）；没有则 undefined */
  previousExitPorts?(
    schemeId: string,
    hosts: Record<string, string>,
  ): Record<string, string> | undefined;
}

interface NodeBase {
  id: string;
  question: string;
  /** 返回 false 时跳过本节点 */
  when?(draft: Draft, ctx: WizardContext): boolean;
  /** 本节点因 when 为假被跳过时，若返回值则按它写入草稿（例如只有一个可选方案时自动选中） */
  skipValue?(draft: Draft, ctx: WizardContext): string | boolean | undefined;
}

export type WizardNode =
  | (NodeBase & {
      kind: 'select';
      options(draft: Draft, ctx: WizardContext): WizardOption[];
      apply(draft: Draft, value: string, ctx: WizardContext): void;
    })
  | (NodeBase & {
      kind: 'text';
      initial?(draft: Draft, ctx: WizardContext): string;
      validate?(value: string, draft: Draft, ctx: WizardContext): string | undefined;
      apply(draft: Draft, value: string): void;
    })
  | (NodeBase & {
      kind: 'confirm';
      initial?(draft: Draft, ctx: WizardContext): boolean;
      apply(draft: Draft, value: boolean): void;
    })
  | (NodeBase & {
      kind: 'hostPick';
      role: string;
      /** 界面负责列出主机并支持“现场添加” */
      apply(draft: Draft, hostId: string): void;
    });

/** 草稿里每台主机的 SSH 端口默认值（主机 id → 端口）。 */
export function suggestSshPorts(
  draft: Draft,
  ctx: WizardContext,
): Record<string, { port: number; random: boolean }> {
  const scheme = ctx.schemes.find((s) => s.def.id === draft.scheme);
  const taken = scheme ? portInputValues(scheme, draft.inputs) : [];
  const span = RANDOM_SSH_PORT_MAX - RANDOM_SSH_PORT_MIN + 1;
  const out: Record<string, { port: number; random: boolean }> = {};
  for (const [i, id] of Object.values(draft.hosts).entries()) {
    const hostPort = ctx.hosts.find((h) => h.id === id)?.sshPort ?? 22;
    const previous = draft.scheme ? ctx.previousSshPort?.(id, draft.scheme) : undefined;
    // 每台主机从种子错开一段距离，并避开前面主机已选的端口，保证互不相同
    const random =
      RANDOM_SSH_PORT_MIN + ((draft.suggestedSshPort - RANDOM_SSH_PORT_MIN + i * 997) % span);
    const port = defaultSshPort({
      hostPorts: [hostPort],
      previousPort: previous,
      taken: [...taken, ...Object.values(out).map((o) => o.port)],
      random,
    });
    out[id] = { port, random: hostPort === 22 && previous === undefined };
  }
  return out;
}

/**
 * 第一台主机的 SSH 端口默认值：已改过端口的主机沿用现有端口，其次上次部署的端口，
 * 否则取创建草稿时随机好的端口（撞上节点端口输入时顺延）。纯函数，返回上一步结果不变。
 */
export function suggestSshPort(
  draft: Draft,
  ctx: WizardContext,
): { port: number; random: boolean } {
  const first = Object.values(draft.hosts)[0];
  const all = suggestSshPorts(draft, ctx);
  const own = first ? all[first] : undefined;
  if (own) return own;
  const scheme = ctx.schemes.find((s) => s.def.id === draft.scheme);
  return {
    port: defaultSshPort({
      hostPorts: [22],
      taken: scheme ? portInputValues(scheme, draft.inputs) : [],
      random: draft.suggestedSshPort,
    }),
    random: true,
  };
}

export const CUSTOM_VALUE = '__custom__';

export function newDraft(): Draft {
  const port = randomSshPort();
  return {
    hosts: {},
    systemState: {},
    // 创建草稿时随机一次并保存，返回上一步不会重新随机
    security: { ...recommendedSecurity(), sshPort: port },
    suggestedSshPort: port,
    portSeed: randomInt(1, 2 ** 31),
    features: { cdn: false, relayOwnNode: false },
    inputs: {},
    options: { agent: true, agentConfirm: true },
  };
}

/** 确定性伪随机（mulberry32）：同一个种子总是给出同一串端口。 */
function seededRandom(seed: number): (min: number, max: number) => number {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (min, max) => min + Math.floor(next() * (max - min + 1));
}

/** 草稿对应的（未经校验的）计划，用于端口分配与冲突检查。 */
function planOfDraft(draft: Draft): Plan {
  const draftExits = (draft.exits ?? []).filter((e) => e.host);
  const isMultiRelay = draft.topology === 'relay' && draftExits.length > 0;
  const cdnOn = isMultiRelay ? draftExits.some((e) => e.cdn) : draft.features.cdn;
  return {
    schemaVersion: 2,
    name: draft.name ?? 'draft',
    topology: draft.topology ?? 'single',
    scheme: draft.scheme ?? '',
    hosts: isMultiRelay
      ? draft.hosts.relay
        ? { relay: draft.hosts.relay }
        : {}
      : { ...draft.hosts },
    ...(isMultiRelay
      ? {
          exits: draftExits.map((e) => ({
            id: e.id,
            host: e.host,
            relayPort: '0',
            direct: e.direct ? ('true' as const) : ('false' as const),
            cdn: e.cdn ? ('true' as const) : ('false' as const),
          })),
        }
      : {}),
    systemState: { ...draft.systemState },
    security: { ...draft.security, sshPorts: { ...draft.security.sshPorts } },
    features: {
      ...draft.features,
      // 多出口：CDN 由各个出口的开关决定
      ...(isMultiRelay ? { cdn: cdnOn } : {}),
    },
    cdn: cdnOn && draft.cdnDomain ? { domain: draft.cdnDomain } : undefined,
    inputs: { ...draft.inputs },
    options: { ...draft.options },
  };
}

/** 多出口草稿对应的角色 → 主机映射（角色还没选全时返回 undefined）。 */
function multiRelayHostMap(draft: Draft): Record<string, string> | undefined {
  const exits = (draft.exits ?? []).filter((e) => e.host);
  if (!exits.length || draft.topology !== 'relay') return undefined;
  if (!draft.hosts.relay || exits.length < (draft.exits?.length ?? 0)) return undefined;
  return {
    relay: draft.hosts.relay,
    ...Object.fromEntries(exits.map((e) => [`landing:${e.id}`, e.host])),
  };
}

/** 草稿里主机上次部署的输入（任意一台主机有就用）。 */
function previousInputsOf(
  draft: Draft,
  ctx: Pick<WizardContext, 'schemes' | 'previousInputs' | 'previousPlanInputs'>,
) {
  if (!draft.scheme) return undefined;
  const scheme = ctx.schemes.find((s) => s.def.id === draft.scheme);
  if (scheme && scheme.def.hosts.length > 1) {
    // 多主机方案：按“方案 + 全部角色的主机组合”匹配已有计划的状态；角色还没选全就不沿用
    // 多出口方案：落地机在 exits 里，主机组合 = 中转机 + 每台落地机
    if (draft.topology === 'relay' && (draft.exits?.length ?? 0) > 0) {
      const hostMap = multiRelayHostMap(draft);
      return hostMap ? ctx.previousPlanInputs?.(draft.scheme, hostMap) : undefined;
    }
    if (!scheme.def.hosts.every((role) => draft.hosts[role])) return undefined;
    return ctx.previousPlanInputs?.(draft.scheme, { ...draft.hosts });
  }
  for (const id of Object.values(draft.hosts)) {
    const prev = ctx.previousInputs?.(id, draft.scheme);
    if (prev) return prev;
  }
  return undefined;
}

/** 多出口草稿对应的上次各出口中转端口映射（出口 id → 端口）。 */
function previousExitPortsOf(
  draft: Draft,
  ctx: Pick<WizardContext, 'previousExitPorts'>,
): Record<string, string> | undefined {
  if (!draft.scheme || !ctx.previousExitPorts) return undefined;
  const hostMap = multiRelayHostMap(draft);
  return hostMap ? ctx.previousExitPorts(draft.scheme, hostMap) : undefined;
}

/** 草稿里还没填的随机端口，按当前草稿分配的结果（名称 → 端口）。纯函数：同一草稿总是同一结果。 */
export function suggestedPorts(draft: Draft, ctx: WizardContext): Record<string, string> {
  const scheme = ctx.schemes.find((s) => s.def.id === draft.scheme);
  if (!scheme) return {};
  return allocatePorts(planOfDraft(draft), scheme, {
    random: seededRandom(draft.portSeed),
    previous: previousInputsOf(draft, ctx),
  }).allocated;
}

/** 可选方案：排除 reset（它不是用户部署的方案）。 */
export function selectableSchemes(ctx: WizardContext): LoadedScheme[] {
  return ctx.schemes.filter((s) => s.def.id !== 'reset');
}

export function kebab(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** 默认计划名：<主机id>-<方案id>，已存在时追加 -2、-3 … */
export function defaultPlanName(draft: Draft, existing: string[]): string {
  const firstRole = Object.keys(draft.hosts)[0];
  const host = firstRole ? (draft.hosts[firstRole] as string) : '';
  const base = kebab(`${host}-${draft.scheme ?? 'plan'}`) || 'plan';
  const taken = new Set(existing);
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DOMAIN_RE = /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const onlyScheme = (id: string) => (draft: Draft) => draft.scheme === id;
const isCustom = (draft: Draft) => draft.securityMode === 'custom';

function inputNodes(scheme: LoadedScheme): WizardNode[] {
  const sid = scheme.def.id;
  const out: WizardNode[] = [];
  for (const [name, def] of Object.entries(scheme.def.inputs)) {
    out.push(...nodesForInput(sid, name, def));
  }
  return out;
}

function nodesForInput(sid: string, name: string, def: InputDef): WizardNode[] {
  // 随机 / 候选端口不逐个询问：生成计划时自动分配（“自定义”安全模式可另外修改）
  if (def.type === 'port' && (def.random || def.choices)) return [];
  const question = def.description ? `${def.title}\n${def.description}` : def.title;
  const id = `input:${sid}:${name}`;
  const when = onlyScheme(sid);
  const apply = (draft: Draft, value: string) => {
    draft.inputs[name] = value;
  };
  const validate = (v: string) =>
    v.trim() ? checkInputValue(def, v.trim()) : `${def.title} 不能为空`;
  switch (def.type) {
    case 'boolean':
      return [
        {
          kind: 'confirm',
          id,
          question,
          when,
          initial: () => def.default === 'true',
          apply: (draft, v) => apply(draft, String(v)),
        },
      ];
    case 'enum':
      return [
        {
          kind: 'select',
          id,
          question,
          when,
          options: () =>
            (def.options ?? []).map((o) => ({
              value: o,
              label: o,
              recommended: o === def.default,
            })),
          apply,
        },
      ];
    case 'port':
      return [
        { kind: 'text', id, question, when, initial: () => def.default ?? '', validate, apply },
      ];
    default: {
      if (def.suggestions?.length) {
        const suggestions = def.suggestions;
        return [
          {
            kind: 'select',
            id,
            question,
            when,
            options: () => [
              ...suggestions.map((s) => ({ value: s, label: s, recommended: s === def.default })),
              { value: CUSTOM_VALUE, label: '自己填写…' },
            ],
            apply: (draft, v) => {
              if (v === CUSTOM_VALUE) draft.customInput = name;
              else {
                delete draft.customInput;
                apply(draft, v);
              }
            },
          },
          {
            kind: 'text',
            id: `${id}:custom`,
            question: def.title,
            when: (draft) => draft.scheme === sid && draft.customInput === name,
            initial: () => def.default ?? '',
            validate,
            apply: (draft, v) => {
              delete draft.customInput;
              apply(draft, v);
            },
          },
        ];
      }
      return [
        { kind: 'text', id, question, when, initial: () => def.default ?? '', validate, apply },
      ];
    }
  }
}

/** 当前草稿下会监听的、可以自定义的随机端口输入名。 */
function customizablePorts(ctx: WizardContext, draft: Draft): string[] {
  const scheme = ctx.schemes.find((s) => s.def.id === draft.scheme);
  if (!scheme) return [];
  const slots = portSlots(planOfDraft(draft), scheme);
  return Object.entries(scheme.def.inputs)
    .filter(([, def]) => def.type === 'port' && (def.random || def.choices))
    .map(([name]) => name)
    .filter((name) => slots.find((s) => s.input === name)?.applicable);
}

/** 自定义端口的校验：格式、同机冲突、与 SSH 端口冲突、CDN 回源端口范围。 */
function checkPortInput(
  name: string,
  def: InputDef,
  value: string,
  draft: Draft,
  ctx: WizardContext,
): string | undefined {
  if (!value) return `${def.title} 不能为空`;
  const bad = checkInputValue(def, value);
  if (bad) return bad;
  const n = Number(value);
  if (name === 'cdnPort' && !CLOUDFLARE_HTTPS_PORTS.includes(n)) {
    return `Cloudflare 只能回源到这些端口：${CLOUDFLARE_HTTPS_PORTS.join(' / ')}`;
  }
  const scheme = ctx.schemes.find((s) => s.def.id === draft.scheme);
  if (!scheme) return undefined;
  const plan = planOfDraft(draft);
  const inputs = { ...draft.inputs, [name]: value };
  // 只和已确定的值（草稿里已填的端口、SSH 端口）比较；后面端口的建议值会在这个值确定后重新计算
  const uses = nodePortUses(plan, scheme, inputs);
  const mines = uses.filter((u) => u.input === name);
  if (!mines.length) return undefined;
  for (const mine of mines) {
    if (sshPortFor(plan.security, mine.hostId) === n) return '不能与这台机器的 SSH 端口相同';
    const clash = uses.find((u) => u.hostId === mine.hostId && u.input !== name && u.port === n);
    if (clash) return '同一台机器上的端口不能重复';
  }
  return undefined;
}

/**
 * 决策树：按顺序的节点表。“下一步问什么”由各节点的 when 决定。
 * 与界面无关（CLI 与以后的 Web 共用）；方案相关的节点（角色、输入）由 ctx.schemes 展开。
 */
export function buildTree(ctx: WizardContext): WizardNode[] {
  const tree: WizardNode[] = [];

  const hasRelay = ctx.schemes.some((s) => s.def.id === SCHEME_BY_TOPOLOGY.relay);
  tree.push({
    kind: 'select',
    id: 'topology',
    question: '几台机器？',
    options: () => [
      { value: 'single', label: '一台（单机直连）', recommended: true },
      {
        value: 'relay',
        label: '两台（中转 + 落地）',
        hint: '客户端连中转机，出口 IP 是落地机',
        disabled: hasRelay ? undefined : '下一版提供',
      },
    ],
    apply: (draft, v) => {
      draft.topology = v as Topology;
      draft.scheme = schemeForTopology(v as Topology);
    },
  });

  const schemes = selectableSchemes(ctx);

  // 每个方案的每个角色：选主机
  const ROLE_QUESTIONS: Record<string, string> = {
    relay: '选择“中转机”（你能直连、客户端连接的那台机器）',
    landing: '选择“落地机”（出口：网站看到的 IP 是它）',
  };
  for (const s of schemes) {
    for (const role of s.def.hosts) {
      // 中转方案：落地机可以有多台，先问几台，再逐台选主机
      if (role === ROLE_GROUP_LANDING && s.def.id === SCHEME_BY_TOPOLOGY.relay) {
        tree.push({
          kind: 'select',
          id: `relay:exitCount:${s.def.id}`,
          question: '几台落地机？（每台一个出口 IP）',
          when: onlyScheme(s.def.id),
          options: () => [
            { value: '1', label: '1 台', recommended: true },
            { value: '2', label: '2 台' },
            { value: '3', label: '3 台' },
          ],
          apply: (draft, v) => {
            const n = Number(v);
            const old = draft.exits ?? [];
            draft.exits = Array.from({ length: n }, (_, i) => ({
              id: `landing${i + 1}`,
              host: old[i]?.host ?? '',
              direct: old[i]?.direct ?? false,
              cdn: old[i]?.cdn ?? false,
            }));
            // 主机列表同步（SSH 端口等按 draft.hosts 分配）：去掉多余的落地机
            for (let i = n + 1; i <= 3; i++) delete draft.hosts[`landing${i}`];
          },
        });
        for (let i = 1; i <= 3; i++) {
          tree.push({
            kind: 'hostPick',
            id: `host:${s.def.id}:landing${i}`,
            role: `landing${i}`,
            question: `选择第 ${i} 台落地机（出口：网站看到的 IP 是它）`,
            when: (draft) => draft.scheme === s.def.id && (draft.exits?.length ?? 0) >= i,
            apply: (draft, hostId) => {
              const ex = draft.exits?.[i - 1];
              if (ex) ex.host = hostId;
              draft.hosts[`landing${i}`] = hostId;
            },
          });
        }
        continue;
      }
      tree.push({
        kind: 'hostPick',
        id: `host:${s.def.id}:${role}`,
        role,
        question:
          s.def.hosts.length > 1
            ? (ROLE_QUESTIONS[role] ?? `选择“${role}”角色的主机`)
            : '部署到哪台主机？',
        when: onlyScheme(s.def.id),
        apply: (draft, hostId) => {
          draft.hosts[role] = hostId;
        },
      });
    }
  }

  // 每台主机的系统状态
  for (const s of schemes) {
    for (const role of s.def.hosts) {
      if (role === ROLE_GROUP_LANDING && s.def.id === SCHEME_BY_TOPOLOGY.relay) {
        // 多出口：逐台落地机问
        for (let i = 1; i <= 3; i++) {
          tree.push({
            kind: 'select',
            id: `systemState:${s.def.id}:landing${i}`,
            question: `第 ${i} 台落地机的系统状态`,
            when: (draft) => {
              const ex = draft.exits?.[i - 1];
              return draft.scheme === s.def.id && Boolean(ex?.host);
            },
            options: () => [
              { value: 'fresh', label: '刚重装系统', recommended: true },
              {
                value: 'existing',
                label: '不重装（先做加强备份）',
                hint: '部署前先备份 SSH / 防火墙等配置；reset 只撤销本工具的改动',
              },
            ],
            apply: (draft, v) => {
              const ex = draft.exits?.[i - 1];
              if (ex?.host) draft.systemState[ex.host] = v as 'fresh' | 'existing';
            },
          });
        }
        continue;
      }
      tree.push({
        kind: 'select',
        id: `systemState:${s.def.id}:${role}`,
        question: s.def.hosts.length > 1 ? `“${role}”这台机器的系统状态` : '这台机器的系统状态',
        when: (draft) => draft.scheme === s.def.id && role in draft.hosts,
        options: () => [
          { value: 'fresh', label: '刚重装系统', recommended: true },
          {
            value: 'existing',
            label: '不重装（先做加强备份）',
            hint: '部署前先备份 SSH / 防火墙等配置；reset 只撤销本工具的改动',
          },
        ],
        apply: (draft, v) => {
          draft.systemState[draft.hosts[role] as string] = v as 'fresh' | 'existing';
        },
      });
    }
  }

  // 可选配置：入口按配置自动添加，用户不直接选入口
  // 方案的剧本还没实现的可选配置：选项禁用并提示“下一版提供”
  const featureNode = (
    id: string,
    question: string,
    feature: keyof Features,
    topology: Topology,
  ): WizardNode => ({
    kind: 'select',
    id,
    question,
    when: (draft) => draft.topology === topology,
    options: (draft, c) => {
      const scheme = c.schemes.find((x) => x.def.id === draft.scheme);
      const supported = scheme?.def.capabilities.features.includes(feature) ?? false;
      return [
        { value: 'false', label: '否', recommended: true },
        { value: 'true', label: '是', disabled: supported ? undefined : '下一版提供' },
      ];
    },
    apply: (draft, v) => {
      draft.features[feature] = v === 'true';
    },
  });
  tree.push(
    featureNode(
      'features:cdn:single',
      '加 Cloudflare CDN 备用入口？（IP 被墙时用，需要托管在 Cloudflare 的域名）',
      'cdn',
      'single',
    ),
    featureNode(
      'features:relayOwnNode',
      '中转机也提供自己的节点？（出口 IP 是中转机本身）',
      'relayOwnNode',
      'relay',
    ),
  );
  // 多出口方案：CDN 由每个出口的问题决定（features:cdn:relay 这个总开关不再问）
  // 每个出口的开关：允许直连 / CDN 备用入口
  for (let i = 1; i <= 3; i++) {
    tree.push({
      kind: 'confirm',
      id: `relay:direct:landing${i}`,
      question: `第 ${i} 台落地机允许客户端直连？（直连 = 出口 IP 就是它；否 = 只允许通过中转机连）`,
      when: (draft) => Boolean(draft.exits?.[i - 1]?.host),
      initial: () => false,
      apply: (draft, v) => {
        const ex = draft.exits?.[i - 1];
        if (ex) ex.direct = v;
      },
    });
    tree.push({
      kind: 'confirm',
      id: `relay:cdn:landing${i}`,
      question: `第 ${i} 台落地机加 Cloudflare CDN 备用入口？（IP 被墙时用；需要托管在 Cloudflare 的域名）`,
      when: (draft, c) =>
        draft.topology === 'relay' &&
        Boolean(draft.exits?.[i - 1]?.host) &&
        Boolean(
          c.schemes
            .find((x) => x.def.id === draft.scheme)
            ?.def.capabilities.features.includes('cdn'),
        ),
      initial: () => false,
      apply: (draft, v) => {
        const ex = draft.exits?.[i - 1];
        if (ex) ex.cdn = v;
        // 总开关由各出口开关同步派生
        draft.features.cdn = (draft.exits ?? []).some((e) => e.cdn);
      },
    });
  }
  tree.push({
    kind: 'text',
    id: 'cdn:domain',
    question: '托管在 Cloudflare 的域名（例如 example.com）',
    when: (draft) =>
      draft.topology === 'relay' && (draft.exits ?? []).length > 0
        ? (draft.exits ?? []).some((e) => e.cdn)
        : draft.features.cdn,
    initial: (draft) => draft.cdnDomain ?? '',
    validate: (v) => (DOMAIN_RE.test(v.trim().toLowerCase()) ? undefined : '域名格式不正确'),
    apply: (draft, v) => {
      draft.cdnDomain = v.trim().toLowerCase();
    },
  });

  // 方案输入
  for (const s of schemes) tree.push(...inputNodes(s));

  // 安全
  tree.push({
    kind: 'select',
    id: 'securityMode',
    question: '安全配置',
    options: (draft, ctx) => {
      const s = suggestSshPort(draft, ctx);
      const multi = Object.keys(draft.hosts).length > 1;
      const portText = s.random
        ? `SSH 端口随机（例如 ${s.port}${multi ? '，每台机器不同' : ''}）`
        : `沿用 SSH 端口 ${s.port}`;
      return [
        {
          value: 'recommended',
          label: '推荐配置',
          hint: `密钥登录、关闭密码、${portText}、fail2ban；防火墙暂时关闭`,
          recommended: true,
        },
        { value: 'custom', label: '自定义' },
      ];
    },
    apply: (draft, v, ctx) => {
      draft.securityMode = v as 'recommended' | 'custom';
      if (v === 'recommended') {
        // 端口沿用草稿里已随机好的那个，保证返回上一步后不变；多台主机各取各的
        const ids = Object.values(draft.hosts);
        const ports = suggestSshPorts(draft, ctx);
        draft.security = {
          ...recommendedSecurity(),
          sshPort: suggestSshPort(draft, ctx).port,
          sshPorts:
            ids.length > 1
              ? Object.fromEntries(ids.map((id) => [id, (ports[id] as { port: number }).port]))
              : {},
        };
      }
    },
  });
  tree.push({
    kind: 'confirm',
    id: 'features:hy2PortHopping',
    question: '开启 Hysteria2 端口跳跃？（应对运营商对单端口 UDP 限速/阻断，默认关闭）',
    when: (draft, c) =>
      isCustom(draft) &&
      Boolean(
        c.schemes
          .find((x) => x.def.id === draft.scheme)
          ?.def.capabilities.features.includes('hy2PortHopping'),
      ),
    initial: () => false,
    apply: (draft, v) => {
      draft.features.hy2PortHopping = v;
      if (!v) draft.hy2HopRange = undefined;
    },
  });
  tree.push({
    kind: 'text',
    id: 'features:hy2HopRange',
    question: 'Hysteria2 端口跳跃区间（留空自动在 30000–39999 分配 1000 个端口，如 30000-30999）',
    when: (draft) => isCustom(draft) && Boolean(draft.features.hy2PortHopping),
    initial: (draft) => draft.hy2HopRange ?? '',
    validate: (v) =>
      v.trim() === '' || parseHopRange(v)
        ? undefined
        : '格式须为 start-end，范围 20000–59999，宽度 10–10000（如 30000-30999）',
    apply: (draft, v) => {
      draft.hy2HopRange = v.trim() || undefined;
    },
  });
  tree.push({
    kind: 'confirm',
    id: 'features:ipv6',
    question: '开启 IPv6 备用入口？（仅当 VPS 具备公网 IPv6 时生成，出口仍保持仅 IPv4，默认关闭）',
    when: (draft, c) =>
      isCustom(draft) &&
      Boolean(
        c.schemes
          .find((x) => x.def.id === draft.scheme)
          ?.def.capabilities.features.includes('ipv6'),
      ),
    initial: () => false,
    apply: (draft, v) => {
      draft.features.ipv6 = v;
    },
  });
  tree.push({
    kind: 'confirm',
    id: 'security:sshKeyLogin',
    question: '改用 SSH 密钥登录？（本工具生成并保管密钥）',
    when: isCustom,
    initial: () => true,
    apply: (draft, v) => {
      draft.security.sshKeyLogin = v;
      if (!v) {
        draft.security.disablePassword = false;
        draft.security.sshPort = 22;
        draft.security.sshPorts = {};
      }
    },
  });
  tree.push({
    kind: 'confirm',
    id: 'security:disablePassword',
    question: '关闭密码登录？（之后只能用密钥登录）',
    when: (draft) => isCustom(draft) && draft.security.sshKeyLogin,
    initial: () => true,
    apply: (draft, v) => {
      draft.security.disablePassword = v;
    },
  });
  const checkSshPort = (v: string, draft: Draft, ctx: WizardContext): string | undefined => {
    const n = Number(v.trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) return '请输入 1-65535 之间的端口';
    const scheme = ctx.schemes.find((s) => s.def.id === draft.scheme);
    if (n !== 22 && scheme && portInputValues(scheme, draft.inputs).includes(n)) {
      return 'SSH 端口不能与节点端口相同';
    }
    return undefined;
  };
  const SSH_PORT_QUESTION =
    'SSH 端口（默认随机高位端口；填 22 表示不改；不是 22 时需要在云厂商安全组放行新端口）';
  tree.push({
    kind: 'text',
    id: 'security:sshPort',
    question: SSH_PORT_QUESTION,
    when: (draft) =>
      isCustom(draft) && draft.security.sshKeyLogin && Object.keys(draft.hosts).length <= 1,
    initial: (draft, ctx) => String(suggestSshPort(draft, ctx).port),
    validate: checkSshPort,
    apply: (draft, v) => {
      draft.security.sshPort = Number(v.trim());
    },
  });
  // 多台主机：每台单独问（多出口方案的落地机角色是 landing1 / landing2 / landing3）
  const multiHostRoles = new Set(
    schemes.flatMap((s) =>
      s.def.hosts.length > 1
        ? s.def.hosts.flatMap((r) =>
            r === ROLE_GROUP_LANDING && s.def.id === SCHEME_BY_TOPOLOGY.relay
              ? ['landing1', 'landing2', 'landing3']
              : [r],
          )
        : [],
    ),
  );
  for (const role of multiHostRoles) {
    tree.push({
      kind: 'text',
      id: `security:sshPort:${role}`,
      question: `“${role}”这台机器的${SSH_PORT_QUESTION}`,
      when: (draft) =>
        isCustom(draft) &&
        draft.security.sshKeyLogin &&
        Object.keys(draft.hosts).length > 1 &&
        role in draft.hosts,
      initial: (draft, ctx) =>
        String(suggestSshPorts(draft, ctx)[draft.hosts[role] as string]?.port ?? 22),
      validate: checkSshPort,
      apply: (draft, v) => {
        const n = Number(v.trim());
        const id = draft.hosts[role] as string;
        draft.security.sshPorts[id] = n;
        // 第一个角色的端口同时作为默认值（sshPort）
        if (role === Object.keys(draft.hosts)[0]) draft.security.sshPort = n;
      },
    });
  }
  tree.push({
    kind: 'confirm',
    id: 'security:fail2ban',
    question: '安装 fail2ban（防 SSH 暴力破解）？',
    when: isCustom,
    initial: () => true,
    apply: (draft, v) => {
      draft.security.fail2ban = v;
    },
  });
  tree.push({
    kind: 'confirm',
    id: 'security:firewall',
    question: '启用防火墙？（测试记录问题 3：根因查明前默认关闭）',
    // 方案没有防火墙模块（relay-landing）时不问：问了也不会生效
    when: (draft, c) =>
      isCustom(draft) &&
      (c.schemes
        .find((x) => x.def.id === draft.scheme)
        ?.steps.some((st) => st.origin.id === 'common/firewall') ??
        true),
    initial: () => false,
    apply: (draft, v) => {
      draft.security.firewall = v;
    },
  });

  // 端口默认全部随机分配（生成计划时）；“自定义”安全模式下可以逐个修改
  tree.push({
    kind: 'confirm',
    id: 'ports:custom',
    question: '自定义端口？（默认全部随机分配高位端口，一般不用改）',
    when: (draft, c) => isCustom(draft) && customizablePorts(c, draft).length > 0,
    initial: () => false,
    apply: (draft, v) => {
      draft.customPorts = v;
    },
  });
  for (const s of schemes) {
    for (const [name, def] of Object.entries(s.def.inputs)) {
      if (def.type !== 'port' || !(def.random || def.choices)) continue;
      tree.push({
        kind: 'text',
        id: `ports:input:${s.def.id}:${name}`,
        question: def.description ? `${def.title}\n${def.description}` : def.title,
        when: (draft, c) =>
          isCustom(draft) &&
          draft.customPorts === true &&
          customizablePorts(c, draft).includes(name),
        initial: (draft, c) => draft.inputs[name] ?? suggestedPorts(draft, c)[name] ?? '',
        validate: (v, draft, c) => checkPortInput(name, def, v.trim(), draft, c),
        apply: (draft, v) => {
          draft.inputs[name] = v.trim();
        },
      });
    }
  }

  tree.push({
    kind: 'select',
    id: 'agent',
    question: '失败时用 agent 自动排错？',
    options: (_draft, c) => [
      {
        value: 'true',
        label: '是',
        recommended: c.hasProvider,
        disabled: c.hasProvider ? undefined : '没有配置模型供应商（先运行 provider add）',
      },
      { value: 'false', label: '否', recommended: !c.hasProvider },
    ],
    apply: (draft, v) => {
      draft.options.agent = v === 'true';
    },
  });

  tree.push({
    kind: 'text',
    id: 'name',
    question: '计划名称（小写字母、数字和 -）',
    initial: (draft, c) => defaultPlanName(draft, c.existingPlanNames),
    validate: (v, _draft, c) => {
      const name = v.trim();
      if (!NAME_RE.test(name)) return '只能用小写字母、数字和 -';
      return c.existingPlanNames.includes(name) ? '已存在同名计划' : undefined;
    },
    apply: (draft, v) => {
      draft.name = v.trim();
    },
  });

  return tree;
}

/**
 * 草稿 → 部署计划（经 PlanSchema 校验）。
 * 没有填写的随机端口在这里分配（allocatePorts，用草稿的种子，结果与向导里显示的默认值一致）。
 */
export function draftToPlan(
  draft: Draft,
  ctx: Pick<
    WizardContext,
    'schemes' | 'previousInputs' | 'previousPlanInputs' | 'previousExitPorts'
  >,
): Plan {
  if (!draft.scheme) throw new Error('向导没有选择方案');
  if (!draft.name) throw new Error('向导没有填写计划名称');
  if (!draft.topology) throw new Error('向导没有选择拓扑');
  const scheme = ctx.schemes.find((s) => s.def.id === draft.scheme);
  // 中转方案 + 选了出口：计划用 exits 列表（hosts 里只有中转机）；CDN 开关与 planOfDraft 一致由各出口派生
  const exits = (draft.exits ?? []).filter((e) => e.host);
  const isMultiRelay = draft.topology === 'relay' && exits.length > 0;
  const cdnOn = isMultiRelay ? exits.some((e) => e.cdn) : draft.features.cdn;
  const plan = PlanSchema.parse({
    schemaVersion: 2,
    name: draft.name,
    topology: draft.topology,
    scheme: draft.scheme,
    hosts: isMultiRelay ? { relay: draft.hosts.relay as string } : { ...draft.hosts },
    systemState: { ...draft.systemState },
    security: { ...draft.security },
    features: { ...draft.features, ...(isMultiRelay ? { cdn: cdnOn } : {}) },
    cdn: cdnOn && draft.cdnDomain ? { domain: draft.cdnDomain } : undefined,
    ...(draft.features.hy2PortHopping && draft.hy2HopRange?.trim()
      ? { hy2HopRange: draft.hy2HopRange.trim() }
      : {}),
    inputs: { ...draft.inputs },
    options: { ...draft.options },
    ...(isMultiRelay
      ? {
          exits: exits.map((e) => ({
            id: e.id,
            host: e.host,
            relayPort: '0',
            direct: e.direct ? ('true' as const) : ('false' as const),
            cdn: e.cdn ? ('true' as const) : ('false' as const),
          })),
        }
      : {}),
  });
  if (!scheme) return plan;
  const prevInputs = previousInputsOf(draft, ctx);
  const allocated = allocatePorts(plan, scheme, {
    random: seededRandom(draft.portSeed),
    previous: prevInputs,
  }).plan;
  // 各出口在中转机上的转发端口：优先沿用上次部署的旧端口，否则随机高位，避开中转机已用端口
  if (allocated.exits?.length) {
    const prevExitPorts = previousExitPortsOf(draft, ctx);
    const rng = seededRandom(draft.portSeed + 7919);
    const relayHost = allocated.hosts.relay;
    const used = new Set<number>();
    if (relayHost) used.add(sshPortFor(allocated.security, relayHost));
    for (const u of nodePortUses(allocated, scheme, allocated.inputs)) {
      if (u.hostId === relayHost) used.add(u.port);
    }
    const singleExit = allocated.exits.length === 1;
    allocated.exits = allocated.exits.map((e) => {
      const rawPrev = (
        prevExitPorts?.[e.id] ??
        prevInputs?.[`exits.${e.id}.relayPort`] ??
        (singleExit ? prevInputs?.relayPort : undefined) ??
        ''
      ).trim();
      const prevPort = Number(rawPrev);
      if (
        rawPrev &&
        Number.isInteger(prevPort) &&
        prevPort >= 1 &&
        prevPort <= 65535 &&
        !used.has(prevPort)
      ) {
        used.add(prevPort);
        return { ...e, relayPort: String(prevPort) };
      }
      let port = rng(20000, 29999);
      while (used.has(port)) port = port >= 29999 ? 20000 : port + 1;
      used.add(port);
      return { ...e, relayPort: String(port) };
    });
  }
  return allocated;
}
