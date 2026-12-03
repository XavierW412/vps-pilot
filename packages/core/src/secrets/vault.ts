import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { APP_NAME } from '../app.js';

/**
 * 主密钥来源。
 *
 * 现状（2026-12 修）：主密钥**永远**落在数据目录的 `master.key` 文件里（0600；Windows 收紧 ACL），
 * 这是唯一的事实来源——重启、换终端、把数据目录带走，主密钥都还在。
 * 系统钥匙串（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service）只作为**第二份副本**：
 * - Linux 上必须确认 Secret Service 真的可用才写。`@napi-rs/keyring` 在没有 Secret Service 时
 *   会悄悄退到只存在内存里的内核 keyutils，重启即丢（2026-12 三台 VPS 私钥丢失的根因）。
 * - 钥匙串条目按数据目录区分；旧的全局条目仍能读（兼容老数据）。
 */
export interface MasterKeySource {
  readonly kind: 'keyring' | 'file' | 'memory';
  load(): Promise<Buffer | null>;
  save(key: Buffer): Promise<void>;
  /** 用一次全新的读取校验刚写入的密钥能否读回（写入后自检）。 */
  verify(key: Buffer): Promise<boolean>;
}

/** 文件主密钥的数据目录相对文件名。 */
export const MASTER_KEY_FILE = 'master.key';

/** 收紧文件权限：类 Unix 改权限位，Windows 用 icacls 收紧 ACL。 */
function hardenFilePermissions(path: string): void {
  if (process.platform === 'win32') {
    hardenWindowsAcl(path);
    return;
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // 某些文件系统不支持权限位，忽略
  }
}

/** Windows 上把 ACL 收紧到只有当前用户能读写（防止同机其他账号读到主密钥）。 */
function hardenWindowsAcl(path: string): void {
  try {
    const user = execFileSync('whoami', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!user) return;
    execFileSync('icacls', [path, '/inheritance:r', '/grant:r', `${user}:(F)`], {
      stdio: 'ignore',
    });
  } catch {
    // icacls 不可用时忽略：用户目录默认 ACL 已只有本人可访问
  }
}

export class FileMasterKey implements MasterKeySource {
  readonly kind = 'file' as const;
  constructor(readonly path: string) {}

  async load(): Promise<Buffer | null> {
    if (!existsSync(this.path)) return null;
    const raw = readFileSync(this.path, 'utf8').trim();
    if (!raw) return null;
    return Buffer.from(raw, 'base64');
  }

  async save(key: Buffer): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, key.toString('base64'), { mode: 0o600 });
    hardenFilePermissions(this.path);
  }

  async verify(key: Buffer): Promise<boolean> {
    const back = await this.load();
    return back?.equals(key) ?? false;
  }
}

export class MemoryMasterKey implements MasterKeySource {
  readonly kind = 'memory' as const;
  private key: Buffer | null = null;
  async load(): Promise<Buffer | null> {
    return this.key;
  }
  async save(key: Buffer): Promise<void> {
    this.key = key;
  }
  async verify(key: Buffer): Promise<boolean> {
    return this.key?.equals(key) ?? false;
  }
}

/** 旧版本用的全局钥匙串条目名（保留兼容，老数据仍能读）。 */
export const LEGACY_KEYRING_ACCOUNT = 'master-key';

/**
 * Linux 上确认 D-Bus 会话里真的有 `org.freedesktop.secrets`（Secret Service）。
 * 没有它就不能往钥匙串写：此时 `@napi-rs/keyring` 会退到只存在内存里的内核 keyutils，
 * 重启即丢（2026-12 三台 VPS 私钥丢失的根因）。
 * 只读检查，不会弹窗，也不会写任何东西。
 */
export function linuxSecretServiceAvailable(): boolean {
  if (process.platform !== 'linux') return true;
  try {
    const out = execFileSync(
      'dbus-send',
      [
        '--session',
        '--print-reply',
        '--dest=org.freedesktop.DBus',
        '/org/freedesktop/DBus',
        'org.freedesktop.DBus.ListNames',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
    );
    return out.includes('org.freedesktop.secrets');
  } catch {
    // 没有 dbus-send / 没有会话总线 / 没有 Secret Service：当作不可用
    return false;
  }
}

/** 钥匙串条目按数据目录区分：同一台机器上的多个数据目录互不干扰。 */
export function keyringAccount(scope: string): string {
  return `master-key-${createHash('sha256').update(scope).digest('hex').slice(0, 16)}`;
}

/** 钥匙串条目的最小接口（测试里可以替换成假的）。 */
export interface KeyringEntryLike {
  getPassword(): string | null;
  setPassword(value: string): void;
  deleteCredential?(): boolean;
}

export type KeyringEntryFactory = (service: string, account: string) => KeyringEntryLike;

/**
 * 默认的钥匙串条目工厂。
 * Linux 上强制要求 Secret Service：没有它就抛错，而不是退到只存在内存里的内核 keyutils。
 */
function createEntry(service: string, account: string): KeyringEntryLike {
  const require = createRequire(import.meta.url);
  const { Entry } = require('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
  const options =
    process.platform === 'linux' ? { linux: { store: 'secret-service' as const } } : undefined;
  return new Entry(service, account, options) as unknown as KeyringEntryLike;
}

export class KeyringMasterKey implements MasterKeySource {
  readonly kind = 'keyring' as const;
  /** 实际使用的条目名（读旧条目时保持写回同一个条目，避免出现两份不同的主密钥）。 */
  private account: string | null = null;
  /** 最近一次读失败的原因（钥匙串锁定 / 没有 Secret Service）。 */
  unavailableReason: string | null = null;

  constructor(
    private readonly scope: string,
    private readonly factory: KeyringEntryFactory = createEntry,
    /** 能不能往钥匙串写副本（Linux 没有 Secret Service 时为 false）。 */
    readonly writable = true,
  ) {}

  private read(account: string): string | null {
    return this.factory(APP_NAME, account).getPassword();
  }

  async load(): Promise<Buffer | null> {
    for (const account of [keyringAccount(this.scope), LEGACY_KEYRING_ACCOUNT]) {
      try {
        const value = this.read(account);
        if (value) {
          this.account = account;
          return Buffer.from(value, 'base64');
        }
      } catch (e) {
        this.unavailableReason = e instanceof Error ? e.message : String(e);
      }
    }
    return null;
  }

  async save(key: Buffer): Promise<void> {
    const account = this.account ?? keyringAccount(this.scope);
    this.factory(APP_NAME, account).setPassword(key.toString('base64'));
  }

  async verify(key: Buffer): Promise<boolean> {
    const account = this.account ?? keyringAccount(this.scope);
    try {
      const value = this.factory(APP_NAME, account).getPassword();
      return value !== null && Buffer.from(value, 'base64').equals(key);
    } catch {
      return false;
    }
  }

  /**
   * 钥匙串能不能用：
   * - Linux：必须真的有 Secret Service（否则会退到内存 keyutils，重启即丢）；
   * - 其他平台：读一次条目，不抛错就算可用（只读，不会弹窗）。
   */
  static async available(scope = '', factory: KeyringEntryFactory = createEntry): Promise<boolean> {
    if (!linuxSecretServiceAvailable()) return false;
    try {
      factory(APP_NAME, keyringAccount(scope)).getPassword();
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * 组合来源：文件是事实来源，钥匙串是第二份副本。
 * - 打开时文件里没有、钥匙串里有（旧版本只存钥匙串）→ 把钥匙串里的主密钥落盘，避免再次丢失。
 * - 保存时两份都写；钥匙串写不进去不影响主流程。
 */
export class PersistentMasterKey implements MasterKeySource {
  readonly kind = 'file' as const;
  constructor(
    readonly file: FileMasterKey,
    private readonly keyring: KeyringMasterKey | null,
  ) {}

  async load(): Promise<Buffer | null> {
    const fromFile = await this.file.load();
    if (fromFile) return fromFile;
    if (!this.keyring) return null;
    const fromKeyring = await this.keyring.load();
    if (!fromKeyring) return null;
    await this.file.save(fromKeyring);
    return fromKeyring;
  }

  async save(key: Buffer): Promise<void> {
    await this.file.save(key);
    if (!this.keyring) return;
    if (!this.keyring.writable) return;
    try {
      await this.keyring.save(key);
    } catch {
      // 钥匙串不可用（没装 / 被锁）不影响使用：文件里已经有主密钥
    }
  }

  async verify(key: Buffer): Promise<boolean> {
    return this.file.verify(key);
  }
}

interface VaultFile {
  version: 1;
  cipher: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

/** `Vault.open` 的可选参数（主要是给测试用）。 */
export interface VaultOpenOptions {
  /** 替换钥匙串条目工厂（测试里用假的）。 */
  keyringFactory?: KeyringEntryFactory;
  /** 覆盖“钥匙串能不能写副本”的探测结果（测试里用）。 */
  keyringWritable?: boolean;
}

/**
 * 本地加密密钥库：一个 AES-256-GCM 加密的 JSON 文件。
 * 键名约定（见 docs/conventions.md）：
 *   host/<hostId>/ssh-password、deploy/<hostId>/<schemeId>/<name>、provider/<id>/api-key
 */
export class Vault {
  private cache: Record<string, string> | null = null;
  private key: Buffer | null = null;

  constructor(
    private readonly path: string,
    private readonly keySource: MasterKeySource,
  ) {}

  static async open(dir: string, opts: VaultOpenOptions = {}): Promise<Vault> {
    const keyFile = join(dir, MASTER_KEY_FILE);
    const file = new FileMasterKey(keyFile);
    let keyring: KeyringMasterKey | null = null;
    if (process.env.VPS_PILOT_NO_KEYRING !== '1') {
      const factory = opts.keyringFactory;
      const writable = opts.keyringWritable ?? (await KeyringMasterKey.available(dir, factory));
      // 读旧条目不写任何东西：即使探测不可用也要留着（老版本可能只把主密钥放在钥匙串里）
      keyring = new KeyringMasterKey(dir, factory, writable);
    }
    return new Vault(join(dir, 'vault.json'), new PersistentMasterKey(file, keyring));
  }

  /** 主密钥文件路径（备份 / 恢复 / 排查用）。 */
  get masterKeyPath(): string {
    return join(dirname(this.path), MASTER_KEY_FILE);
  }

  get keySourceKind(): MasterKeySource['kind'] {
    return this.keySource.kind;
  }

  /** 找不到主密钥时的恢复指引。 */
  private masterKeyMissingMessage(): string {
    return [
      `找不到主密钥，无法解密密钥库（${this.path}）。`,
      '可能原因：换了电脑 / 重装系统 / 数据目录被清理 / 主密钥文件损坏。',
      '恢复办法：',
      `1) 有备份包：vps-pilot restore <备份文件>（备份里含主密钥，用口令加密）；`,
      `2) 别的机器上还有同一个数据目录的 master.key：把它复制到 ${this.masterKeyPath}（内容是 base64 文本）；`,
      '3) 都没有：旧密钥无法找回，只能重新添加主机、重新部署。',
    ].join('\n');
  }

  private async masterKey(): Promise<Buffer> {
    if (this.key) return this.key;
    let key = await this.keySource.load();
    if (!key) {
      if (existsSync(this.path)) {
        throw new Error(this.masterKeyMissingMessage());
      }
      key = randomBytes(32);
      await this.keySource.save(key);
      if (!(await this.keySource.verify(key))) {
        throw new Error(
          `主密钥写入后读不回来（${this.keySource.kind}），已中止：${this.masterKeyPath}。` +
            '请检查磁盘是否可写、目录权限是否正常。',
        );
      }
    }
    if (key.length !== 32) {
      throw new Error(
        `主密钥长度不正确（${key.length} 字节）。${this.masterKeyPath} 可能已损坏，请从备份恢复。`,
      );
    }
    this.key = key;
    return key;
  }

  private async readAll(): Promise<Record<string, string>> {
    if (this.cache) return this.cache;
    if (!existsSync(this.path)) {
      this.cache = {};
      return this.cache;
    }
    const file = JSON.parse(readFileSync(this.path, 'utf8')) as VaultFile;
    const decipher = createDecipheriv(
      'aes-256-gcm',
      await this.masterKey(),
      Buffer.from(file.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(file.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(file.data, 'base64')),
      decipher.final(),
    ]);
    this.cache = JSON.parse(plain.toString('utf8')) as Record<string, string>;
    return this.cache;
  }

  private async writeAll(values: Record<string, string>): Promise<void> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', await this.masterKey(), iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
    const file: VaultFile = {
      version: 1,
      cipher: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 });
    renameSync(tmp, this.path);
    this.cache = values;
  }

  async get(name: string): Promise<string | undefined> {
    return (await this.readAll())[name];
  }

  async set(name: string, value: string): Promise<void> {
    const all = { ...(await this.readAll()), [name]: value };
    await this.writeAll(all);
  }

  async setMany(values: Record<string, string>): Promise<void> {
    await this.writeAll({ ...(await this.readAll()), ...values });
  }

  async delete(name: string): Promise<void> {
    const all = { ...(await this.readAll()) };
    delete all[name];
    await this.writeAll(all);
  }

  /** 删除某个前缀下的全部条目（例如删除主机时）。 */
  async deletePrefix(prefix: string): Promise<void> {
    const all = await this.readAll();
    const kept = Object.fromEntries(Object.entries(all).filter(([k]) => !k.startsWith(prefix)));
    await this.writeAll(kept);
  }

  async list(prefix = ''): Promise<string[]> {
    return Object.keys(await this.readAll()).filter((k) => k.startsWith(prefix));
  }
}
