import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryMasterKey, Vault } from '../secrets/vault.js';
import { type HostRecord, hostSecretKeys, sshTargetFor } from './hosts.js';

const base: HostRecord = {
  id: 'lisa',
  address: '1.2.3.4',
  sshPort: 2222,
  username: 'root',
  auth: 'vault-key',
  hostKey: 'abc',
  createdAt: '',
};

function vault(): Vault {
  return new Vault(
    join(mkdtempSync(join(tmpdir(), 'vp-hosts-')), 'vault.json'),
    new MemoryMasterKey(),
  );
}

describe('sshTargetFor', () => {
  it('vault-key：从密钥库取私钥，不带密码', async () => {
    const v = vault();
    await v.set(hostSecretKeys.sshPrivateKey('lisa'), 'PRIVATE-KEY-TEXT');
    await v.set(hostSecretKeys.sshPassword('lisa'), 'pw');
    const t = await sshTargetFor(base, v);
    expect(t).toEqual({
      host: '1.2.3.4',
      port: 2222,
      username: 'root',
      knownHostKey: 'abc',
      privateKey: 'PRIVATE-KEY-TEXT',
    });
  });

  it('vault-key：缺私钥时报错', async () => {
    await expect(sshTargetFor(base, vault())).rejects.toThrow('主机 lisa 缺少 SSH 私钥（密钥库）');
  });

  it('密钥库键名', () => {
    expect(hostSecretKeys.sshPrivateKey('x')).toBe('host/x/ssh-private-key');
    expect(hostSecretKeys.sshPublicKey('x')).toBe('host/x/ssh-public-key');
  });

  it('password 仍然从库里取密码', async () => {
    const v = vault();
    await v.set(hostSecretKeys.sshPassword('lisa'), 'pw');
    const t = await sshTargetFor({ ...base, auth: 'password' }, v);
    expect(t.password).toBe('pw');
    expect(t.privateKey).toBeUndefined();
  });
});
