import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCsr, generateKeyAndCsr } from './csr.js';

const hasOpenssl = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;

function openssl(args: string[], cwd: string) {
  return spawnSync('openssl', args, { encoding: 'utf8', cwd });
}

describe('PKCS#10 CSR', () => {
  it('PEM 结构：头尾、64 列', () => {
    const { csrPem, privateKeyPem } = generateKeyAndCsr('static-ab12.example.com');
    expect(csrPem).toMatch(/^-----BEGIN CERTIFICATE REQUEST-----\n/);
    expect(csrPem.trimEnd().endsWith('-----END CERTIFICATE REQUEST-----')).toBe(true);
    for (const l of csrPem.split('\n').slice(1, -2)) expect(l.length).toBeLessThanOrEqual(64);
    expect(privateKeyPem).toContain('BEGIN PRIVATE KEY');
  });

  it('拒绝不合法的主机名', () => {
    const { privateKeyPem } = generateKeyAndCsr('a.example.com');
    expect(() => buildCsr(privateKeyPem, 'bad host.example.com')).toThrow(/不合法/);
    expect(() => buildCsr(privateKeyPem, 'nodots')).toThrow(/不合法/);
  });

  it.skipIf(!hasOpenssl)('openssl 能解析并验证签名；subject CN 与 SAN 正确', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-csr-'));
    // 多次生成：DER 里整数 / 长度的边界情况（签名 r、s 的长度会变）都要能被 openssl 接受
    for (let i = 0; i < 25; i++) {
      const host = `img-${i.toString(16).padStart(4, '0')}.example.com`;
      const { csrPem } = generateKeyAndCsr(host);
      writeFileSync(join(dir, 'x.csr'), csrPem);
      const r = openssl(['req', '-in', 'x.csr', '-noout', '-verify', '-text'], dir);
      expect(r.status, r.stderr).toBe(0);
      expect(`${r.stdout}\n${r.stderr}`).toContain('verify OK');
      expect(r.stdout).toMatch(new RegExp(`Subject: CN\\s*=\\s*${host.replaceAll('.', '\\.')}`));
      expect(r.stdout).toContain(`DNS:${host}`);
      expect(r.stdout).toContain('ecdsa-with-SHA256');
      expect(r.stdout).toMatch(/prime256v1|P-256/);
    }
  });
});
