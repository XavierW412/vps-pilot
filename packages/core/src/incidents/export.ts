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

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const LONG_TOKEN = /[A-Za-z0-9+/_=-]{24,}/g;
const PLACEHOLDER = /\{\{secret:[A-Za-z0-9_.-]+\}\}|<(?:ip|ip6|uuid|email|token)>/g;

/** 二次脱敏：IP / IPv6 / UUID / 邮箱 / 看起来像 Token 的长随机串。返回新文本和新替换的处数。 */
export function rescrub(text: string): { text: string; count: number } {
  let count = 0;
  // 先把已有占位符藏起来，免得被当成待替换内容
  const kept: string[] = [];
  let out = text.replace(PLACEHOLDER, (m) => {
    kept.push(m);
    return `\uE000${kept.length - 1}\uE000`;
  });
  out = out.replace(EMAIL, () => {
    count++;
    return '<email>';
  });
  const afterIp = scrubForIncident(out);
  count += (afterIp.match(/<(?:ip|ip6|uuid)>/g) ?? []).length;
  out = afterIp;
  out = out.replace(LONG_TOKEN, (m) => {
    // 要求同时有字母和数字，避免误伤长路径 / 长单词
    if (!/[A-Za-z]/.test(m) || !/\d/.test(m)) return m;
    count++;
    return '<token>';
  });
  // 前面 scrubForIncident 产生的 <ip> 等也要计入，但它们和 kept 里的占位符互不重叠，直接还原即可
  out = out.replace(/\uE000(\d+)\uE000/g, (_m, i: string) => kept[Number(i)] ?? '');
  return { text: out, count };
}

function rescrubIncident(i: Incident): { incident: Incident; count: number } {
  let count = 0;
  const s = (v: string): string => {
    const r = rescrub(v);
    count += r.count;
    return r.text;
  };
  const env: Incident['env'] = {};
  for (const k of ['osId', 'osVersion', 'arch', 'virt', 'provider'] as const) {
    const v = i.env[k];
    if (v !== undefined) env[k] = s(v);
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
      const r = rescrubIncident(i);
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
  lines.push('导出内容不含日志全文、主机名、地址、计划名和任何密钥。');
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
