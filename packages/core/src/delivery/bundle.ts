import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { type EntriesFile, readEntriesFile } from '../export/client.js';
import { renderSshConfigBlock } from '../ssh/export-key.js';

/** 交付包的默认根目录：`~/vps-pilot/`（三平台都能在用户主目录下看到）。 */
export function deliveryRoot(): string {
  // 测试与特殊场景可以用 VPS_PILOT_DELIVERY_DIR 改位置
  const override = process.env.VPS_PILOT_DELIVERY_DIR;
  return override ? resolve(override) : join(homedir(), 'vps-pilot');
}

/** 交付包目录：`<根目录>/<计划名>/`。 */
export function deliveryDir(planName: string): string {
  return join(deliveryRoot(), sanitizeName(planName));
}

/**
 * 交付包目录名：单主机用 `<主机>-<方案>`（例如 `lisa-single-3xui`），多主机用计划名。
 */
export function deliveryNameFor(state: {
  planName?: string;
  hosts?: Record<string, string>;
  schemeId?: string;
}): string {
  const ids = Object.values(state.hosts ?? {});
  if (ids.length === 1) return `${ids[0]}-${state.schemeId ?? ''}`;
  return state.planName || 'deployment';
}

/** 目录名里不能有路径分隔符等字符。 */
export function sanitizeName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|]/g, '_').trim();
  return cleaned || 'deployment';
}

/** 主机公钥（OpenSSH known_hosts 里的“类型 + base64”）。 */
export interface DeliveryHostKey {
  type: string;
  base64: string;
}

/** 一个对外开放的端口。 */
export interface DeliveryPort {
  proto: 'TCP' | 'UDP';
  port: number | string;
  purpose: string;
}

/** 面板访问信息（3x-ui 只监听 127.0.0.1，通过 SSH 隧道访问）。 */
export interface DeliveryPanel {
  port: number;
  basePath: string;
  username: string;
  password: string;
}

/** 交付包里的一台主机。 */
export interface DeliveryHostInfo {
  id: string;
  /** 角色（main / relay / landing…） */
  role?: string;
  address: string;
  sshPort: number;
  username: string;
  hostKey?: DeliveryHostKey;
  panel?: DeliveryPanel;
  ports?: DeliveryPort[];
}

/** 客户端配置里的一个入口（用于二维码和端口表）。 */
export interface DeliveryEntry {
  name: string;
  kind: string;
  link: string;
  server?: string;
  port?: number;
  backup?: boolean;
}

export interface DeliveryBundleOptions {
  /** 计划名（决定默认目录名） */
  planName: string;
  hosts: DeliveryHostInfo[];
  /** 主机 id → 私钥（OpenSSH 格式文本）与公钥 */
  privateKeys?: Record<string, { privateKey: string; publicKey?: string }>;
  /** 客户端配置来源目录（部署的 outputs） */
  outputsDir?: string;
  /** 入口清单；不传就从 outputsDir 的 entries.json 读 */
  entries?: DeliveryEntry[];
  /** 目标目录；默认 `<根目录>/<计划名>` */
  dir?: string;
  /** 生成二维码 PNG（不传就不生成） */
  qrPng?: (link: string, file: string) => Promise<void>;
  /** 生成时间（测试用） */
  now?: Date;
}

export interface DeliveryBundleResult {
  dir: string;
  /** 相对路径列表 */
  files: string[];
  warnings: string[];
}

/** 目录 / 文件名：私钥、ssh_config、known_hosts、README.md、服务器信息.md。 */
export const DELIVERY_DIRS = {
  keys: '私钥',
  clients: '客户端配置',
  qr: '二维码',
} as const;

const KIND_LABEL: Record<string, string> = {
  reality: 'VLESS + Reality（TCP）',
  hysteria2: 'Hysteria2（UDP）',
  cdn: 'VLESS + XHTTP + TLS（经 Cloudflare）',
};

/** 指纹：`SHA256:base64`（OpenSSH 的写法，不带末尾的 =）。 */
export function fingerprintOf(key: DeliveryHostKey): string {
  const blob = Buffer.from(key.base64, 'base64');
  const digest = createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}

/** 从分享链接里取出地址和端口（vless:// / hysteria2:// 等）。 */
export function parseShareTarget(link: string): { server?: string; port?: number } {
  try {
    const url = new URL(link);
    const port = Number(url.port);
    return {
      server: url.hostname || undefined,
      port: Number.isInteger(port) && port > 0 ? port : undefined,
    };
  } catch {
    return {};
  }
}

/** 读取 outputs 目录里的入口清单。 */
export function entriesFromOutputs(outputsDir: string): DeliveryEntry[] {
  const file: EntriesFile | undefined = readEntriesFile(outputsDir);
  if (!file) return [];
  const out: DeliveryEntry[] = [];
  for (const exit of file.exits) {
    for (const e of exit.entries) {
      const target = parseShareTarget(e.shareLink);
      out.push({
        name: e.name,
        kind: e.kind,
        link: e.shareLink,
        backup: e.backup,
        server: target.server,
        port: target.port,
      });
    }
  }
  return out;
}

function writeFileSecure(path: string, content: string, mode = 0o600): void {
  writeFileSync(path, content, { mode });
  try {
    chmodSync(path, mode);
  } catch {
    // Windows 上权限位无效，忽略
  }
}

/** known_hosts 里的一行：端口不是 22 时按 OpenSSH 的规则写成 `[别名]:端口`。 */
export function knownHostsLine(alias: string, port: number, key: DeliveryHostKey): string {
  const host = port === 22 ? alias : `[${alias}]:${port}`;
  return `${host} ${key.type} ${key.base64}`;
}

/** 客户端配置目录里要复制的文件（按顺序）。 */
const CLIENT_FILES = [
  'mihomo.yaml',
  'sing-box.json',
  'shadowrocket.conf',
  'share-links.txt',
  'README.md',
  // 兼容旧版部署输出目录
  'share-link.txt',
  'sing-box-outbounds.json',
  'sing-box-outbound.json',
];

/**
 * 导出一把私钥到交付包（`<目录>/私钥/<主机 id>_ed25519`），返回文件路径。
 * 关密码登录之前调用：否则私钥只剩本地密钥库，机器一旦登不上就再也拿不回来。
 */
export function exportKeyToBundle(
  dir: string,
  hostId: string,
  privateKey: string,
  publicKey?: string,
): string {
  const keysDir = join(dir, DELIVERY_DIRS.keys);
  mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  const path = join(keysDir, `${hostId}_ed25519`);
  writeFileSecure(path, privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`);
  if (publicKey) writeFileSecure(`${path}.pub`, `${publicKey.trim()}\n`, 0o644);
  return path;
}

/**
 * 生成交付包：私钥、ssh_config、known_hosts、服务器信息、客户端配置、二维码、README。
 *
 * 交付包是给用户的东西：里面全是凭据，目录与文件都用 0600 权限写。
 */
export async function buildDeliveryBundle(
  opts: DeliveryBundleOptions,
): Promise<DeliveryBundleResult> {
  const dir = opts.dir ?? deliveryDir(opts.planName);
  const now = opts.now ?? new Date();
  const warnings: string[] = [];
  const files: string[] = [];

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // 忽略
  }

  // 私钥
  const keysDir = join(dir, DELIVERY_DIRS.keys);
  const keyPaths = new Map<string, string>();
  for (const [hostId, key] of Object.entries(opts.privateKeys ?? {})) {
    const path = exportKeyToBundle(dir, hostId, key.privateKey, key.publicKey);
    keyPaths.set(hostId, path);
    files.push(`${DELIVERY_DIRS.keys}/${basename(path)}`);
    if (key.publicKey) {
      files.push(`${DELIVERY_DIRS.keys}/${basename(`${path}.pub`)}`);
    }
  }

  // ssh_config
  const configParts: string[] = [
    '# 由 vps-pilot 生成：每台主机的 SSH 登录参数。',
    '# 用法：ssh -F <本文件> <主机名>（或把本文件里的内容并入 ~/.ssh/config）',
    '',
  ];
  for (const host of opts.hosts) {
    const identity = keyPaths.get(host.id);
    configParts.push(
      renderSshConfigBlock({
        id: host.id,
        address: host.address,
        port: host.sshPort,
        username: host.username,
        identityFile: identity ?? join(keysDir, `${host.id}_ed25519`),
        hostKeyAlias: host.id,
      }),
    );
  }
  writeFileSecure(join(dir, 'ssh_config'), `${configParts.join('\n').replace(/\n+$/, '')}\n`);
  files.push('ssh_config');

  // known_hosts
  const known: string[] = ['# 由 vps-pilot 生成：SSH 主机公钥（标准 known_hosts 格式）。', ''];
  for (const host of opts.hosts) {
    if (!host.hostKey) {
      warnings.push(`没有记录 ${host.id} 的主机公钥，known_hosts 里没有这台机器`);
      continue;
    }
    known.push(knownHostsLine(host.id, host.sshPort, host.hostKey));
  }
  writeFileSecure(join(dir, 'known_hosts'), `${known.join('\n').replace(/\n+$/, '')}\n`);
  files.push('known_hosts');

  // 客户端配置
  const clientDir = join(dir, DELIVERY_DIRS.clients);
  const entries = opts.entries ?? (opts.outputsDir ? entriesFromOutputs(opts.outputsDir) : []);
  if (opts.outputsDir && existsSync(opts.outputsDir)) {
    mkdirSync(clientDir, { recursive: true, mode: 0o700 });
    for (const name of CLIENT_FILES) {
      const src = join(opts.outputsDir, name);
      if (!existsSync(src)) continue;
      writeFileSecure(join(clientDir, name), readFileSync(src, 'utf8'));
      files.push(`${DELIVERY_DIRS.clients}/${name}`);
    }
    // 输出目录里的其他文件（例如以后新增的模板），跳过隐藏文件与内部索引 entries.json
    for (const name of readdirSync(opts.outputsDir)) {
      if (CLIENT_FILES.includes(name) || name.startsWith('.') || name === 'entries.json') continue;
      const src = join(opts.outputsDir, name);
      try {
        if (!readFileSync(src)) continue;
      } catch {
        continue;
      }
      writeFileSecure(join(clientDir, name), readFileSync(src, 'utf8'));
      files.push(`${DELIVERY_DIRS.clients}/${name}`);
    }
  }

  // 二维码
  if (opts.qrPng && entries.length) {
    const qrDir = join(dir, DELIVERY_DIRS.qr);
    mkdirSync(qrDir, { recursive: true, mode: 0o700 });
    for (const entry of entries) {
      const file = join(qrDir, `${safeFileName(entry.name)}.png`);
      try {
        await opts.qrPng(entry.link, file);
        files.push(`${DELIVERY_DIRS.qr}/${basename(file)}`);
      } catch (e) {
        warnings.push(
          `二维码生成失败（${entry.name}）：${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }

  // 服务器信息
  writeFileSecure(join(dir, '服务器信息.md'), renderServerInfo(opts, entries, now));
  files.push('服务器信息.md');

  // 面板凭据单独放（服务器信息.md 里不放密码）
  const panelHosts = opts.hosts.filter((h) => h.panel);
  if (panelHosts.length) {
    const lines = ['# 3x-ui 面板凭据（敏感，请勿分享）', ''];
    for (const host of panelHosts) {
      const panel = host.panel as DeliveryPanel;
      lines.push(
        `## ${host.id}（${host.address}）`,
        '',
        `- 用户名：${panel.username}`,
        `- 密码：${panel.password}`,
        `- 面板端口：${panel.port}（只监听 VPS 的 127.0.0.1，外部访问不了）`,
        `- 访问方式：先在本机执行 \`vps-pilot tunnel ${host.id}\`（或用交付包里的 ssh_config 建立隧道），` +
          `再打开 http://127.0.0.1:2222/${panel.basePath.replace(/^\//, '')}/`,
        '',
      );
    }
    writeFileSecure(join(dir, '面板凭据.txt'), `${lines.join('\n')}`);
    files.push('面板凭据.txt');
  }

  // README
  writeFileSecure(join(dir, 'README.md'), renderReadme(opts, now));
  files.push('README.md');

  return { dir, files, warnings };
}

/** 文件名里不能有路径分隔符。 */
export function safeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'entry';
}

/** 服务器信息：IP、SSH 端口、开放端口及用途、面板访问方式、主机指纹。 */
export function renderServerInfo(
  opts: DeliveryBundleOptions,
  entries: DeliveryEntry[],
  now: Date,
): string {
  const lines: string[] = [
    `# 服务器信息（${opts.planName}）`,
    '',
    `生成时间：${now.toISOString()}`,
    '',
    '## 主机',
    '',
    '| 主机 | 角色 | 地址 | SSH 端口 | 用户 | 主机指纹 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const host of opts.hosts) {
    const fp = host.hostKey ? fingerprintOf(host.hostKey) : '（未记录）';
    lines.push(
      `| ${host.id} | ${host.role ?? ''} | ${host.address} | ${host.sshPort} | ${host.username} | ${fp} |`,
    );
  }

  lines.push('', '## 端口', '', '| 端口 | 协议 | 用途 | 主机 |', '| --- | --- | --- | --- |');
  for (const host of opts.hosts) {
    lines.push(`| ${host.sshPort} | TCP | SSH 登录 | ${host.id} |`);
    for (const p of host.ports ?? []) {
      lines.push(`| ${p.port} | ${p.proto} | ${p.purpose} | ${host.id} |`);
    }
  }
  for (const e of entries) {
    if (!e.port) continue;
    lines.push(
      `| ${e.port} | ${e.kind === 'hysteria2' ? 'UDP' : 'TCP'} | ${KIND_LABEL[e.kind] ?? e.kind}：${e.name} | ${e.server ?? ''} |`,
    );
  }

  lines.push('', '## 面板', '');
  const panelHosts = opts.hosts.filter((h) => h.panel);
  if (!panelHosts.length) {
    lines.push('（没有安装 3x-ui 面板）');
  } else {
    for (const host of panelHosts) {
      const panel = host.panel as DeliveryPanel;
      lines.push(
        `- ${host.id}：面板只监听 VPS 的 127.0.0.1，外部访问不了。` +
          `在本机执行 \`vps-pilot tunnel ${host.id}\` 建立隧道后访问 ` +
          `http://127.0.0.1:2222/${panel.basePath.replace(/^\//, '')}/（用户名和密码见 面板凭据.txt）`,
      );
    }
  }

  lines.push(
    '',
    '## 说明',
    '',
    '- 指纹是 OpenSSH 的 `SHA256:base64` 写法，可用 `ssh-keygen -lf <公钥文件>` 对照。',
    '- 端口表里的“客户端配置”入口地址和端口，就是客户端要连的地址和端口。',
    '',
  );
  return lines.join('\n');
}

/** README：每个文件是干什么的、怎么用。 */
export function renderReadme(opts: DeliveryBundleOptions, now: Date): string {
  return [
    `# 交付包：${opts.planName}`,
    '',
    `生成时间：${now.toISOString()}`,
    '',
    '这个目录是部署完成后自动生成的，包含登录服务器和连接代理节点所需的全部文件。',
    '**里面全是凭据（私钥、面板密码），请不要上传到网盘、代码仓库或发到聊天里。**',
    '',
    '## 文件说明',
    '',
    `- \`${DELIVERY_DIRS.keys}/\`：SSH 私钥与公钥（每台主机一对，文件名是主机 id）。`,
    '  - 用途：自己用 ssh / 客户端工具登录服务器。',
    '  - 权限必须是 600（Linux / macOS）；Windows 上请确认只有自己能读。',
    `- \`ssh_config\`：每台主机的 SSH 登录参数（地址、端口、用户、私钥路径、主机密钥别名）。`,
    '  - 用法一：`ssh -F ssh_config <主机 id>`；用法二：把内容并入 `~/.ssh/config`。',
    '  - 里面的私钥路径是生成时的绝对路径；移动了这个目录要改成新路径。',
    `- \`known_hosts\`：服务器的主机公钥（标准 known_hosts 格式）。`,
    '  - 用法：`cp known_hosts ~/.ssh/known_hosts`（或合并进去），这样 ssh 不会提示“主机指纹未确认”。',
    `- \`服务器信息.md\`：IP、SSH 端口、开放的端口及用途、面板访问方式、主机指纹。`,
    `- \`${DELIVERY_DIRS.clients}/\`：客户端配置（mihomo.yaml、sing-box.json、分享链接等）。`,
    '  - mihomo.yaml：导入 Clash Verge Rev / Clash Meta / Mihomo Party 等。',
    '  - sing-box.json：导入 sing-box（要求 1.12.0 或更新版本）。',
    '  - shadowrocket.conf：Shadowrocket（小火箭）分流与 DNS 配置（需先导入节点分享链接）。',
    '  - share-links.txt：每行一个分享链接，可直接导入 v2rayN / v2rayNG / 小火箭等。',
    `- \`${DELIVERY_DIRS.qr}/\`：每个入口的二维码 PNG，扫码导入。`,
    `- \`面板凭据.txt\`：3x-ui 面板的用户名和密码（只在装了面板的部署里有）。`,
    '- `README.md`：本文件。',
    '',
    '## 常用命令',
    '',
    '```bash',
    '# 登录服务器',
    `ssh -F ssh_config ${opts.hosts[0]?.id ?? '<主机 id>'}`,
    '',
    '# 打开 3x-ui 面板（先建隧道，再访问 http://127.0.0.1:2222/...）',
    ...opts.hosts.filter((h) => h.panel).map((h) => `vps-pilot tunnel ${h.id}`),
    '```',
    '',
  ].join('\n');
}
