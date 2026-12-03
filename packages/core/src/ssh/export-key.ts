import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Vault } from '../secrets/vault.js';
import { type HostRecord, hostSecretKeys } from '../store/hosts.js';

/** 默认导出目录：`~/.ssh/vps-pilot/`（Windows：`%USERPROFILE%\.ssh\vps-pilot\`）。 */
export function defaultExportDir(): string {
  return join(homedir(), '.ssh', 'vps-pilot');
}

export interface SshConfigEntry {
  id: string;
  address: string;
  port: number;
  username: string;
  identityFile: string;
  /** 主机密钥别名（写进 known_hosts 时用它做键名，换 IP 也不用重新确认指纹） */
  hostKeyAlias?: string;
}

/** ssh_config 里路径统一用正斜杠（Windows 的 OpenSSH 也接受），含空格时加引号。 */
function configPath(p: string): string {
  const slashed = p.replace(/\\/g, '/');
  return /\s/.test(slashed) ? `"${slashed}"` : slashed;
}

/** 生成一台主机的 ssh_config 块（以换行结尾）。 */
export function renderSshConfigBlock(e: SshConfigEntry): string {
  return [
    `Host ${e.id}`,
    `  HostName ${e.address}`,
    `  Port ${e.port}`,
    `  User ${e.username}`,
    `  IdentityFile ${configPath(e.identityFile)}`,
    '  IdentitiesOnly yes',
    ...(e.hostKeyAlias ? [`  HostKeyAlias ${e.hostKeyAlias}`] : []),
    '',
  ].join('\n');
}

const HOST_LINE = /^\s*Host\s+(.+?)\s*$/i;

/**
 * 把一台主机的块写进 config 文本：已有同名 `Host` 块就只替换它，否则追加到末尾；
 * 其他主机的块原样保留。
 */
export function upsertSshConfig(text: string, block: string): string {
  const id = HOST_LINE.exec(block.split('\n')[0] ?? '')?.[1];
  if (!id) throw new Error('config 块必须以 Host <名字> 开头');
  const lines = text === '' ? [] : text.split('\n');
  const start = lines.findIndex((l) => HOST_LINE.exec(l)?.[1] === id);
  const newLines = block.replace(/\n+$/, '').split('\n');
  if (start < 0) {
    const base = text === '' ? '' : `${text.replace(/\n+$/, '')}\n\n`;
    return `${base}${newLines.join('\n')}\n`;
  }
  let end = lines.findIndex((l, i) => i > start && HOST_LINE.test(l));
  if (end < 0) end = lines.length;
  // 保留块与下一个块之间的空行
  let blanks = 0;
  while (end - blanks - 1 > start && lines[end - blanks - 1]?.trim() === '') blanks++;
  const tail = lines.slice(end - blanks);
  return [...lines.slice(0, start), ...newLines, ...tail].join('\n').replace(/\n*$/, '\n');
}

/** Windows 上 chmod 基本无效，失败也不报错。 */
function safeChmod(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // 忽略
  }
}

function writePrivate(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600 });
  safeChmod(path, 0o600);
}

export interface ExportKeyOptions {
  host: HostRecord;
  vault: Vault;
  /** 私钥路径；默认 `<dir>/<id>_ed25519` */
  path?: string;
  /** 导出目录（含 config）；默认 `~/.ssh/vps-pilot` */
  dir?: string;
  /** 私钥文件已存在且内容不同时调用；返回 false 则取消导出 */
  confirmOverwrite?: (path: string) => Promise<boolean>;
}

export interface ExportKeyResult {
  exported: boolean;
  privateKeyPath: string;
  publicKeyPath: string;
  configPath: string;
}

/** 导出本工具管理的私钥、公钥，并更新 `<dir>/config`。不会修改用户自己的 `~/.ssh/config`。 */
export async function exportHostKey(opts: ExportKeyOptions): Promise<ExportKeyResult> {
  const { host, vault } = opts;
  if (host.auth !== 'vault-key') {
    throw new Error(`主机 ${host.id} 不是由本工具管理的密钥登录，无法导出`);
  }
  const privateKey = await vault.get(hostSecretKeys.sshPrivateKey(host.id));
  if (!privateKey) throw new Error(`主机 ${host.id} 缺少 SSH 私钥（密钥库）`);
  const publicKey = await vault.get(hostSecretKeys.sshPublicKey(host.id));

  const dir = opts.dir ?? defaultExportDir();
  const privateKeyPath = opts.path ?? join(dir, `${host.id}_ed25519`);
  const publicKeyPath = `${privateKeyPath}.pub`;
  const configFile = join(dir, 'config');
  const result = { privateKeyPath, publicKeyPath, configPath: configFile };

  if (existsSync(privateKeyPath) && readFileSync(privateKeyPath, 'utf8') !== privateKey) {
    const ok = (await opts.confirmOverwrite?.(privateKeyPath)) ?? false;
    if (!ok) return { exported: false, ...result };
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  safeChmod(dir, 0o700);
  writePrivate(privateKeyPath, privateKey);
  if (publicKey) {
    writeFileSync(publicKeyPath, `${publicKey}\n`, { mode: 0o644 });
  }
  const block = renderSshConfigBlock({
    id: host.id,
    address: host.address,
    port: host.sshPort,
    username: host.username,
    identityFile: privateKeyPath,
  });
  const old = existsSync(configFile) ? readFileSync(configFile, 'utf8') : '';
  writePrivate(configFile, upsertSshConfig(old, block));
  return { exported: true, ...result };
}
