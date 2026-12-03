import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

// N1-2：防火墙放行的 SSH 端口不能默认 22；probe 探测全部端口且不默认 22。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-fw-ssh-'));
const ACTIVE = 'Status: active\n\nTo   Action   From\n--   ------   ----\n';
let caseNo = 0;

function makeFwCase(opts: {
  ufwStatus: string;
  sshdStub: string;
  systemctlStub?: string;
  env?: Record<string, string>;
  body: string;
}) {
  const dir = join(root, `fw-${caseNo++}`);
  const binDir = join(dir, 'bin');
  const stubDir = join(dir, 'stub');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(stubDir, { recursive: true });

  writeFileSync(join(stubDir, 'ufw.status'), opts.ufwStatus);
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
  writeFileSync(join(binDir, 'sshd'), `#!/bin/sh\n${opts.sshdStub}\n`);
  writeFileSync(join(binDir, 'systemctl'), `#!/bin/sh\n${opts.systemctlStub ?? 'exit 1'}\n`);
  chmodSync(join(binDir, 'ufw'), 0o755);
  chmodSync(join(binDir, 'sshd'), 0o755);
  chmodSync(join(binDir, 'systemctl'), 0o755);

  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
    `source '${join(pb, 'common', 'firewall', 'enable.sh')}'`,
    'fw_ensure_installed() { :; }',
    'vp_schedule_rollback() { echo "rollback $*" >>"$STUB_DIR/rollback.log"; }',
    'fw_enable() { printf "Status: active\\n" | cat - "$STUB_DIR/ufw.status" >"$STUB_DIR/s.new"; mv "$STUB_DIR/s.new" "$STUB_DIR/ufw.status"; }',
    opts.body,
  ].join('\n');

  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      STUB_DIR: stubDir,
      VP_STATE_DIR: join(dir, 'state'),
      WITH_OPEN_TCP_PORTS: '24680',
      ...opts.env,
    },
  });

  const log = (n: string) => {
    try {
      return readFileSync(join(stubDir, n), 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  return { status: r.status, out: r.stdout, err: r.stderr, log };
}

describe.skipIf(!hasBash)('common/firewall：SSH 端口不默认 22', () => {
  it('FACT_SSH_PORT 缺失 + sshd -T 有 1 个端口（2222）：只放行 2222，不放行 22', () => {
    const r = makeFwCase({
      ufwStatus: 'Status: inactive\n',
      sshdStub: 'printf "port 2222\\n"',
      body: 'step_apply && step_verify',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const allows = r.log('ufw.log').filter((l) => l.startsWith('ufw allow'));
    expect(allows).toEqual(['ufw allow 2222/tcp', 'ufw allow 24680/tcp']);
    expect(allows).not.toContain('ufw allow 22/tcp');
  });

  it('FACT_SSH_PORT 缺失 + sshd -T 有多个端口（2222、22000）：全部放行，缺任一个 check 失败且 verify 报 E_FW_RULE_MISSING', () => {
    const sshdStub = 'printf "port 2222\\nport 22000\\n"';
    const r = makeFwCase({
      ufwStatus: 'Status: inactive\n',
      sshdStub,
      body: 'step_apply && step_verify',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const allows = r.log('ufw.log').filter((l) => l.startsWith('ufw allow'));
    expect(allows.sort()).toEqual(
      ['ufw allow 2222/tcp', 'ufw allow 22000/tcp', 'ufw allow 24680/tcp'].sort(),
    );

    const partialStatus = `${ACTIVE}2222/tcp   ALLOW   Anywhere\n24680/tcp   ALLOW   Anywhere\n`;
    expect(makeFwCase({ ufwStatus: partialStatus, sshdStub, body: 'step_check' }).status).toBe(1);
    const ver = makeFwCase({ ufwStatus: partialStatus, sshdStub, body: 'step_verify' });
    expect(ver.status).toBe(1);
    expect(ver.out).toContain('::error::E_FW_RULE_MISSING::');
    expect(ver.out).toContain('22000/tcp');
  });

  it('FACT_SSH_PORT 与 sshd -T 有不同端口：并集放行且去重', () => {
    const r = makeFwCase({
      ufwStatus: 'Status: inactive\n',
      sshdStub: 'printf "port 2222\\n"',
      env: { FACT_SSH_PORT: '16498' },
      body: 'step_apply && step_verify',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const allows = r.log('ufw.log').filter((l) => l.startsWith('ufw allow'));
    expect(allows).toEqual(['ufw allow 2222/tcp', 'ufw allow 16498/tcp', 'ufw allow 24680/tcp']);
  });

  it('改端口后 FACT_SSH_PORTS 含陈旧旧端口（22），但 sshd -T 为新端口（16498）：不放行 22', () => {
    const r = makeFwCase({
      ufwStatus: 'Status: inactive\n',
      sshdStub: 'printf "port 16498\\n"',
      env: { FACT_SSH_PORT: '16498', FACT_SSH_PORTS: '22' },
      body: 'step_apply && step_verify',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const allows = r.log('ufw.log').filter((l) => l.startsWith('ufw allow'));
    expect(allows).toEqual(['ufw allow 16498/tcp', 'ufw allow 24680/tcp']);
    expect(allows).not.toContain('ufw allow 22/tcp');
  });

  it('ssh.socket 激活多个 Listen 端口：全部放行', () => {
    const r = makeFwCase({
      ufwStatus: 'Status: inactive\n',
      sshdStub: 'exit 1',
      systemctlStub:
        'case "$1" in is-active) exit 0 ;; show) printf "Listen=0.0.0.0:16498\\nListen=[::]:2222\\n" ;; esac',
      body: 'step_apply && step_verify',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const allows = r.log('ufw.log').filter((l) => l.startsWith('ufw allow'));
    expect(allows).toEqual(['ufw allow 2222/tcp', 'ufw allow 16498/tcp', 'ufw allow 24680/tcp']);
  });

  it('FACT_SSH_PORT 缺失 + sshd -T 无端口：check 为 1、apply 和 verify 均报 E_FW_NO_SSH_PORT 且不动 ufw', () => {
    const chk = makeFwCase({
      ufwStatus: `${ACTIVE}22/tcp   ALLOW   Anywhere\n24680/tcp   ALLOW   Anywhere\n`,
      sshdStub: 'exit 1',
      body: 'step_check',
    });
    expect(chk.status).toBe(1);

    const app = makeFwCase({
      ufwStatus: 'Status: inactive\n',
      sshdStub: 'printf "listenaddress 0.0.0.0\\n"',
      body: 'step_apply',
    });
    expect(app.status).toBe(1);
    expect(app.out).toContain('::error::E_FW_NO_SSH_PORT::');
    expect(app.log('ufw.log')).toEqual([]);
    expect(app.log('rollback.log')).toEqual([]);

    const ver = makeFwCase({
      ufwStatus: ACTIVE,
      sshdStub: 'exit 0',
      body: 'step_verify',
    });
    expect(ver.status).toBe(1);
    expect(ver.out).toContain('::error::E_FW_NO_SSH_PORT::');
  });
});

describe.skipIf(!hasBash || process.platform !== 'linux')(
  'common/probe/system：SSH 端口探测不默认 22',
  () => {
    function runProbe(
      sshdStub: string,
      systemctlStub = 'exit 1',
      env: Record<string, string> = {},
    ) {
      const dir = join(root, `probe-${caseNo++}`);
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, 'sshd'), `#!/bin/sh\n${sshdStub}\n`);
      writeFileSync(join(binDir, 'systemctl'), `#!/bin/sh\n${systemctlStub}\n`);
      writeFileSync(join(binDir, 'dpkg'), '#!/bin/sh\necho amd64\n');
      writeFileSync(join(binDir, 'systemd-detect-virt'), '#!/bin/sh\necho none\n');
      writeFileSync(join(binDir, 'pidof'), '#!/bin/sh\necho 1\n');
      chmodSync(join(binDir, 'sshd'), 0o755);
      chmodSync(join(binDir, 'systemctl'), 0o755);
      chmodSync(join(binDir, 'dpkg'), 0o755);
      chmodSync(join(binDir, 'systemd-detect-virt'), 0o755);
      chmodSync(join(binDir, 'pidof'), 0o755);

      const pb = playbooksDir();
      const script = [
        'set -eEu -o pipefail',
        `source '${join(pb, 'lib', 'common.sh')}'`,
        `source '${join(pb, 'common', 'probe', 'system.sh')}'`,
        'step_apply',
      ].join('\n');

      const r = spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          VP_STATE_DIR: join(dir, 'state'),
          IN_ALLOW_UNTESTED_OS: '1',
          ...env,
        },
      });
      return { status: r.status, out: r.stdout, err: r.stderr };
    }

    it('sshd -T 多个 port：输出最小端口 ssh_port 与完整排序 ssh_ports', () => {
      const r = runProbe('printf "port 22000\\nport 2222\\n"');
      expect(r.status, `${r.out}\n${r.err}`).toBe(0);
      expect(r.out).toContain('::fact::ssh_port=2222');
      expect(r.out).toContain('::fact::ssh_ports=2222,22000');
    });

    it('ssh.socket 激活多个 Listen 端口：全部采集', () => {
      const r = runProbe(
        'printf "port 22\\n"',
        'case "$1" in is-active) exit 0 ;; show) printf "Listen=0.0.0.0:16498\\nListen=[::]:2222\\n" ;; esac',
      );
      expect(r.status, `${r.out}\n${r.err}`).toBe(0);
      expect(r.out).toContain('::fact::ssh_port=2222');
      expect(r.out).toContain('::fact::ssh_ports=2222,16498');
    });

    it('探测不到且无 IN_SSH_PORT：发出警告且事实为空，绝不默认 22', () => {
      const r = runProbe('exit 1');
      expect(r.status, `${r.out}\n${r.err}`).toBe(0);
      expect(r.out).toContain('::warn::未能探测到 SSH 监听端口');
      expect(r.out).toContain('::fact::ssh_port=\n');
      expect(r.out).toContain('::fact::ssh_ports=\n');
      expect(r.out).not.toContain('::fact::ssh_port=22');
    });
  },
);
