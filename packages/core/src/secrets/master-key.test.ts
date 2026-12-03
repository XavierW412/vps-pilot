import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type KeyringEntryFactory,
  KeyringMasterKey,
  keyringAccount,
  LEGACY_KEYRING_ACCOUNT,
  type MasterKeySource,
  MemoryMasterKey,
  Vault,
} from './vault.js';

/** 假的系统钥匙串：可以模拟“没有 Secret Service”“条目不存在”等情况。 */
class FakeKeyring {
  readonly store = new Map<string, string>();
  broken = false;

  readonly factory: KeyringEntryFactory = (service, account) => {
    const key = `${service}/${account}`;
    return {
      getPassword: () => {
        if (this.broken) throw new Error('没有 Secret Service');
        return this.store.get(key) ?? null;
      },
      setPassword: (value: string) => {
        if (this.broken) throw new Error('没有 Secret Service');
        this.store.set(key, value);
      },
      deleteCredential: () => this.store.delete(key),
    };
  };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vp-masterkey-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('主密钥持久化', () => {
  it('主密钥落在数据目录的 master.key 里，重新打开（= 重启）仍能解密', async () => {
    const keyring = new FakeKeyring();
    const vault = await Vault.open(dir, { keyringFactory: keyring.factory, keyringWritable: true });
    await vault.set('host/a/ssh-password', 'super-secret');

    const keyFile = join(dir, 'master.key');
    expect(existsSync(keyFile)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }
    // 文件里是 base64 的主密钥，不是明文密码
    expect(readFileSync(keyFile, 'utf8')).not.toContain('super-secret');

    // 模拟重启：全新的 Vault 实例
    const again = await Vault.open(dir, { keyringFactory: keyring.factory, keyringWritable: true });
    expect(await again.get('host/a/ssh-password')).toBe('super-secret');
  });

  it('钥匙串不可用时仍然能用文件主密钥（不静默退到内存钥匙串）', async () => {
    const keyring = new FakeKeyring();
    keyring.broken = true;
    const vault = await Vault.open(dir, { keyringFactory: keyring.factory });
    await vault.set('x', 'value-1');
    const again = await Vault.open(dir, { keyringFactory: keyring.factory });
    expect(await again.get('x')).toBe('value-1');
    expect(existsSync(join(dir, 'master.key'))).toBe(true);
  });

  it('写入后读不回时直接报错，不留下解不开的密钥库', async () => {
    const bad: MasterKeySource = {
      kind: 'file',
      load: async () => null,
      save: async () => {},
      verify: async () => false,
    };
    const vault = new Vault(join(dir, 'vault.json'), bad);
    await expect(vault.set('x', 'y')).rejects.toThrow(/读不回来/);
  });

  it('找不到主密钥时给出恢复指引', async () => {
    const vault = await Vault.open(dir, { keyringFactory: new FakeKeyring().factory });
    await vault.set('x', 'y');
    // 主密钥文件被删掉（换电脑 / 数据目录被清理）
    rmSync(join(dir, 'master.key'));
    const reopened = await Vault.open(dir, { keyringFactory: new FakeKeyring().factory });
    await expect(reopened.get('x')).rejects.toThrow(/恢复办法/);
  });

  it('旧版本只把主密钥放在钥匙串里：打开时落盘，之后不再依赖钥匙串', async () => {
    const keyring = new FakeKeyring();
    const key = Buffer.alloc(32, 7);
    keyring.store.set(`vps-pilot/${LEGACY_KEYRING_ACCOUNT}`, key.toString('base64'));

    // 用同一把主密钥先写一个密钥库，再把文件主密钥删掉（模拟旧版本）
    const first = await Vault.open(dir, {
      keyringFactory: keyring.factory,
      keyringWritable: false,
    });
    writeFileSync(join(dir, 'master.key'), key.toString('base64'));
    await first.set('k', 'v');
    rmSync(join(dir, 'master.key'));

    const reopened = await Vault.open(dir, { keyringFactory: keyring.factory });
    expect(await reopened.get('k')).toBe('v');
    // 已经落盘
    expect(existsSync(join(dir, 'master.key'))).toBe(true);
  });

  it('钥匙串条目按数据目录区分，旧条目仍可读', () => {
    expect(keyringAccount('/data/a')).not.toBe(keyringAccount('/data/b'));
    expect(keyringAccount('/data/a')).toBe(keyringAccount('/data/a'));
    expect(LEGACY_KEYRING_ACCOUNT).toBe('master-key');
  });

  it('钥匙串读不到时不抛错，只是当作没有旧条目', async () => {
    const keyring = new FakeKeyring();
    keyring.broken = true;
    const k = new KeyringMasterKey(dir, keyring.factory);
    expect(await k.load()).toBeNull();
    expect(k.unavailableReason).toContain('Secret Service');
  });

  it('MemoryMasterKey 只在内存里（测试用）', async () => {
    const m = new MemoryMasterKey();
    expect(await m.load()).toBeNull();
    await m.save(Buffer.alloc(32, 1));
    expect(await m.verify(Buffer.alloc(32, 1))).toBe(true);
  });
});
