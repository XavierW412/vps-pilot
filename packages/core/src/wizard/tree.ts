import { defaultSshPort, portInputValues } from '../plan/ssh-port.js';
import {
  type Plan,
  PlanSchema,
  randomSshPort,
  recommendedSecurity,
  type Security,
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
export interface Draft {
  topology?: 'single' | 'relay-landing';
  scheme?: string;
  name?: string;
  /** 角色 → 主机 id */
  hosts: Record<string, string>;
  /** 主机 id → 系统状态 */
  systemState: Record<string, 'fresh' | 'existing'>;
  security: Security;
  /** 随机选好的 SSH 端口（创建草稿时生成一次；推荐配置和自定义的默认值都用它） */
  suggestedSshPort: number;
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

/**
 * 当前草稿下 SSH 端口的默认值：已改过端口的主机沿用现有端口，其次上次部署的端口，
 * 否则取创建草稿时随机好的端口（撞上节点端口输入时顺延）。纯函数，返回上一步结果不变。
 */
export function suggestSshPort(
  draft: Draft,
  ctx: WizardContext,
): { port: number; random: boolean } {
  const ids = Object.values(draft.hosts);
  const hostPorts = ids.map((id) => ctx.hosts.find((h) => h.id === id)?.sshPort ?? 22);
  const previous = draft.scheme
    ? ids
        .map((id) => ctx.previousSshPort?.(id, draft.scheme as string))
        .find((p) => p !== undefined)
    : undefined;
  const scheme = ctx.schemes.find((s) => s.def.id === draft.scheme);
  const taken = scheme ? portInputValues(scheme, draft.inputs) : [];
  const port = defaultSshPort({
    hostPorts,
    previousPort: previous,
    taken,
    random: draft.suggestedSshPort,
  });
  const keep = hostPorts.some((p) => p !== 22) || previous !== undefined;
  return { port, random: !keep };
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
    inputs: {},
    options: { agent: true, agentConfirm: true },
  };
}

/** 可选方案：排除 reset（它不是用户部署的方案）。 */
export function selectableSchemes(ctx: WizardContext): LoadedScheme[] {
  return ctx.schemes.filter((s) => s.def.id !== 'reset');
}

function schemeOptions(draft: Draft, ctx: WizardContext): LoadedScheme[] {
  const want = draft.topology === 'relay-landing' ? 2 : 1;
  return selectableSchemes(ctx).filter((s) => s.def.hosts.length === want);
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

/**
 * 决策树：按顺序的节点表。“下一步问什么”由各节点的 when 决定。
 * 与界面无关（CLI 与以后的 Web 共用）；方案相关的节点（角色、输入）由 ctx.schemes 展开。
 */
export function buildTree(ctx: WizardContext): WizardNode[] {
  const tree: WizardNode[] = [];

  tree.push({
    kind: 'select',
    id: 'topology',
    question: '几台机器？',
    options: () => [
      { value: 'single', label: '一台（单机）', recommended: true },
      {
        value: 'relay-landing',
        label: '两台（中转 + 落地）',
        disabled: 'M3 提供',
      },
    ],
    apply: (draft, v) => {
      draft.topology = v as Draft['topology'];
    },
  });

  tree.push({
    kind: 'select',
    id: 'scheme',
    question: '选择方案',
    options: (draft, c) =>
      schemeOptions(draft, c).map((s, i) => ({
        value: s.def.id,
        label: s.def.title,
        hint: s.def.description,
        recommended: i === 0,
      })),
    // 只有一个可用方案时不问，自动选中
    when: (draft, c) => schemeOptions(draft, c).length > 1,
    skipValue: (draft, c) => schemeOptions(draft, c)[0]?.def.id,
    apply: (draft, v) => {
      draft.scheme = v;
    },
  });

  const schemes = selectableSchemes(ctx);

  // 每个方案的每个角色：选主机
  for (const s of schemes) {
    for (const role of s.def.hosts) {
      tree.push({
        kind: 'hostPick',
        id: `host:${s.def.id}:${role}`,
        role,
        question: s.def.hosts.length > 1 ? `选择“${role}”角色的主机` : '部署到哪台主机？',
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

  // 方案输入
  for (const s of schemes) tree.push(...inputNodes(s));

  // 安全
  tree.push({
    kind: 'select',
    id: 'securityMode',
    question: '安全配置',
    options: (draft, ctx) => {
      const s = suggestSshPort(draft, ctx);
      const portText = s.random ? `SSH 端口随机（例如 ${s.port}）` : `沿用 SSH 端口 ${s.port}`;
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
        // 端口沿用草稿里已随机好的那个，保证返回上一步后不变
        draft.security = { ...recommendedSecurity(), sshPort: suggestSshPort(draft, ctx).port };
      }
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
  tree.push({
    kind: 'text',
    id: 'security:sshPort',
    question:
      'SSH 端口（默认随机高位端口；填 22 表示不改；不是 22 时需要在云厂商安全组放行新端口）',
    when: (draft) => isCustom(draft) && draft.security.sshKeyLogin,
    initial: (draft, ctx) => String(suggestSshPort(draft, ctx).port),
    validate: (v, draft, ctx) => {
      const n = Number(v.trim());
      if (!Number.isInteger(n) || n < 1 || n > 65535) return '请输入 1-65535 之间的端口';
      const scheme = ctx.schemes.find((s) => s.def.id === draft.scheme);
      if (n !== 22 && scheme && portInputValues(scheme, draft.inputs).includes(n)) {
        return 'SSH 端口不能与节点端口相同';
      }
      return undefined;
    },
    apply: (draft, v) => {
      draft.security.sshPort = Number(v.trim());
    },
  });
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
    when: isCustom,
    initial: () => false,
    apply: (draft, v) => {
      draft.security.firewall = v;
    },
  });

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

/** 草稿 → 部署计划（经 PlanSchema 校验）。 */
export function draftToPlan(draft: Draft): Plan {
  if (!draft.scheme) throw new Error('向导没有选择方案');
  if (!draft.name) throw new Error('向导没有填写计划名称');
  return PlanSchema.parse({
    schemaVersion: 1,
    name: draft.name,
    scheme: draft.scheme,
    hosts: { ...draft.hosts },
    systemState: { ...draft.systemState },
    security: { ...draft.security },
    inputs: { ...draft.inputs },
    options: { ...draft.options },
  });
}
