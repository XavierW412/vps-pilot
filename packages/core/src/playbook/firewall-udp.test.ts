import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { loadScheme } from '../playbook/loader.js';

// common/firewall/enable.sh 的 UDP 端口（openUdpPorts）：check / apply / verify 都覆盖 UDP。
// 假 ufw 把规则记在 STUB_DIR/ufw.status；需要 bash，Windows 跳过。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-fw-'));
const binDir = join(root, 'bin');
mkdirSync(binDir, { recursive: true });
writeFileSync(
  join(binDir, 'ufw'),
  `#!/bin/sh
echo "ufw $*" >>"$STUB_DIR/ufw.log"
case "$1" in
  status) cat "$STUB_DIR/ufw.status" ;;
  allow) echo "$2   ALLOW   Anywhere" >>"$STUB_DIR/ufw.status" ;;
esac
exit 0
`,
);
chmodSync(join(binDir, 'ufw'), 0o755);
writeFileSync(join(binDir, 'sshd'), '#!/bin/sh\nexit 1\n');
writeFileSync(join(binDir, 'systemctl'), '#!/bin/sh\nexit 1\n');
chmodSync(join(binDir, 'sshd'), 0o755);
chmodSync(join(binDir, 'systemctl'), 0o755);

const ACTIVE = 'Status: active\n\nTo   Action   From\n--   ------   ----\n';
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
    'vp_schedule_rollback() { echo "rollback $*" >>"$STUB_DIR/rollback.log"; }',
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
  const log = (n: string) => {
    try {
      return readFileSync(join(stubDir, n), 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  return { status: r.status, out: r.stdout, err: r.stderr, log, dir };
}

const TCP_OK = `${ACTIVE}22/tcp   ALLOW   Anywhere\n24680/tcp   ALLOW   Anywhere\n`;
const UDP = { WITH_OPEN_UDP_PORTS: '24680' };

describe.skipIf(!hasBash)('common/firewall：openUdpPorts', () => {
  it('check：TCP 都放行但 UDP 没放行 -> 不满足；UDP 也放行 -> 满足', () => {
    expect(run(TCP_OK, 'step_check', UDP).status).toBe(1);
    expect(run(`${TCP_OK}24680/udp   ALLOW   Anywhere\n`, 'step_check', UDP).status).toBe(0);
  });

  it('check：不传 openUdpPorts 时行为不变（只看 TCP）', () => {
    expect(run(TCP_OK, 'step_check').status).toBe(0);
    expect(run(TCP_OK, 'step_check', { WITH_OPEN_UDP_PORTS: '' }).status).toBe(0);
  });

  it('apply：放行 SSH、TCP 端口和 UDP 端口（去重、忽略空白）；ufw 未开启时安排回滚并开启', () => {
    const r = run('Status: inactive\n', 'step_apply', {
      WITH_OPEN_UDP_PORTS: ' 24680, 443 ,24680',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const allows = r.log('ufw.log').filter((l) => l.startsWith('ufw allow'));
    expect(allows).toEqual([
      'ufw allow 22/tcp',
      'ufw allow 24680/tcp',
      'ufw allow 443/udp',
      'ufw allow 24680/udp',
    ]);
    expect(r.log('rollback.log')).toHaveLength(1);
    expect(readFileSync(join(r.dir, 'state', 'firewall-enabled-by-us'), 'utf8')).toBe('');
  });

  it('apply：不传 openUdpPorts 时不放行任何 UDP', () => {
    const r = run('Status: inactive\n', 'step_apply');
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(r.log('ufw.log').filter((l) => l.includes('/udp'))).toEqual([]);
  });

  it('apply：非法 UDP 端口 -> E_FW_BAD_PORT', () => {
    const r = run(ACTIVE, 'step_apply', { WITH_OPEN_UDP_PORTS: '70000' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_FW_BAD_PORT::');
  });

  it('verify：UDP 没放行 -> E_FW_RULE_MISSING；放行后通过', () => {
    const bad = run(TCP_OK, 'step_verify', UDP);
    expect(bad.status).toBe(1);
    expect(bad.out).toContain('::error::E_FW_RULE_MISSING::');
    expect(bad.out).toContain('24680/udp');
    const ok = run(`${TCP_OK}24680/udp   ALLOW   Anywhere\n`, 'step_verify', UDP);
    expect(ok.status, `${ok.out}\n${ok.err}`).toBe(0);
    expect(ok.out).toContain('::fact::firewall=ufw');
  });

  it('single-3xui 把 inboundPort 同时传给 openTcpPorts 和 openUdpPorts；模块声明了该参数', () => {
    const scheme = loadScheme('single-3xui');
    const fw = scheme.steps.find((s) => s.key === 'common/firewall/enable');
    expect(fw?.withRaw.openTcpPorts).toBe('${inputs.inboundPort}');
    expect(fw?.withRaw.openUdpPorts).toBe('${inputs.inboundPort}');
  });
});
