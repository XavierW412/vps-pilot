import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureSchemeSecrets } from '../engine/orchestrator.js';
import { loadScheme } from '../playbook/loader.js';
import { CLOUDFLARE_SUBSCRIPTION_PERMISSIONS, subscriptionDeviceTokenKey } from './keys.js';
import { addSecretValue, isRevealable, Redactor, scrubForIncident } from './redact.js';
import { MemoryMasterKey, Vault } from './vault.js';

function tempVault() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-vault-'));
  const key = new MemoryMasterKey();
  return { dir, key, vault: new Vault(join(dir, 'vault.json'), key) };
}

describe('Vault', () => {
  it('加密存储，可读回，文件里没有明文', async () => {
    const { dir, key, vault } = tempVault();
    await vault.set('a/b', 'super-secret-value');
    const raw = readFileSync(join(dir, 'vault.json'), 'utf8');
    expect(raw).not.toContain('super-secret-value');
    // Windows 没有 POSIX 权限位，只在类 Unix 系统上检查
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'vault.json')).mode & 0o777).toBe(0o600);
    }
    const again = new Vault(join(dir, 'vault.json'), key);
    expect(await again.get('a/b')).toBe('super-secret-value');
  });

  it('主密钥不对时无法解密', async () => {
    const { dir, vault } = tempVault();
    await vault.set('x', 'y');
    const other = new MemoryMasterKey();
    await other.save(Buffer.alloc(32, 1));
    await expect(new Vault(join(dir, 'vault.json'), other).get('x')).rejects.toThrow();
  });

  it('按前缀删除', async () => {
    const { vault } = tempVault();
    await vault.setMany({ 'host/a/p': '1', 'host/b/p': '2', 'deploy/a/x': '3' });
    await vault.deletePrefix('host/a/');
    expect(await vault.list()).toEqual(['host/b/p', 'deploy/a/x']);
  });
});

describe('ensureSchemeSecrets', () => {
  it('生成全部密钥，再次调用保持不变', async () => {
    const { vault } = tempVault();
    const scheme = loadScheme('single-3xui');
    const first = (await ensureSchemeSecrets(vault, scheme, { main: 'h1' })).main as Record<
      string,
      string
    >;
    expect(Object.keys(first).sort()).toEqual(
      [
        'cdnClientUuid',
        'cdnPath',
        'clientUuid',
        'hy2Password',
        'panelBasePath',
        'panelPassword',
        'panelPort',
        'panelUsername',
        'realityPrivateKey',
        'realityPublicKey',
        'realityShortId',
      ].sort(),
    );
    expect(first.panelPassword).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(Number(first.panelPort)).toBeGreaterThanOrEqual(20000);
    expect(first.realityShortId).toMatch(/^[0-9a-f]{8}$/);
    expect(first.hy2Password).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(first.cdnPath).toMatch(/^[A-Za-z0-9]{16}$/);
    // generate: external 的密钥（cdnCert / cdnKey / cdnHostname）由本地动作写入：不生成，库里有才加载
    expect(first.cdnCert).toBeUndefined();
    await vault.setMany({
      'deploy/h1/single-3xui/cdnCert': 'CERT',
      'deploy/h1/single-3xui/cdnHostname': 'a.example.com',
    });
    const third = (await ensureSchemeSecrets(vault, scheme, { main: 'h1' })).main as Record<
      string,
      string
    >;
    expect(third.cdnCert).toBe('CERT');
    expect(third.cdnHostname).toBe('a.example.com');
    expect(third.cdnKey).toBeUndefined();
    expect(Object.fromEntries(Object.entries(third).filter(([k]) => k in first))).toEqual(first);
  });
});

describe('Redactor', () => {
  it('替换和还原占位符', () => {
    const r = new Redactor();
    r.add('panelPassword', 'P@ssw0rd-long');
    r.add('short', 'ab');
    const text = 'login with P@ssw0rd-long ok ab';
    const red = r.redact(text);
    expect(red).toBe('login with {{secret:panelPassword}} ok ab');
    expect(r.reveal(red)).toBe(text);
    expect(r.reveal('{{secret:unknown}}')).toBe('{{secret:unknown}}');
  });

  it('按格式遮蔽未知的 API Token', () => {
    const r = new Redactor();
    expect(r.redact('\x1b[0;32mAPI Token:   abcDEF0123456789xyz\x1b[0m')).toBe(
      '\x1b[0;32mAPI Token:   {{secret:apiToken}}\x1b[0m',
    );
    expect(r.redact('apiToken: 0123456789abcdef0123')).toBe('apiToken: {{secret:apiToken}}');
    expect(r.redact('-H "Authorization: Bearer abcdefghijklmnop"')).toBe(
      '-H "Authorization: Bearer {{secret:bearerToken}}"',
    );
    // 脚本里的 shell 变量（不是真实 Token）不应被遮蔽
    const shellVar = ['Bearer $', '{INB_TOKEN}'].join('');
    expect(r.redact(shellVar)).toBe(shellVar);
  });

  it('错题本脱敏去掉 IP 和 UUID', () => {
    const out = scrubForIncident(
      'connect 203.0.113.9 failed for 11111111-2222-4333-8444-555555555555 via 2001:db8::1:2',
    );
    expect(out).toBe('connect <ip> failed for <uuid> via <ip6>');
    expect(scrubForIncident('at 12:30:45 and ::1')).toBe('at 12:30:45 and <ip6>');
  });
});

describe('多行密钥与 cdnKey 的脱敏 / 还原', () => {
  const pem =
    '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEG\nBG0wawIBAQQgRDMmlpp46xkb\n-----END PRIVATE KEY-----';

  it('addSecretValue：整段和每个非空、非 ----- 行都登记', () => {
    const r = new Redactor();
    addSecretValue(r, 'cdnKey', pem);
    expect(r.redact('x MIGHAgEAMBMGByqGSM49AgEG y')).toBe('x {{secret:cdnKey.line1}} y');
    expect(r.redact('BG0wawIBAQQgRDMmlpp46xkb')).not.toContain('BG0wawI');
    expect(r.redact(pem)).not.toContain('MIGH');
    // 头尾标记不是密钥，不会被登记
    expect(r.redact('-----BEGIN PRIVATE KEY-----')).toBe('-----BEGIN PRIVATE KEY-----');
    // 单行值照常
    addSecretValue(r, 'tok', 'abcdefghijkl');
    expect(r.redact('abcdefghijkl')).toBe('{{secret:tok}}');
  });

  it('isRevealable：cdnKey（含带角色前缀的别名）不可还原，其他照常', () => {
    expect(isRevealable('cdnKey')).toBe(false);
    expect(isRevealable('landing.cdnKey')).toBe(false);
    expect(isRevealable('landing:landing1.cdnKey')).toBe(false);
    expect(isRevealable('cdnPath')).toBe(true);
    expect(isRevealable('panelPassword')).toBe(true);
    expect(isRevealable('landing:rack.panelPassword')).toBe(true);
    // 没登记进 revealer 的名字：占位符保持原样（不会被还原成私钥）
    const revealer = new Redactor();
    expect(revealer.reveal('echo {{secret:cdnKey}}')).toBe('echo {{secret:cdnKey}}');
    expect(revealer.reveal('echo {{secret:landing:landing1.cdnKey}}')).toBe(
      'echo {{secret:landing:landing1.cdnKey}}',
    );
  });

  it('含冒号的多出口角色占位符：可还原项正常还原，不可还原项仍拒绝还原', () => {
    const shared = new Redactor();
    shared.add('landing:rack.panelPassword', 'Rack-Pass-9876');
    addSecretValue(shared, 'landing:landing1.cdnKey', pem);
    const line = 'pw=Rack-Pass-9876 key=MIGHAgEAMBMGByqGSM49AgEG';
    const redacted = shared.redact(line);
    expect(redacted).toBe(
      'pw={{secret:landing:rack.panelPassword}} key={{secret:landing:landing1.cdnKey.line1}}',
    );

    const revealer = new Redactor();
    for (const [k, v] of [
      ['landing:rack.panelPassword', 'Rack-Pass-9876'],
      ['landing:landing1.cdnKey', pem],
    ] as const) {
      if (isRevealable(k)) revealer.add(k, v);
    }
    expect(
      revealer.reveal(
        'curl -u admin:{{secret:landing:rack.panelPassword}} --key {{secret:landing:landing1.cdnKey}}',
      ),
    ).toBe('curl -u admin:Rack-Pass-9876 --key {{secret:landing:landing1.cdnKey}}');
  });

  it('订阅 Token 脱敏与不可还原：遮蔽 64 位订阅 URL，不误伤 40 位 git sha1', () => {
    expect(subscriptionDeviceTokenKey('iphone')).toBe('subscription/device/iphone/token');
    expect(CLOUDFLARE_SUBSCRIPTION_PERMISSIONS).toContain('Account → Workers Scripts:Edit');
    expect(isRevealable('subToken')).toBe(false);
    expect(isRevealable('iphone.subToken')).toBe(false);
    // 真实密钥库键名也必须不可还原（否则 agent 能还原出订阅 Token）
    expect(isRevealable(subscriptionDeviceTokenKey('iphone'))).toBe(false);
    // 脱敏器里实际用的注册名同样不可还原
    expect(isRevealable('subscription.iphone')).toBe(false);

    const r = new Redactor();
    const tok64 = '0123456789abcdef'.repeat(4);
    expect(r.redact(`拉取失败：https://sub-a1b2c3d4.example.com/${tok64}?format=mihomo`)).toBe(
      '拉取失败：https://sub-a1b2c3d4.example.com/{{secret:subToken}}?format=mihomo',
    );
    expect(r.redact(`url="http://sub.example.com/${tok64}"`)).toBe(
      'url="http://sub.example.com/{{secret:subToken}}"',
    );

    // 40 位 git commit sha1（裸串或 URL 中）不应被误伤
    const sha40 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const commitUrl = `https://github.com/MetaCubeX/meta-rules-dat/raw/${sha40}/geo/geosite/cn.mrs`;
    expect(r.redact(`commit ${sha40} from ${commitUrl}`)).toBe(`commit ${sha40} from ${commitUrl}`);
  });
});
