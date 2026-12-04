import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

// 优化模块（common/optimize/bbr）：按内存分档写参数，容器 / 无 BBR 时跳过，配置内容幂等，
// 关 MPTCP 只在核内有这个键时才写（避免 sysctl --system 报错）。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-bbr-'));
let caseNo = 0;

interface CaseOpts {
  memMb?: number;
  container?: string;
  conntrack?: boolean;
  mptcp?: boolean;
}

function makeCase(opts: CaseOpts = {}) {
  const dir = join(root, `case-${caseNo++}`);
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const sysctlFile = join(dir, '90-vps-pilot-net.conf');

  // 假 /proc/meminfo（脚本读 BBR_MEMINFO）
  const meminfo = join(dir, 'meminfo');
  writeFileSync(meminfo, `MemTotal:       ${(opts.memMb ?? 1024) * 1024} kB\n`);

  const conntrackPath = join(dir, 'nf_conntrack_max');
  const mptcpPath = join(dir, 'mptcp_enabled');
  if (opts.conntrack !== false) writeFileSync(conntrackPath, '65536\n');
  if (opts.mptcp !== false) writeFileSync(mptcpPath, '1\n');

  writeFileSync(
    join(binDir, 'modprobe'),
    `#!/bin/sh
exit 0
`,
  );
  chmodSync(join(binDir, 'modprobe'), 0o755);
  // 内核支持 bbr：grep bbr /proc/sys/net/ipv4/tcp_available_congestion_control
  writeFileSync(
    join(binDir, 'grep'),
    `#!/bin/sh
case "$*" in
  *tcp_available_congestion_control*) echo "cubic bbr"; exit 0;;
esac
exec /usr/bin/grep "$@"
`,
  );
  chmodSync(join(binDir, 'grep'), 0o755);

  writeFileSync(
    join(binDir, 'sysctl'),
    `#!/bin/sh
case "$1" in
  -n)
    case "$2" in
      net.ipv4.tcp_congestion_control) echo bbr;;
      net.core.default_qdisc) echo fq;;
      net.core.somaxconn) echo 32768;;
      net.ipv4.tcp_slow_start_after_idle) echo 0;;
      net.ipv4.tcp_mtu_probing) echo 1;;
      net.ipv4.tcp_no_metrics_save) echo 1;;
      net.core.rmem_max) echo 67108864;;
      *) echo "";;
    esac;;
  --system)
    echo "sysctl --system" >>"\${CASE_DIR}/sysctl.log";;
esac
exit 0
`,
  );
  chmodSync(join(binDir, 'sysctl'), 0o755);

  return { dir, binDir, sysctlFile, meminfo, conntrackPath, mptcpPath };
}

function run(c: ReturnType<typeof makeCase>, body: string, extraEnv: Record<string, string> = {}) {
  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'common', 'optimize', 'bbr.sh')}'`,
    body,
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${c.binDir}:${process.env.PATH ?? ''}`,
      HOME: c.dir,
      CASE_DIR: c.dir,
      VP_STATE_DIR: join(c.dir, 'state'),
      VP_SYSCTL_FILE: c.sysctlFile,
      BBR_MEMINFO: c.meminfo,
      BBR_CONNTRACK_KEY: c.conntrackPath,
      BBR_MPTCP_KEY: c.mptcpPath,
      FACT_VIRT_CONTAINER: '0',
      ...extraEnv,
    },
  });
  return r;
}

describe('common/optimize/bbr', () => {
  it('按内存分档写缓冲区，并关闭 MPTCP', { skip: !hasBash }, () => {
    const c = makeCase({ memMb: 1024 });
    const r = run(c, 'bbr__content "$(bbr__tier)" >"$VP_SYSCTL_FILE"; cat "$VP_SYSCTL_FILE"');
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(c.sysctlFile, 'utf8');
    expect(text).toContain('net.ipv4.tcp_congestion_control = bbr');
    // 1GB 档
    expect(text).toContain('net.core.rmem_max = 33554432');
    expect(text).toContain('net.ipv4.tcp_rmem = 4096 131072 16777216');
    expect(text).toContain('net.netfilter.nf_conntrack_max = 65536');
    expect(text).toContain('net.mptcp.enabled = 0');
  });

  it('小内存档位更保守，大内存档位更高', { skip: !hasBash }, () => {
    const small = run(makeCase({ memMb: 512 }), 'bbr__tier').stdout.trim();
    const big = run(makeCase({ memMb: 8192 }), 'bbr__tier').stdout.trim();
    expect(small).toBe('16777216 8388608 262144 65536');
    expect(big).toBe('67108864 33554432 1048576 131072');
  });

  it('内核没有 MPTCP / conntrack 键时不写对应行', { skip: !hasBash }, () => {
    const c = makeCase({ conntrack: false, mptcp: false });
    const r = run(c, 'bbr__content "$(bbr__tier)"');
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain('mptcp');
    expect(r.stdout).not.toContain('nf_conntrack');
  });

  it('配置内容稳定（step_check 幂等）', { skip: !hasBash }, () => {
    const c = makeCase({ memMb: 2048 });
    run(c, 'bbr__content "$(bbr__tier)" >"$VP_SYSCTL_FILE"');
    const r = run(c, 'step_check && echo satisfied');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('satisfied');
  });

  it('已有配置内容不同则 step_check 不满足', { skip: !hasBash }, () => {
    const c = makeCase({ memMb: 2048 });
    writeFileSync(c.sysctlFile, 'net.core.default_qdisc = fq\n');
    const r = run(c, 'step_check && echo satisfied || echo missing');
    expect(r.stdout.trim()).toBe('missing');
  });

  it('容器虚拟化下跳过（不写文件）', { skip: !hasBash }, () => {
    const c = makeCase();
    const r = run(c, 'step_apply || true', { FACT_VIRT_CONTAINER: '1' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('跳过');
    expect(() => readFileSync(c.sysctlFile, 'utf8')).toThrow();
  });
});
