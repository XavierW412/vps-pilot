import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildDeliveryBundle,
  type DeliveryHostInfo,
  deliveryDir,
  deliveryNameFor,
  deliveryRoot,
  entriesFromOutputs,
  fingerprintOf,
  knownHostsLine,
  parseShareTarget,
} from './bundle.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vp-delivery-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const host: DeliveryHostInfo = {
  id: 'lisa',
  role: 'main',
  address: '203.0.113.10',
  sshPort: 16498,
  username: 'root',
  hostKey: { type: 'ssh-ed25519', base64: 'AAAAInNrLXNzZWNyZXQ' },
  panel: { port: 41234, basePath: '/p-abc123', username: 'admin', password: 'pw-123456' },
};

describe('交付包', () => {
  it('生成的目录里有交付包需要的全部文件', async () => {
    const out = join(dir, 'bundle');
    const outputs = join(dir, 'outputs');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(outputs, { recursive: true });
    writeFileSync(join(outputs, 'sing-box.json'), '{}\n');
    writeFileSync(join(outputs, 'entries.json'), '{"exits":[]}\n');
    writeFileSync(join(outputs, '.hidden'), 'skip\n');
    const res = await buildDeliveryBundle({
      planName: 'lisa-single-3xui',
      dir: out,
      hosts: [host],
      outputsDir: outputs,
      privateKeys: { lisa: { privateKey: 'PRIVATE-KEY-TEXT', publicKey: 'ssh-ed25519 AAAA' } },
      entries: [
        {
          name: 'lisa · Reality',
          kind: 'reality',
          link: 'vless://uuid@203.0.113.10:24001?type=tcp#lisa',
          server: '203.0.113.10',
          port: 24001,
        },
      ],
      qrPng: async (_link, file) => {
        const { writeFileSync } = await import('node:fs');
        writeFileSync(file, 'PNG');
      },
    });
    expect(res.dir).toBe(out);
    for (const f of [
      '私钥/lisa_ed25519',
      '私钥/lisa_ed25519.pub',
      'ssh_config',
      'known_hosts',
      '服务器信息.md',
      'README.md',
      '面板凭据.txt',
      '客户端配置/sing-box.json',
      '二维码/lisa · Reality.png',
    ]) {
      expect(res.files).toContain(f);
    }
    expect(res.files).not.toContain('客户端配置/entries.json');
    expect(res.files).not.toContain('客户端配置/.hidden');
  });

  it('私钥文件是 0600，内容完整', async () => {
    const out = join(dir, 'bundle');
    await buildDeliveryBundle({
      planName: 'p',
      dir: out,
      hosts: [host],
      privateKeys: { lisa: { privateKey: 'PRIVATE-KEY-TEXT' } },
    });
    const key = join(out, '私钥', 'lisa_ed25519');
    expect(readFileSync(key, 'utf8')).toBe('PRIVATE-KEY-TEXT\n');
    if (process.platform !== 'win32') {
      expect(statSync(key).mode & 0o777).toBe(0o600);
    }
  });

  it('ssh_config 含端口、用户、私钥路径和主机密钥别名', async () => {
    const out = join(dir, 'bundle');
    await buildDeliveryBundle({
      planName: 'p',
      dir: out,
      hosts: [host],
      privateKeys: { lisa: { privateKey: 'K' } },
    });
    const config = readFileSync(join(out, 'ssh_config'), 'utf8');
    expect(config).toContain('Host lisa');
    expect(config).toContain('  HostName 203.0.113.10');
    expect(config).toContain('  Port 16498');
    expect(config).toContain('  User root');
    expect(config).toContain('  IdentitiesOnly yes');
    expect(config).toContain('  HostKeyAlias lisa');
    expect(config).toContain('lisa_ed25519');
  });

  it('known_hosts 是标准格式（非 22 端口写成 [别名]:端口）', () => {
    expect(knownHostsLine('lisa', 16498, host.hostKey!)).toBe(
      '[lisa]:16498 ssh-ed25519 AAAAInNrLXNzZWNyZXQ',
    );
    expect(knownHostsLine('lisa', 22, host.hostKey!)).toBe('lisa ssh-ed25519 AAAAInNrLXNzZWNyZXQ');
  });

  it('指纹是 SHA256:base64 格式', () => {
    const fp = fingerprintOf({
      type: 'ssh-ed25519',
      base64: Buffer.from('abc').toString('base64'),
    });
    expect(fp).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
    expect(fp).not.toContain('=');
  });

  it('服务器信息里有 IP、SSH 端口、端口用途和面板访问方式', async () => {
    const out = join(dir, 'bundle');
    await buildDeliveryBundle({
      planName: 'p',
      dir: out,
      hosts: [host],
      entries: [
        {
          name: 'lisa · Reality',
          kind: 'reality',
          link: 'vless://uuid@203.0.113.10:24001#x',
          server: '203.0.113.10',
          port: 24001,
        },
      ],
    });
    const text = readFileSync(join(out, '服务器信息.md'), 'utf8');
    expect(text).toContain('203.0.113.10');
    expect(text).toContain('16498');
    expect(text).toContain('SSH 登录');
    expect(text).toContain('24001');
    expect(text).toContain('vps-pilot tunnel lisa');
    // 面板密码不写在服务器信息里
    expect(text).not.toContain('pw-123456');
  });

  it('分享链接能解析出地址和端口', () => {
    expect(parseShareTarget('vless://uuid@1.2.3.4:24001?type=tcp#name')).toEqual({
      server: '1.2.3.4',
      port: 24001,
    });
    expect(parseShareTarget('不是链接')).toEqual({});
  });

  it('没有主机公钥时给警告，不写空行', async () => {
    const out = join(dir, 'bundle');
    const res = await buildDeliveryBundle({
      planName: 'p',
      dir: out,
      hosts: [{ ...host, hostKey: undefined }],
    });
    expect(res.warnings.join('\n')).toContain('lisa');
    const known = readFileSync(join(out, 'known_hosts'), 'utf8');
    expect(known).not.toContain('ssh-ed25519');
  });

  it('目录名：单主机用 <主机>-<方案>，多主机用计划名', () => {
    expect(
      deliveryNameFor({
        planName: 'three-vps',
        hosts: { relay: 'a', landing: 'b' },
        schemeId: 'relay-landing',
      }),
    ).toBe('three-vps');
    expect(
      deliveryNameFor({ planName: 'deploy', hosts: { main: 'lisa' }, schemeId: 'single-3xui' }),
    ).toBe('lisa-single-3xui');
    expect(deliveryDir('lisa-single-3xui').startsWith(deliveryRoot())).toBe(true);
  });

  it('没有 outputs 目录时也能生成（只有 SSH 相关信息）', async () => {
    const out = join(dir, 'bundle');
    const res = await buildDeliveryBundle({
      planName: 'p',
      dir: out,
      hosts: [host],
      outputsDir: join(dir, '不存在的目录'),
    });
    expect(res.files).toContain('ssh_config');
    expect(res.files).not.toContain('客户端配置/mihomo.yaml');
  });
});

describe('entriesFromOutputs', () => {
  it('读不到 entries.json 时返回空数组', () => {
    expect(entriesFromOutputs(join(dir, '没有'))).toEqual([]);
  });
});
