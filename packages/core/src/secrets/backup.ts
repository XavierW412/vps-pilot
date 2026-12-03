import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt as scryptCallback,
} from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number },
) => Promise<Buffer>;

/** 备份文件格式（JSON，方便人工查看与跨版本读取）。 */
export interface BackupFile {
  format: 'vps-pilot-backup';
  version: 1;
  createdAt: string;
  kdf: { name: 'scrypt'; salt: string; N: number; r: number; p: number };
  cipher: { name: 'aes-256-gcm'; iv: string; tag: string };
  /** base64：加密后的明文（里面是 { 相对路径: base64 内容 } 的 JSON） */
  data: string;
}

/** scrypt 参数：兼顾安全与速度（老机器上也不至于卡死）。 */
const KDF = { N: 16384, r: 8, p: 1 };

/** 备份里跳过的路径（运行日志很大，备份 / 恢复都不需要）。 */
const SKIP_DIRS = new Set(['logs']);

/** 收集数据目录里的所有文件（相对路径 → 文件内容 base64）。 */
export function collectFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(current, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const full = join(current, entry.name);
      const rel = relative(dir, full).split(sep).join('/');
      out[rel] = readFileSync(full).toString('base64');
    }
  };
  if (!existsSync(dir)) return out;
  walk(dir);
  return out;
}

/**
 * 把数据目录打包成一个用口令加密的备份。
 * 里面包含：主机、计划、部署记录、客户端配置、密钥库（vault.json）和主密钥（master.key）。
 */
export async function createBackup(
  dir: string,
  passphrase: string,
  opts: { now?: Date } = {},
): Promise<BackupFile> {
  if (!passphrase) throw new Error('备份口令不能为空');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await scrypt(passphrase, salt, 32, KDF);
  const plain = Buffer.from(JSON.stringify(collectFiles(dir)), 'utf8');
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    format: 'vps-pilot-backup',
    version: 1,
    createdAt: (opts.now ?? new Date()).toISOString(),
    kdf: { name: 'scrypt', salt: salt.toString('base64'), ...KDF },
    cipher: {
      name: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
    },
    data: data.toString('base64'),
  };
}

/** 解开备份文件（口令不对会抛错）。 */
export async function openBackup(
  file: BackupFile,
  passphrase: string,
): Promise<Record<string, string>> {
  if (file?.format !== 'vps-pilot-backup') throw new Error('这不是 vps-pilot 的备份文件');
  if (file.version !== 1) throw new Error(`备份文件版本不支持：${file.version}`);
  if (!passphrase) throw new Error('口令不能为空');
  const salt = Buffer.from(file.kdf.salt, 'base64');
  const key = await scrypt(passphrase, salt, 32, {
    N: file.kdf.N,
    r: file.kdf.r,
    p: file.kdf.p,
  });
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(file.cipher.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(file.cipher.tag, 'base64'));
  let plain: Buffer;
  try {
    plain = Buffer.concat([decipher.update(Buffer.from(file.data, 'base64')), decipher.final()]);
  } catch {
    throw new Error('口令不对，或者备份文件已损坏');
  }
  const files = JSON.parse(plain.toString('utf8')) as Record<string, string>;
  for (const name of Object.keys(files)) {
    if (name.includes('..') || name.startsWith('/')) {
      throw new Error(`备份里有非法路径：${name}`);
    }
  }
  return files;
}

/** 把备份里的文件写回数据目录。 */
export interface RestoreResult {
  restored: string[];
  /** 还原前把原数据目录复制到的位置 */
  safetyCopy?: string;
}

/**
 * 还原：先把现有数据目录整体复制一份（安全网），再写入备份里的文件。
 * 备份里没有的文件保留不动（不删除）。
 */
export function restoreFiles(
  files: Record<string, string>,
  dir: string,
  opts: { safetyCopy?: string } = {},
): RestoreResult {
  mkdirSync(dir, { recursive: true });
  let safetyCopy: string | undefined;
  if (opts.safetyCopy && existsSync(dir) && readdirSync(dir).length > 0) {
    safetyCopy = opts.safetyCopy;
    cpSync(dir, safetyCopy, { recursive: true });
  }
  const restored: string[] = [];
  for (const [name, content] of Object.entries(files)) {
    if (name.includes('..') || name.startsWith('/')) {
      throw new Error(`备份里有非法路径：${name}`);
    }
    const full = join(dir, ...name.split('/'));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, Buffer.from(content, 'base64'), { mode: 0o600 });
    restored.push(name);
  }
  return { restored, ...(safetyCopy ? { safetyCopy } : {}) };
}

/** 备份文件里最关键的文件（少了就换不了机器）。 */
export const REQUIRED_BACKUP_FILES = ['master.key', 'vault.json'];

export function missingCriticalFiles(files: Record<string, string>): string[] {
  return REQUIRED_BACKUP_FILES.filter((f) => !files[f]);
}

/** 备份文件大小（字节）。 */
export function backupSize(file: BackupFile): number {
  return Buffer.byteLength(JSON.stringify(file), 'utf8');
}

/** 备份文件写盘（0600）。 */
export function writeBackupFile(path: string, file: BackupFile): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
}

/** 读取备份文件。 */
export function readBackupFile(path: string): BackupFile {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as BackupFile;
  if (raw?.format !== 'vps-pilot-backup') throw new Error('这不是 vps-pilot 的备份文件');
  return raw;
}

/** 复制单个文件（还原前的安全网用）。 */
export function copyFile(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  try {
    statSync(to);
  } catch {
    throw new Error(`复制失败：${from}`);
  }
}
