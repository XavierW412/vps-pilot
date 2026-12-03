import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_NAME, APP_VERSION, dataDir } from '../app.js';
import { listSchemes, loadScheme } from '../playbook/loader.js';
import { scrubForIncident } from '../secrets/redact.js';
import { writeJson } from '../store/json-file.js';
import type { Incident, IncidentBook } from './book.js';

/**
 * 错题导出包：可以手动发给维护者，以后也是上报服务器的格式（见 docs/incident-spec.md 第 6 节）。
 * 不包含日志全文、主机名、地址、计划名和密钥库内容。
 */
export interface IncidentBundle {
  schemaVersion: 1;
  kind: 'vps-pilot-incidents';
  app: { name: string; version: string };
  exportedAt: string;
  /** 本地随机匿名 id，不含任何个人信息 */
  installId: string;
  /** 方案 / 模块 id → 版本 */
  playbooks: Record<string, string>;
  incidents: Incident[];
  /** 导出前二次脱敏又替换的处数（正常为 0；非 0 说明写入时的脱敏有漏网） */
  extraRedactions: number;
}

export interface BundleOptions {
  onlyUnresolved?: boolean;
  /** 日期或时间（ISO），只导出这之后更新的错题 */
  since?: string;
  ids?: string[];
  /** 数据目录（存 install-id）；默认本机数据目录 */
  dir?: string;
  /** 默认从当前剧本目录收集 */
  playbooks?: Record<string, string>;
  appVersion?: string;
  now?: Date;
  /** 按字面替换的主机信息（地址、域名、计划名等），见 collectHostLiterals */
  extraLiterals?: ExtraLiteral[];
}

/** 匿名安装 id：首次生成后存在数据目录，之后保持不变。 */
export function loadOrCreateInstallId(dir: string = dataDir()): string {
  const file = join(dir, 'install-id');
  if (existsSync(file)) {
    const v = readFileSync(file, 'utf8').trim();
    if (v) return v;
  }
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  writeFileSync(file, `${id}\n`, { mode: 0o600 });
  return id;
}

/** 当前所有方案及其模块的版本。读不出来的方案跳过。 */
export function collectPlaybookVersions(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const def of listSchemes()) {
      out[def.id] = def.version;
      try {
        const loaded = loadScheme(def.id);
        for (const stage of loaded.stages) {
          for (const step of stage.steps) out[step.origin.id] = step.origin.version;
        }
      } catch {
        // 草案方案可能加载失败，忽略
      }
    }
  } catch {
    // 找不到剧本目录时留空
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/** 域名部分的最后一段必须是 2 位以上的纯字母；systemd 单元后缀不是顶级域 */
const EMAIL =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.([A-Za-z]{2,})(?![A-Za-z0-9-])/g;
const SYSTEMD_SUFFIX = new Set([
  'service',
  'socket',
  'timer',
  'target',
  'mount',
  'path',
  'slice',
  'scope',
  'device',
  'swap',
  'automount',
]);
/** 不跨越 / 和 =（key=VALUE 只替换值） */
const LONG_TOKEN = /[A-Za-z0-9+_-]{24,}/g;
/** 标准 base64（可含 /，带 = 补齐），整段识别，避免 / 前面一段漏出 */
const BASE64_WITH_SLASH = /(?<![A-Za-z0-9+/_.-])[A-Za-z0-9+/]{24,}={0,2}/g;
/** 字面量两侧不能紧挨这些字符（左侧不含 .，这样 cdn.example.com 里的 example.com 也能匹配） */
const WORD_CHAR = 'A-Za-z0-9_-';
const PLACEHOLDER =
  /\{\{secret:[A-Za-z0-9_.:-]+\}\}|<(?:ip|ip6|uuid|email|token|host|domain|plan|user)>/g;
const RESOLVE_HOST = /(unable to resolve host )([^\s:,;]+)/gi;

/** 按字面替换的内容（主机地址、域名、计划名等）。 */
export interface ExtraLiteral {
  value: string;
  placeholder: string;
}

/** 二次脱敏：字面量 / IP / IPv6 / UUID / 邮箱 / 看起来像 Token 的长随机串。返回新文本和新替换的处数。 */
export function rescrub(
  text: string,
  literals: ExtraLiteral[] = [],
): { text: string; count: number } {
  let count = 0;
  // 先把已有占位符藏起来，免得被当成待替换内容
  const kept: string[] = [];
  let out = text.replace(PLACEHOLDER, (m) => {
    kept.push(m);
    return `\uE000${kept.length - 1}\uE000`;
  });
  const hide = (placeholder: string) => {
    kept.push(placeholder);
    return `\uE000${kept.length - 1}\uE000`;
  };
  // 长的先替换，避免短值是长值的子串；只按整词匹配（不区分大小写），替换结果立即藏起来，不会被后面的短值再匹配
  const sorted = [...literals]
    .filter((l) => l.value.length >= 3)
    .sort((a, b) => b.value.length - a.value.length);
  for (const l of sorted) {
    const re = new RegExp(`(?<![${WORD_CHAR}])${escapeRegExp(l.value)}(?![${WORD_CHAR}])`, 'gi');
    out = out.replace(re, () => {
      count++;
      return hide(l.placeholder);
    });
  }
  out = out.replace(RESOLVE_HOST, (m, prefix: string, name: string) => {
    // 已被字面量替换（藏起来的占位符）的不重复计数
    if (name.startsWith('\uE000')) return m;
    count++;
    return `${prefix}<host>`;
  });
  out = out.replace(EMAIL, (m, tld: string) => {
    if (SYSTEMD_SUFFIX.has(tld.toLowerCase())) return m;
    count++;
    return '<email>';
  });
  const afterIp = scrubForIncident(out);
  count += (afterIp.match(/<(?:ip|ip6|uuid)>/g) ?? []).length;
  out = afterIp;
  out = out.replace(BASE64_WITH_SLASH, (m) => {
    // 只处理含 / 的整段；像路径的（以 / 开头、或有一段是 3 个以上小写字母）不动
    if (!m.includes('/') || m.startsWith('/')) return m;
    if (m.split('/').some((seg) => /^[a-z]{3,}$/.test(seg))) return m;
    if (!/[A-Z]/.test(m) || !/[a-z]/.test(m) || !/\d/.test(m)) return m;
    count++;
    return hide('<token>');
  });
  out = out.replace(LONG_TOKEN, (m) => {
    // 要求同时有字母和数字，避免误伤长路径 / 长单词
    if (!/[A-Za-z]/.test(m) || !/\d/.test(m)) return m;
    count++;
    return '<token>';
  });
  out = out.replace(/\uE000(\d+)\uE000/g, (_m, i: string) => kept[Number(i)] ?? '');
  return { text: out, count };
}

function escapeRegExp(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rescrubIncident(
  i: Incident,
  literals: ExtraLiteral[],
): { incident: Incident; count: number } {
  let count = 0;
  const s = (v: string): string => {
    const r = rescrub(v, literals);
    count += r.count;
    return r.text;
  };
  // env 是结构化字段（发行版、版本、架构、厂商），不做字面量替换，只查 IP / 邮箱 / Token 这类
  const env: Incident['env'] = {};
  for (const k of ['osId', 'osVersion', 'arch', 'virt', 'provider'] as const) {
    const v = i.env[k];
    if (v === undefined) continue;
    const r = rescrub(v);
    count += r.count;
    env[k] = r.text;
  }
  const incident: Incident = {
    ...i,
    errorCode: s(i.errorCode),
    env,
    signature: s(i.signature),
    symptom: s(i.symptom),
    rootCause: s(i.rootCause),
    fix: { commands: i.fix.commands.map(s), notes: s(i.fix.notes) },
  };
  return { incident, count };
}

export function buildIncidentBundle(book: IncidentBook, opts: BundleOptions = {}): IncidentBundle {
  let since: string | undefined;
  if (opts.since) {
    const t = Date.parse(opts.since);
    if (Number.isNaN(t)) throw new Error(`无法识别的日期：${opts.since}（示例：2026-12-01）`);
    since = new Date(t).toISOString();
  }
  const ids = opts.ids?.length ? new Set(opts.ids) : undefined;
  let extra = 0;
  const incidents = book
    .list()
    .filter((i) => !opts.onlyUnresolved || !i.resolved)
    .filter((i) => !since || i.updatedAt >= since)
    .filter((i) => !ids || ids.has(i.id))
    .map((i) => {
      const r = rescrubIncident(i, opts.extraLiterals ?? []);
      extra += r.count;
      return r.incident;
    });
  return {
    schemaVersion: 1,
    kind: 'vps-pilot-incidents',
    app: { name: APP_NAME, version: opts.appVersion ?? APP_VERSION },
    exportedAt: (opts.now ?? new Date()).toISOString(),
    installId: loadOrCreateInstallId(opts.dir),
    playbooks: opts.playbooks ?? collectPlaybookVersions(),
    incidents,
    extraRedactions: extra,
  };
}

/** 人读的中文摘要：条数、方案、错误码分布，以及每条的 step / errorCode / signature。 */
export function previewBundle(bundle: IncidentBundle): string {
  const lines: string[] = [];
  const n = bundle.incidents.length;
  lines.push(
    `错题 ${n} 条（${bundle.app.name} ${bundle.app.version}，导出于 ${bundle.exportedAt}）`,
  );
  if (bundle.extraRedactions > 0) {
    lines.push(`导出前又发现并替换了 ${bundle.extraRedactions} 处疑似敏感信息`);
  }
  if (n === 0) return lines.join('\n');
  const count = (keyOf: (i: Incident) => string) => {
    const m = new Map<string, number>();
    for (const i of bundle.incidents) m.set(keyOf(i), (m.get(keyOf(i)) ?? 0) + 1);
    return [...m.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k}×${v}`)
      .join('、');
  };
  const solved = bundle.incidents.filter((i) => i.resolved).length;
  lines.push(`方案：${count((i) => `${i.scheme.id}@${i.scheme.version}`)}`);
  lines.push(`错误码：${count((i) => i.errorCode)}`);
  lines.push(`已解决 ${solved} 条，未解决 ${n - solved} 条`);
  lines.push('');
  for (const i of bundle.incidents) {
    lines.push(
      `- ${i.id}  ${i.resolved ? '已解决' : '未解决'}\n  步骤：${i.step.key}\n  错误码：${i.errorCode}\n  特征：${i.signature}`,
    );
  }
  lines.push('');
  lines.push('已尽量去除主机名、地址、计划名和密钥；发送前请打开文件检查。');
  return lines.join('\n');
}

/** 写导出文件（0600）。已存在的文件也会收紧权限。 */
export function writeBundleFile(path: string, bundle: IncidentBundle): void {
  writeJson(path, bundle, 0o600);
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows 上忽略
  }
}

const HOSTNAME_LIKE = /^(?=.{4,253}$)(?!-)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
/** 公开网站，可以保留 */
const KEEP_INPUT_KEYS = new Set(['realityTarget']);
/** 云镜像默认用户名：太常见，按字面替换会误伤路径、域名（archive.ubuntu.com） */
const COMMON_USERNAMES = new Set([
  'root',
  'ubuntu',
  'debian',
  'admin',
  'ec2-user',
  'opc',
  'centos',
  'rocky',
  'almalinux',
  'fedora',
  'alpine',
  'arch',
  'azureuser',
  'cloud-user',
  'user',
  'linuxadmin',
  'bitnami',
]);
/** 主机 id、计划名太短或是常见单词时容易撞上日志里的普通文字，不收集 */
const MIN_NAME_LENGTH = 4;
const COMMON_NAMES = new Set([
  'main',
  'node',
  'test',
  'demo',
  'prod',
  'home',
  'host',
  'proxy',
  'relay',
  'landing',
  'server',
  'default',
  'single',
  'local',
]);

/**
 * 从本机的主机、计划、部署状态收集需要按字面去掉的内容：
 * 主机地址 / id → <host>，用户名 → <user>，计划名 → <plan>，CDN 域名和像域名的输入 → <domain>。
 * 厂商不收集（错题里的 env.provider 是公开字段）；云镜像默认用户名、过短的 id / 计划名不收集。
 */
export function collectHostLiterals(src: {
  hosts: Array<{ id: string; address: string; username: string; provider?: string }>;
  plans: Array<{
    name: string;
    cdn?: { domain: string; subdomain?: string };
    inputs?: Record<string, string>;
  }>;
  states?: Array<{ planName: string; inputs: Record<string, string> }>;
}): ExtraLiteral[] {
  const out = new Map<string, string>();
  const add = (value: string | undefined, placeholder: string, isName = false) => {
    if (!value || value.length < (isName ? MIN_NAME_LENGTH : 3)) return;
    if (isName && COMMON_NAMES.has(value.toLowerCase())) return;
    if (!out.has(value)) out.set(value, placeholder);
  };
  for (const h of src.hosts) {
    add(h.address, '<host>');
    add(h.id, '<host>', true);
    if (!COMMON_USERNAMES.has(h.username.toLowerCase())) add(h.username, '<user>');
  }
  const inputs = (m: Record<string, string> | undefined) => {
    for (const [k, v] of Object.entries(m ?? {})) {
      if (!KEEP_INPUT_KEYS.has(k) && HOSTNAME_LIKE.test(v) && !/^[\d.]+$/.test(v)) {
        add(v, '<domain>');
      }
    }
  };
  for (const p of src.plans) {
    add(p.name, '<plan>', true);
    if (p.cdn) {
      add(p.cdn.domain, '<domain>');
      if (p.cdn.subdomain) add(`${p.cdn.subdomain}.${p.cdn.domain}`, '<domain>');
    }
    inputs(p.inputs);
  }
  for (const st of src.states ?? []) {
    add(st.planName, '<plan>', true);
    inputs(st.inputs);
  }
  return [...out].map(([value, placeholder]) => ({ value, placeholder }));
}
