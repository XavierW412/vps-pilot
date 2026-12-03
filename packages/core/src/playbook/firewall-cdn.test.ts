import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { loadScheme } from './loader.js';

// common/firewall 的 CDN 参数（cdnPorts / cdnCidrs）：ufw 是在 common/cdn-allow 之后才开启时，补上“只放行 Cloudflare 网段”的规则。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-fwcdn-'));
const binDir = join(root, 'bin');
mkdirSync(binDir, { recursive: true });
writeFileSync(
  join(binDir, 'ufw'),
  `#!/bin/sh
echo "ufw $*" >>"$STUB_DIR/ufw.log"
case "$1" in
  status) cat "$STUB_DIR/ufw.status" ;;
  allow)
    if [ "$2" = from ]; then echo "$7/tcp   ALLOW   $3" >>"$STUB_DIR/ufw.status"
    else echo "$2   ALLOW   Anywhere" >>"$STUB_DIR/ufw.status"; fi ;;
esac
exit 0
`,
);
chmodSync(join(binDir, 'ufw'), 0o755);
writeFileSync(join(binDir, 'sshd'), '#!/bin/sh\nexit 1\n');
writeFileSync(join(binDir, 'systemctl'), '#!/bin/sh\nexit 1\n');
chmodSync(join(binDir, 'sshd'), 0o755);
chmodSync(join(binDir, 'systemctl'), 0o755);

let caseNo = 0;
function run(status: string, body: string, env: Record<string, string> = {}) {
  const dir = join(root, `case-${caseNo++}`);
  const stubDir = join(dir, 'stub');
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(stubDir, 'ufw.status'), status);
  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
    `source '${join(pb, 'common', 'firewall', 'enable.sh')}'`,
    'fw_ensure_installed() { :; }',
    'vp_schedule_rollback() { :; }',
    'fw_enable() { printf "Status: active\\n" | cat - "$STUB_DIR/ufw.status" >"$STUB_DIR/s.new"; mv "$STUB_DIR/s.new" "$STUB_DIR/ufw.status"; }',
    body,
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      STUB_DIR: stubDir,
      VP_STATE_DIR: join(dir, 'state'),
      FACT_SSH_PORT: '22',
      WITH_OPEN_TCP_PORTS: '24680',
      ...env,
    },
  });
  const lines = (n: string) =>
    existsSync(join(stubDir, n))
      ? readFileSync(join(stubDir, n), 'utf8').split('\n').filter(Boolean)
      : [];
  return { status: r.status, out: r.stdout, err: r.stderr, lines, dir };
}

const INACTIVE = 'Status: inactive\n';
const CDN = { WITH_CDN_PORTS: '2053', WITH_CDN_CIDRS: '173.245.48.0/20,103.21.244.0/22' };
const BASE_OK = 'Status: active\n\n22/tcp   ALLOW   Anywhere\n24680/tcp   ALLOW   Anywhere\n';

describe.skipIf(!hasBash)('common/firewall：cdnPorts / cdnCidrs', () => {
  it('apply：开启 ufw 前逐段放行 Cloudflare 网段并记录；不对任意来源放行 CDN 端口', () => {
    const r = run(INACTIVE, 'step_apply; step_verify', CDN);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const allows = r.lines('ufw.log').filter((l) => l.startsWith('ufw allow from'));
    expect(allows).toEqual([
      'ufw allow from 173.245.48.0/20 to any port 2053 proto tcp',
      'ufw allow from 103.21.244.0/22 to any port 2053 proto tcp',
    ]);
    expect(readFileSync(join(r.dir, 'state', 'fw-cdn-rules'), 'utf8')).toBe(
      '2053 173.245.48.0/20\n2053 103.21.244.0/22\n',
    );
    expect(r.lines('ufw.log').some((l) => l.startsWith('ufw allow 2053'))).toBe(false);
  });

  it('check：基础端口都放行但缺 CDN 规则 -> 不满足；补齐后满足、重跑不重复记录', () => {
    expect(run(BASE_OK, 'step_check', CDN).status).toBe(1);
    const done = `${BASE_OK}2053/tcp   ALLOW   173.245.48.0/20\n2053/tcp   ALLOW   103.21.244.0/22\n`;
    expect(run(done, 'step_check', CDN).status).toBe(0);
    const again = run(done, 'step_apply', CDN);
    expect(again.status, `${again.out}\n${again.err}`).toBe(0);
    expect(existsSync(join(again.dir, 'state', 'fw-cdn-rules'))).toBe(false);
  });

  it('verify：缺 CDN 规则 -> E_FW_RULE_MISSING', () => {
    const r = run(BASE_OK, 'step_verify', CDN);
    expect(r.out).toContain('::error::E_FW_RULE_MISSING::');
    expect(r.out).toContain('Cloudflare');
  });

  it('不传 CDN 参数时行为不变', () => {
    expect(run(BASE_OK, 'step_check').status).toBe(0);
    const r = run(INACTIVE, 'step_apply');
    expect(r.lines('ufw.log').filter((l) => l.startsWith('ufw allow from'))).toEqual([]);
  });

  it('single-3xui 把 cdn-allow 输出的事实（缺失时为空）传给 firewall', () => {
    const fw = loadScheme('single-3xui').steps.find((s) => s.key === 'common/firewall/enable');
    expect(fw?.withRaw.cdnPorts).toBe('${facts.cdn_allow_ports?}');
    expect(fw?.withRaw.cdnCidrs).toBe('${facts.cdn_allow_cidrs?}');
  });
});
