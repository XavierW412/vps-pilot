import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

// single-3xui/reality-target 的四重复检里能在服务端做的三项：
// TLS 1.3 + H2、不是 Cloudflare 前置、不走国内 CDN（CNAME）。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-sni-'));
let caseNo = 0;

interface Stubs {
  tlsOk?: boolean;
  h2Ok?: boolean;
  headers?: string;
  cname?: string;
}

function makeCase(opts: Stubs = {}) {
  const dir = join(root, `case-${caseNo++}`);
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });

  writeFileSync(
    join(binDir, 'openssl'),
    `#!/bin/sh
echo "CONNECTED"
echo "Protocol  : ${opts.tlsOk === false ? 'TLSv1.2' : 'TLSv1.3'}"
${opts.h2Ok === false ? 'echo "ALPN protocol: http/1.1"' : 'echo "ALPN protocol: h2"'}
`,
  );
  chmodSync(join(binDir, 'openssl'), 0o755);

  // macOS 没有 GNU timeout，剧本里的 `timeout 15 openssl ...` 需要一个直通桩
  writeFileSync(join(binDir, 'timeout'), '#!/bin/sh\nshift\nexec "$@"\n');
  chmodSync(join(binDir, 'timeout'), 0o755);

  writeFileSync(join(dir, 'headers'), `${opts.headers ?? 'HTTP/2 200'}\n`);
  // curl 支持 -D - / -w 两种用法
  writeFileSync(
    join(binDir, 'curl'),
    `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "-D" ] || [ "$a" = "-D -" ]; then
    cat "$CASE_DIR/headers"
    exit 0
  fi
done
case "$*" in
  *%{http_code}*) printf '200';;
  *%{url_effective}*) printf 'https://target.example/';;
  *%{time_appconnect}*) printf '0.123456';;
esac
exit 0
`,
  );
  chmodSync(join(binDir, 'curl'), 0o755);

  writeFileSync(
    join(binDir, 'dig'),
    `#!/bin/sh
if [ -n ${JSON.stringify(opts.cname ?? '')} ]; then
  printf '%s\\n' ${JSON.stringify(opts.cname ?? '')}
fi
exit 0
`,
  );
  chmodSync(join(binDir, 'dig'), 0o755);

  return { dir, binDir };
}

function run(c: ReturnType<typeof makeCase>, target = 'target.example') {
  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'schemes', 'single-3xui', 'steps', 'reality-target.sh')}'`,
    'step_apply',
  ].join('\n');
  return spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${c.binDir}:${process.env.PATH ?? ''}`,
      HOME: c.dir,
      CASE_DIR: c.dir,
      VP_STATE_DIR: join(c.dir, 'state'),
      IN_REALITY_TARGET: target,
    },
  });
}

describe('single-3xui/reality-target', () => {
  it('合格的普通原站通过，并记录 CNAME 与握手时间', { skip: !hasBash }, () => {
    const r = run(makeCase({ cname: 'origin.bigco.net.' }));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('::fact::reality_target_cname=origin.bigco.net.');
    expect(r.stdout).toContain('::fact::reality_target_handshake_sec=0.123456');
  });

  it('不支持 TLS 1.3 时失败', { skip: !hasBash }, () => {
    const r = run(makeCase({ tlsOk: false }));
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('E_REALITY_TARGET_TLS13');
  });

  it('不支持 H2 时失败', { skip: !hasBash }, () => {
    const r = run(makeCase({ h2Ok: false }));
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('E_REALITY_TARGET_H2');
  });

  it('Cloudflare 前置（cf-ray）时失败', { skip: !hasBash }, () => {
    const r = run(makeCase({ headers: 'HTTP/2 200\ncf-ray: 8f00-HKG\nserver: cloudflare' }));
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('E_REALITY_TARGET_CDN');
  });

  it('走国内 CDN（CNAME 命中）时失败', { skip: !hasBash }, () => {
    const r = run(makeCase({ cname: 'x.kunlunca.com.' }));
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('E_REALITY_TARGET_CN_CDN');
  });

  it('非法域名直接拒绝', { skip: !hasBash }, () => {
    const r = run(makeCase({}), 'bad domain/../x');
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('E_REALITY_TARGET_INVALID');
  });
});
