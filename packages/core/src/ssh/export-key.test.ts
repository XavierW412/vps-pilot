import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryMasterKey, Vault } from '../secrets/vault.js';
import { type HostRecord, hostSecretKeys } from '../store/hosts.js';
import { exportHostKey, renderSshConfigBlock, upsertSshConfig } from './export-key.js';

const entry = (id: string, port = 22) => ({
  id,
  address: `${id}.example.com`,
  port,
  username: 'root',
  identityFile: `/home/u/.ssh/vps-pilot/${id}_ed25519`,
});

describe('renderSshConfigBlock', () => {
  it('包含必要字段和 IdentitiesOnly', () => {
    expect(renderSshConfigBlock(entry('lisa', 2222))).toBe(
      [
        'Host lisa',
        '  HostName lisa.example.com',
        '  Port 2222',
        '  User root',
        '  IdentityFile /home/u/.ssh/vps-pilot/lisa_ed25519',
        '  IdentitiesOnly yes',
        '',
      ].join('\n'),
    );
  });

  it('Windows 路径转正斜杠，含空格加引号', () => {
    const b = renderSshConfigBlock({ ...entry('w'), identityFile: 'C:\\Users\\My Name\\k' });
    expect(b).toContain('IdentityFile "C:/Users/My Name/k"');
  });
});

describe('upsertSshConfig', () => {
  const a = renderSshConfigBlock(entry('a'));
  const b = renderSshConfigBlock(entry('b'));

  it('空文本：直接写入', () => {
    expect(upsertSshConfig('', a)).toBe(a);
  });

  it('追加新主机，保留已有块', () => {
    const out = upsertSshConfig(a, b);
    expect(out).toBe(`${a}\n${b}`);
  });

  it('替换同名主机，只改这一块，其他块和顺序不变', () => {
    const text = upsertSshConfig(upsertSshConfig('', a), b);
    const a2 = renderSshConfigBlock(entry('a', 2200));
    const out = upsertSshConfig(text, a2);
    expect(out).toContain('Port 2200');
    expect(out.match(/Port 2200/g)).toHaveLength(1);
    expect(out.indexOf('Host a')).toBeLessThan(out.indexOf('Host b'));
    expect(out).toContain(b.trimEnd());
    expect(out.match(/^Host /gm)).toHaveLength(2);
  });

  it('替换最后一块', () => {
    const text = upsertSshConfig(upsertSshConfig('', a), b);
    const out = upsertSshConfig(text, renderSshConfigBlock(entry('b', 2300)));
    expect(out).toContain(a.trimEnd());
    expect(out).toContain('Port 2300');
    expect(out.endsWith('\n')).toBe(true);
    expect(out.match(/^Host /gm)).toHaveLength(2);
  });

  it('重复写入同样内容是幂等的', () => {
    const once = upsertSshConfig(upsertSshConfig('', a), b);
    expect(upsertSshConfig(once, a)).toBe(once);
  });

  it('不是 Host 开头的块会报错', () => {
    expect(() => upsertSshConfig('', 'HostName x\n')).toThrow();
  });
});

describe('exportHostKey', () => {
  const host: HostRecord = {
    id: 'lisa',
    address: '1.2.3.4',
    sshPort: 2222,
    username: 'root',
    auth: 'vault-key',
    createdAt: '',
  };
  const setup = async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'vp-export-'));
    const vault = new Vault(join(tmp, 'vault.json'), new MemoryMasterKey());
    await vault.set(hostSecretKeys.sshPrivateKey('lisa'), 'PRIVATE\n');
    await vault.set(
      hostSecretKeys.sshPublicKey('lisa'),
      'ssh-ed25519 AAAA vps-pilot@lisa-20260101',
    );
    return { dir: join(tmp, 'out', 'vps-pilot'), vault };
  };

  it('写入私钥、公钥和 config；非 Windows 下权限为 0700 / 0600', async () => {
    const { dir, vault } = await setup();
    const r = await exportHostKey({ host, vault, dir });
    expect(r.exported).toBe(true);
    expect(r.privateKeyPath).toBe(join(dir, 'lisa_ed25519'));
    expect(readFileSync(r.privateKeyPath, 'utf8')).toBe('PRIVATE\n');
    expect(readFileSync(r.publicKeyPath, 'utf8')).toBe(
      'ssh-ed25519 AAAA vps-pilot@lisa-20260101\n',
    );
    const config = readFileSync(r.configPath, 'utf8');
    expect(config).toContain('Host lisa');
    expect(config).toContain('Port 2222');
    expect(config).toContain('IdentitiesOnly yes');
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(r.privateKeyPath).mode & 0o777).toBe(0o600);
      expect(statSync(r.configPath).mode & 0o777).toBe(0o600);
    }
  });

  it('再次导出同一主机只更新自己的 config 块', async () => {
    const { dir, vault } = await setup();
    await exportHostKey({ host, vault, dir });
    await exportHostKey({ host: { ...host, id: 'lisa', sshPort: 22 }, vault, dir });
    const config = readFileSync(join(dir, 'config'), 'utf8');
    expect(config.match(/^Host /gm)).toHaveLength(1);
    expect(config).toContain('Port 22\n');
  });

  it('私钥文件已存在且内容不同：不确认就不覆盖', async () => {
    const { dir, vault } = await setup();
    await exportHostKey({ host, vault, dir });
    const file = join(dir, 'lisa_ed25519');
    writeFileSync(file, 'OTHER');
    const no = await exportHostKey({ host, vault, dir, confirmOverwrite: async () => false });
    expect(no.exported).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('OTHER');
    const noCb = await exportHostKey({ host, vault, dir });
    expect(noCb.exported).toBe(false);
    const yes = await exportHostKey({ host, vault, dir, confirmOverwrite: async () => true });
    expect(yes.exported).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('PRIVATE\n');
  });

  it('内容相同时不需要确认', async () => {
    const { dir, vault } = await setup();
    await exportHostKey({ host, vault, dir });
    const r = await exportHostKey({ host, vault, dir });
    expect(r.exported).toBe(true);
  });

  it('自定义路径：公钥为 <path>.pub，config 仍在导出目录', async () => {
    const { dir, vault } = await setup();
    const path = join(dir, 'custom', 'k');
    const r = await exportHostKey({ host, vault, dir, path });
    expect(r.privateKeyPath).toBe(path);
    expect(existsSync(`${path}.pub`)).toBe(true);
    expect(r.configPath).toBe(join(dir, 'config'));
    expect(readFileSync(r.configPath, 'utf8')).toContain(
      `IdentityFile ${path.replace(/\\/g, '/')}`,
    );
  });

  it('非 vault-key 主机报错；缺私钥报错', async () => {
    const { dir, vault } = await setup();
    await expect(
      exportHostKey({ host: { ...host, auth: 'password' }, vault, dir }),
    ).rejects.toThrow();
    await vault.delete(hostSecretKeys.sshPrivateKey('lisa'));
    await expect(exportHostKey({ host, vault, dir })).rejects.toThrow('缺少 SSH 私钥');
  });
});
