import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-efp-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

let caseNo = 0;

function makeApplyCase(opts: {
  initialSysctl?: Record<string, string>;
  legacyFileExists?: boolean;
  container?: boolean;
  body: string;
}) {
  const dir = join(root, `apply-${caseNo++}`);
  const binDir = join(dir, 'bin');
  const sysctlDir = join(dir, 'sysctl.d');
  const vpsDir = join(dir, 'etc-vps-pilot');
  const unitDir = join(dir, 'systemd');
  const sysctlState = join(dir, 'sysctl-state');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(sysctlDir, { recursive: true });
  mkdirSync(vpsDir, { recursive: true });
  mkdirSync(unitDir, { recursive: true });
  mkdirSync(sysctlState, { recursive: true });

  const defaults: Record<string, string> = {
    'net.ipv4.tcp_timestamps': '1',
    'net.ipv4.tcp_window_scaling': '1',
    'net.core.rmem_max': '16777216',
    'net.ipv4.tcp_rmem': '4096\t131072\t16777216',
    ...opts.initialSysctl,
  };
  for (const [k, v] of Object.entries(defaults)) {
    writeFileSync(join(sysctlState, k), `${v}\n`);
  }

  const sysctlFile = join(sysctlDir, '95-vps-pilot-exit.conf');
  const legacyFile = join(sysctlDir, '90-vps-pilot-exit.conf');
  if (opts.legacyFileExists) {
    writeFileSync(legacyFile, 'net.ipv4.tcp_timestamps = 0\n');
  }

  const stub = (name: string, body: string) => {
    const p = join(binDir, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
  };

  stub(
    'sysctl',
    `if [ "$1" = "-n" ]; then
  cat "${sysctlState}/$2" 2>/dev/null || exit 1
  exit 0
fi
if [ "$1" = "-w" ]; then
  kv="$2"
  k="\${kv%%=*}"
  v="\${kv#*=}"
  printf '%s\\n' "$v" >"${sysctlState}/$k"
  exit 0
fi
exit 0`,
  );
  stub(
    'nft',
    `case "$1" in
  -c) exit 0 ;;
  list)
    [ -f "${dir}/nft-loaded" ] || exit 1
    cat <<'EOF'
table inet vps_pilot_exit {
  chain output {
    meta l4proto { tcp, udp } ip ttl 64 ip ttl set 128
    meta l4proto { tcp, udp } ip6 hoplimit 64 ip6 hoplimit set 128
  }
}
EOF
    exit 0 ;;
esac`,
  );
  stub(
    'systemctl',
    `case "$1" in
  enable) touch "${dir}/unit-enabled"; exit 0 ;;
  is-enabled) [ -f "${dir}/unit-enabled" ] && exit 0 || exit 1 ;;
  restart) touch "${dir}/nft-loaded"; exit 0 ;;
  daemon-reload) exit 0 ;;
esac
exit 0`,
  );
  stub('apt-get', 'exit 0');
  stub('dpkg-query', 'exit 0');

  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
    `source '${join(pb, 'common', 'exit-fingerprint', 'apply.sh')}'`,
    `EFP_SYSCTL_FILE='${sysctlFile}'`,
    `EFP_LEGACY_SYSCTL_FILE='${legacyFile}'`,
    `EFP_NFT_FILE='${join(vpsDir, 'exit-fingerprint.nft')}'`,
    `EFP_UNIT_FILE='${join(unitDir, 'vps-pilot-exit-fingerprint.service')}'`,
    'pkg_install() { return 0; }',
    opts.body,
  ].join('\n');

  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      VP_STATE_DIR: join(dir, 'state'),
      FACT_VIRT_CONTAINER: opts.container ? '1' : '0',
    },
  });
  return {
    status: r.status,
    out: r.stdout,
    err: r.stderr,
    sysctlFile,
    legacyFile,
    readKey: (k: string) => readFileSync(join(sysctlState, k), 'utf8').trim(),
  };
}

function makeResetCase(opts: {
  baselineSysctlTxt?: string;
  currentSysctl: Record<string, string>;
  body: string;
}) {
  const dir = join(root, `reset-${caseNo++}`);
  const binDir = join(dir, 'bin');
  const baseDir = join(dir, 'baseline');
  const unitDir = join(dir, 'systemd');
  const sysctlState = join(dir, 'sysctl-state');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(baseDir, { recursive: true });
  mkdirSync(unitDir, { recursive: true });
  mkdirSync(sysctlState, { recursive: true });

  if (opts.baselineSysctlTxt !== undefined) {
    writeFileSync(join(baseDir, 'sysctl.txt'), opts.baselineSysctlTxt);
  }
  for (const [k, v] of Object.entries(opts.currentSysctl)) {
    writeFileSync(join(sysctlState, k), `${v}\n`);
  }

  const stub = (name: string, body: string) => {
    const p = join(binDir, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
  };
  stub(
    'sysctl',
    `if [ "$1" = "-n" ]; then
  cat "${sysctlState}/$2" 2>/dev/null || exit 1
  exit 0
fi
if [ "$1" = "-w" ]; then
  kv="$2"
  k="\${kv%%=*}"
  v="\${kv#*=}"
  [ "\${STUB_SYSCTL_FAIL:-0}" = "1" ] && exit 1
  printf '%s\\n' "$v" >"${sysctlState}/$k"
  exit 0
fi
exit 0`,
  );
  stub('systemctl', 'exit 1');
  stub('nft', 'exit 1');
  stub('iptables', 'exit 0');

  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
    `source '${join(pb, 'schemes', 'reset', 'steps', 'reset.sh')}'`,
    `BASELINE_DIR='${baseDir}'`,
    `RESET_UNIT_DIR='${unitDir}'`,
    `RESET_HY2_DIR='${join(dir, 'hy2')}'`,
    `RESET_CDN_DIR='${join(dir, 'cdn')}'`,
    `RESET_XUI_BIN='${join(binDir, 'x-ui')}'`,
    `RESET_FW_RULES_KEEP='${join(dir, 'fw-rules.txt')}'`,
    'OUR_FILES=()',
    'reset__xui_present() { return 1; }',
    opts.body,
  ].join('\n');

  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      VP_STATE_DIR: join(dir, 'state'),
    },
  });
  return {
    status: r.status,
    out: r.stdout,
    err: r.stderr,
    readKey: (k: string) => readFileSync(join(sysctlState, k), 'utf8').trim(),
  };
}

describe.skipIf(!hasBash)('common/exit-fingerprint (N5-1 窗口缩放 wscale=8)', () => {
  it('写入 95-vps-pilot-exit.conf（4 个键）、清理旧 90- 文件并输出 wscale=8 事实', () => {
    const r = makeApplyCase({
      legacyFileExists: true,
      body: 'step_apply && step_verify && step_check',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(existsSync(r.legacyFile)).toBe(false);
    const conf = readFileSync(r.sysctlFile, 'utf8');
    expect(conf).toContain('net.ipv4.tcp_timestamps = 0');
    expect(conf).toContain('net.ipv4.tcp_window_scaling = 1');
    expect(conf).toContain('net.core.rmem_max = 16776960');
    expect(conf).toContain('net.ipv4.tcp_rmem = 4096 131072 16776960');
    expect(r.readKey('net.core.rmem_max')).toBe('16776960');
    expect(r.readKey('net.ipv4.tcp_rmem')).toBe('4096 131072 16776960');
    expect(r.out).toContain('::fact::exit_fingerprint_wscale=8');
  });

  it('旧版 90-vps-pilot-exit.conf 仍在或 tcp_rmem 为旧值时 step_check 返回非 0（触发迁移）', () => {
    const r1 = makeApplyCase({
      legacyFileExists: true,
      body: 'step_apply; touch "$EFP_LEGACY_SYSCTL_FILE"; step_check',
    });
    expect(r1.status).not.toBe(0);

    const r2 = makeApplyCase({
      body: 'step_apply; sysctl -w "net.ipv4.tcp_rmem=4096 131072 16777216"; step_check',
    });
    expect(r2.status).not.toBe(0);
  });

  it('sysctl -n 返回 tab 分隔的 tcp_rmem 时仍能正确判为生效', () => {
    const r = makeApplyCase({
      body: 'step_apply && sysctl -w "net.ipv4.tcp_rmem=4096\t131072\t16776960" && step_verify && step_check',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
  });

  it('容器虚拟化（FACT_VIRT_CONTAINER=1）时跳过（not_applicable）', () => {
    const r = makeApplyCase({
      container: true,
      body: 'step_apply',
    });
    expect(r.status).toBe(0);
    expect(r.out).toContain('::result::not_applicable');
    expect(existsSync(r.sysctlFile)).toBe(false);
  });
});

describe.skipIf(!hasBash)('reset 还原出口指纹 4 个 sysctl 键', () => {
  it('按基线 sysctl.txt 还原 4 个键（含 tab 分隔的 tcp_rmem）并通过 step_verify', () => {
    const r = makeResetCase({
      baselineSysctlTxt: [
        'net.ipv4.tcp_timestamps = 1',
        'net.ipv4.tcp_window_scaling = 1',
        'net.core.rmem_max = 212992',
        'net.ipv4.tcp_rmem = 4096\t131072\t6291456',
      ].join('\n'),
      currentSysctl: {
        'net.ipv4.tcp_timestamps': '0',
        'net.ipv4.tcp_window_scaling': '1',
        'net.core.rmem_max': '16776960',
        'net.ipv4.tcp_rmem': '4096 131072 16776960',
      },
      body: 'reset__exit_fingerprint && step_verify',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(r.readKey('net.ipv4.tcp_timestamps')).toBe('1');
    expect(r.readKey('net.core.rmem_max')).toBe('212992');
    expect(r.readKey('net.ipv4.tcp_rmem')).toBe('4096 131072 6291456');
  });

  it('基线中缺少某键时不误报 step_verify 失败', () => {
    const r = makeResetCase({
      baselineSysctlTxt: 'net.core.rmem_max = 212992\n',
      currentSysctl: {
        'net.ipv4.tcp_timestamps': '0',
        'net.ipv4.tcp_window_scaling': '1',
        'net.core.rmem_max': '16776960',
        'net.ipv4.tcp_rmem': '4096 131072 16776960',
      },
      body: 'reset__exit_fingerprint && step_verify',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
  });

  it('某键未能恢复为基线值时 step_verify 报错失败', () => {
    const r = makeResetCase({
      baselineSysctlTxt: 'net.core.rmem_max = 212992\n',
      currentSysctl: {
        'net.core.rmem_max': '16776960',
      },
      body: 'STUB_SYSCTL_FAIL=1 reset__exit_fingerprint; step_verify',
    });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RESET_FILES');
  });
});
