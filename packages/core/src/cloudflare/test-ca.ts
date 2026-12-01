import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 测试辅助：用 openssl 做一个临时 CA，给 CSR 签发带 SAN 的证书（模拟 Cloudflare Origin CA）。 */
export const hasOpenssl = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;

export function signCsr(csrPem: string, days: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'vp-ca-'));
  const run = (args: string[]) => {
    const r = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`openssl ${args[0]} 失败：${r.stderr}`);
  };
  writeFileSync(join(dir, 'x.csr'), csrPem);
  run(['ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', 'ca.key']);
  run([
    'req',
    '-new',
    '-x509',
    '-key',
    'ca.key',
    '-subj',
    '/CN=test-ca',
    '-days',
    '3650',
    '-out',
    'ca.crt',
  ]);
  run([
    'x509',
    '-req',
    '-in',
    'x.csr',
    '-CA',
    'ca.crt',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-days',
    String(days),
    '-copy_extensions',
    'copy',
    '-out',
    'out.crt',
  ]);
  return readFileSync(join(dir, 'out.crt'), 'utf8');
}
