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

const root = mkdtempSync(join(tmpdir(), 'vp-hy2hop-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

let caseNo = 0;

function makeHopCase(opts: {
  hopRange?: string;
  enabled?: string;
  allowDirect?: string;
  ufwActive?: boolean;
  nftCheckFail?: boolean;
  ipv6?: string;
  preExistingNft?: string;
  body: string;
}) {
  const dir = join(root, `hop-${caseNo++}`);
  const binDir = join(dir, 'bin');
  const etcDir = join(dir, 'etc-vps-pilot');
  const unitDir = join(dir, 'systemd');
  const stateDir = join(dir, 'state');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(etcDir, { recursive: true });
  mkdirSync(unitDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const nftFile = join(etcDir, 'hy2-hop.nft');
  const unitFile = join(unitDir, 'vps-pilot-hy2-hop.service');
  if (opts.preExistingNft !== undefined) {
    writeFileSync(nftFile, opts.preExistingNft);
  }

  const stub = (name: string, body: string) => {
    const p = join(binDir, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
  };
  stub(
    'nft',
    `case "$1" in
  -c)
    [ "${opts.nftCheckFail ? '1' : '0'}" = "1" ] && { echo "syntax error" >&2; exit 1; }
    exit 0 ;;
  list)
    [ -f "${dir}/nft-loaded" ] || exit 1
    cat "${nftFile}"
    exit 0 ;;
  delete)
    rm -f "${dir}/nft-loaded"
    exit 0 ;;
esac`,
  );
  stub(
    'systemctl',
    `case "$1" in
  enable) touch "${dir}/unit-enabled"; exit 0 ;;
  is-enabled) [ -f "${dir}/unit-enabled" ] && exit 0 || exit 1 ;;
  restart) touch "${dir}/nft-loaded"; exit 0 ;;
  disable) rm -f "${dir}/unit-enabled" "${dir}/nft-loaded"; exit 0 ;;
  daemon-reload) exit 0 ;;
esac
exit 0`,
  );
  stub(
    'ufw',
    `if [ "$1" = "status" ]; then
  if [ "${opts.ufwActive ? '1' : '0'}" = "1" ]; then
    echo "Status: active"
    cat "${dir}/ufw-rules" 2>/dev/null || true
    exit 0
  fi
  echo "Status: inactive"
  exit 0
fi
if [ "$1" = "allow" ]; then
  echo "$2 ALLOW IN Anywhere" >>"${dir}/ufw-rules"
  exit 0
fi
if [ "$1" = "--force" ] && [ "$2" = "delete" ] && [ "$3" = "allow" ]; then
  grep -v -F "$4" "${dir}/ufw-rules" >"${dir}/ufw-rules.tmp" 2>/dev/null || true
  mv "${dir}/ufw-rules.tmp" "${dir}/ufw-rules" 2>/dev/null || true
  exit 0
fi
exit 0`,
  );

  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
    `source '${join(pb, 'schemes', 'single-3xui', 'steps', 'hy2-port-hopping.sh')}'`,
    `HY2_HOP_DIR='${etcDir}'`,
    `HY2_HOP_NFT='${nftFile}'`,
    `HY2_HOP_UNIT='${unitFile}'`,
    'pkg_install() { return 0; }',
    opts.body,
  ].join('\n');

  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      VP_STATE_DIR: stateDir,
      WITH_INBOUND_PORT: '24000',
      WITH_HOP_RANGE: opts.hopRange ?? '30000-30999',
      WITH_ENABLED: opts.enabled ?? 'true',
      WITH_ALLOW_DIRECT: opts.allowDirect ?? 'true',
      ...(opts.ipv6 ? { WITH_IPV6: opts.ipv6 } : {}),
    },
  });
  return { status: r.status, out: r.stdout, err: r.stderr, nftFile, unitFile, stateDir, dir };
}

describe.skipIf(!hasBash)('hy2-port-hopping.sh 与 relay-forward / reset 兼容 (N5-2)', () => {
  it('生成 inet vps_pilot_hy2_hop 规则、放行 ufw UDP 段并通过 verify 与 check', () => {
    const r = makeHopCase({
      ufwActive: true,
      body: 'step_apply && step_verify && step_check',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const nft = readFileSync(r.nftFile, 'utf8');
    expect(nft).toContain('table inet vps_pilot_hy2_hop');
    expect(nft).toContain('meta nfproto ipv4 udp dport 30000-30999 redirect to :24000');
    expect(readFileSync(join(r.stateDir, 'fw-inbound-udp-range'), 'utf8').trim()).toBe(
      '30000-30999',
    );
    expect(r.out).toContain('::fact::hy2_hop_range=30000-30999');
  });

  it('开启 IPv6（WITH_IPV6=true）时规则同时包含 ipv4 与 ipv6 的 redirect；默认不含 ipv6', () => {
    const on = makeHopCase({ ipv6: 'true', body: 'step_apply && step_verify && step_check' });
    expect(on.status, `${on.out}\n${on.err}`).toBe(0);
    const nftOn = readFileSync(on.nftFile, 'utf8');
    expect(nftOn).toContain('meta nfproto ipv4 udp dport 30000-30999 redirect to :24000');
    expect(nftOn).toContain('meta nfproto ipv6 udp dport 30000-30999 redirect to :24000');

    const off = makeHopCase({ body: 'step_apply && step_verify && step_check' });
    expect(off.status, `${off.out}\n${off.err}`).toBe(0);
    expect(readFileSync(off.nftFile, 'utf8')).not.toContain('nfproto ipv6');
  });

  it('scheme.yaml 的三处 hy2-port-hopping 都把 features.ipv6 传给步骤', () => {
    for (const f of ['single-3xui', 'relay-landing']) {
      const text = readFileSync(join(playbooksDir(), 'schemes', f, 'scheme.yaml'), 'utf8');
      const blocks = text
        .split(/(?=\n\s*- (?:step|use): )/)
        .filter((b) => b.includes('hy2-port-hopping'));
      expect(blocks.length).toBeGreaterThan(0);
      for (const b of blocks) expect(b).toContain('ipv6: ${features.ipv6}');
    }
  });

  it('nft -c 校验失败时保留原有 hy2-hop.nft 不破坏现网', () => {
    const r = makeHopCase({
      nftCheckFail: true,
      preExistingNft: '# old-rules\n',
      body: 'step_apply',
    });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_HY2_HOP_NFT');
    expect(readFileSync(r.nftFile, 'utf8')).toBe('# old-rules\n');
  });

  it('allowDirect=false 时清理旧表并跳过（not_applicable）', () => {
    const r = makeHopCase({
      allowDirect: 'false',
      preExistingNft: '# stale\n',
      body: 'step_apply && step_check',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(r.out).toContain('::result::not_applicable');
    expect(existsSync(r.nftFile)).toBe(false);
  });

  it('relay-forward.sh 兼容 3 列与 4 列清单，仅在 prerouting 生成范围 DNAT，masquerade 保持单端口', () => {
    const pb = playbooksDir();
    const dir = join(root, `relay-${caseNo++}`);
    mkdirSync(dir, { recursive: true });
    const script = [
      'set -eEu -o pipefail',
      `source '${join(pb, 'lib', 'common.sh')}'`,
      `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
      `source '${join(pb, 'schemes', 'relay-landing', 'steps', 'relay-forward.sh')}'`,
      `RELAY_DIR='${dir}'`,
      'WITH_LISTEN_PORT=25001',
      'WITH_LANDING_ADDRESS=10.0.0.2',
      'WITH_LANDING_PORT=24000',
      'WITH_EXITS="25001 10.0.0.2 24000 30000-30999;25002 10.0.0.3 24000 -;25003 10.0.0.4 24001"',
      'relay__exits_compute 10.0.0.2',
      'relay__ruleset 10.0.0.2 "$RELAY_EXITS_CONTENT"',
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain(
      'fib daddr type local udp dport 30000-30999 dnat ip to 10.0.0.2:24000',
    );
    expect(r.stdout).not.toContain('10.0.0.3:24000\n    fib daddr type local udp dport');
    expect(r.stdout).toContain(
      'ip daddr 10.0.0.2 meta l4proto { tcp, udp } th dport 24000 masquerade',
    );
  });

  it('reset.sh 清理 fw-inbound-udp-range 记录并在 ufw 残留时于 step_verify 报错', () => {
    const pb = playbooksDir();
    const dir = join(root, `reset-${caseNo++}`);
    const binDir = join(dir, 'bin');
    const stateDir = join(dir, 'state');
    const baseDir = join(dir, 'baseline');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(join(stateDir, 'fw-inbound-udp-range'), '30000-30999\n');
    writeFileSync(join(dir, 'ufw-rules'), '30000:30999/udp ALLOW IN Anywhere\n');
    writeFileSync(
      join(binDir, 'ufw'),
      `#!/bin/sh
if [ "$1" = "status" ]; then
  echo "Status: active"
  cat "${dir}/ufw-rules"
  exit 0
fi
if [ "$1" = "--force" ] && [ "$2" = "delete" ] && [ "$3" = "allow" ]; then
  grep -v -F "$4" "${dir}/ufw-rules" >"${dir}/ufw-rules.tmp" || true
  mv "${dir}/ufw-rules.tmp" "${dir}/ufw-rules"
  exit 0
fi
exit 0`,
    );
    chmodSync(join(binDir, 'ufw'), 0o755);
    for (const n of ['systemctl', 'nft', 'iptables', 'sysctl']) {
      writeFileSync(join(binDir, n), '#!/bin/sh\nexit 1\n');
      chmodSync(join(binDir, n), 0o755);
    }

    const script = [
      'set -eEu -o pipefail',
      `source '${join(pb, 'lib', 'common.sh')}'`,
      `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
      `source '${join(pb, 'schemes', 'reset', 'steps', 'reset.sh')}'`,
      `BASELINE_DIR='${baseDir}'`,
      `RESET_UNIT_DIR='${join(dir, 'systemd')}'`,
      `RESET_HY2_DIR='${join(dir, 'hy2')}'`,
      `RESET_CDN_DIR='${join(dir, 'cdn')}'`,
      `RESET_XUI_BIN='${join(binDir, 'x-ui')}'`,
      `RESET_FW_RULES_KEEP='${join(dir, 'fw-rules.txt')}'`,
      'OUR_FILES=()',
      'reset__xui_present() { return 1; }',
      'reset__fw_inbound_udp_range && reset__fw_rules_keep && step_verify',
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: `${binDir}:${process.env.PATH ?? ''}`, VP_STATE_DIR: stateDir },
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(readFileSync(join(dir, 'ufw-rules'), 'utf8')).toBe('');
  });
});
