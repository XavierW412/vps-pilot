import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { APP_NAME } from '../app.js';

/**
 * 主密钥来源：优先系统钥匙串（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service），
 * 不可用时（例如无桌面环境的 Linux、WSL）退回到数据目录下权限为 600 的 master.key 文件。
 */
export interface MasterKeySource {
  readonly kind: 'keyring' | 'file' | 'memory';
  load(): Promise<Buffer | null>;
  save(key: Buffer): Promise<void>;
}

export class FileMasterKey implements MasterKeySource {
  readonly kind = 'file' as const;
  constructor(private readonly path: string) {}

  async load(): Promise<Buffer | null> {
    if (!existsSync(this.path)) return null;
    return Buffer.from(readFileSync(this.path, 'utf8').trim(), 'base64');
  }

  async save(key: Buffer): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, key.toString('base64'), { mode: 0o600 });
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
}

export class KeyringMasterKey implements MasterKeySource {
  readonly kind = 'keyring' as const;

  private async entry() {
    const { Entry } = await import('@napi-rs/keyring');
    return new Entry(APP_NAME, 'master-key');
  }

  async load(): Promise<Buffer | null> {
    const value = (await this.entry()).getPassword();
    return value ? Buffer.from(value, 'base64') : null;
  }

  async save(key: Buffer): Promise<void> {
    (await this.entry()).setPassword(key.toString('base64'));
  }

  /** 钥匙串是否真的可用（Linux 无 Secret Service 时会抛错）。 */
  static async available(): Promise<boolean> {
    try {
      const k = new KeyringMasterKey();
      await k.load();
      return true;
    } catch {
      return false;
    }
  }
}

interface VaultFile {
  version: 1;
  cipher: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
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

  static async open(dir: string): Promise<Vault> {
    const keyFile = join(dir, 'master.key');
    let source: MasterKeySource;
    if (existsSync(keyFile)) {
      // 已经在用文件主密钥，保持一致，避免两边各有一把钥匙
      source = new FileMasterKey(keyFile);
    } else if (process.env.VPS_PILOT_NO_KEYRING !== '1' && (await KeyringMasterKey.available())) {
      source = new KeyringMasterKey();
    } else {
      source = new FileMasterKey(keyFile);
    }
    return new Vault(join(dir, 'vault.json'), source);
  }

  get keySourceKind(): MasterKeySource['kind'] {
    return this.keySource.kind;
  }

  private async masterKey(): Promise<Buffer> {
    if (this.key) return this.key;
    let key = await this.keySource.load();
    if (!key) {
      if (existsSync(this.path)) {
        throw new Error(
          `密钥库存在但找不到主密钥（${this.keySource.kind}），无法解密 ${this.path}`,
        );
      }
      key = randomBytes(32);
      await this.keySource.save(key);
    }
    if (key.length !== 32) throw new Error('主密钥长度不正确');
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
