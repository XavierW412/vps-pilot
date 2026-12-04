import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { createProbeTarget } from '../daemon/inspect.js';
import { judgeGroup } from '../daemon/judge.js';
import { buildClientExits, renderOutputsReadme } from '../export/client.js';
import { compatNotesFor } from '../export/compat.js';

const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-ipv6-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

let caseNo = 0;

function runNetworkProbe(opts: { hasV6Route: boolean; api6Out: string }) {
  const dir = join(root, `net-${caseNo++}`);
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const stub = (name: string, body: string) => {
    const p = join(binDir, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
  };
  stub(
    'ip',
    `if [ "$1" = "-4" ]; then
  echo "default via 192.0.2.1 dev eth0"
  exit 0
fi
if [ "$1" = "-6" ]; then
  [ "${opts.hasV6Route ? '1' : '0'}" = "1" ] && echo "default via fe80::1 dev eth0"
  exit 0
fi
exit 0`,
  );
  stub(
    'curl',
    `case "$*" in
  *api6.ipify.org*) printf '%s\\n' '${opts.api6Out}'; exit 0 ;;
  *api4.ipify.org*) echo "203.0.113.1"; exit 0 ;;
  *cloudflare.com*) echo "Date: Thu, 03 Dec 2026 00:00:00 GMT"; exit 0 ;;
  *github.com*) exit 0 ;;
esac
exit 0`,
  );

  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'common', 'probe', 'network.sh')}'`,
    'step_apply',
  ].join('\n');
  return spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { PATH: `${binDir}:${process.env.PATH ?? ''}`, VP_STATE_DIR: join(dir, 'state') },
  });
}

describe.skipIf(!hasBash)('N5-3 IPv6 探测与落地放行规则', () => {
  it('network.sh 探测到合法全局单播 IPv6 时输出 has_ipv6=1 与 public_ipv6', () => {
    const r = runNetworkProbe({ hasV6Route: true, api6Out: '2001:db8:1::10' });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('::fact::has_ipv6=1');
    expect(r.stdout).toContain('::fact::public_ipv6=2001:db8:1::10');
  });

  it('network.sh 过滤链路本地 / ULA / 回环地址（fe80:: / fd00:: / ::1）', () => {
    for (const bad of ['fe80::1', 'fd00:1234::1', 'fc00::1', '::1', 'ff02::1']) {
      const r = runNetworkProbe({ hasV6Route: true, api6Out: bad });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('::fact::has_ipv6=0');
      expect(r.stdout).toContain('::fact::public_ipv6=');
      expect(r.stdout).not.toContain(`::fact::public_ipv6=${bad}`);
    }
  });

  it('landing-allow-relay.sh 传入 WITH_ALLOW_IPV6_PORTS 时仅在 drop 前放行对应端口的 IPv6', () => {
    const pb = playbooksDir();
    const dir = join(root, `allow-${caseNo++}`);
    const binDir = join(dir, 'bin');
    const allowDir = join(dir, 'etc');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(allowDir, { recursive: true });
    const nftFile = join(allowDir, 'landing-allow.nft');
    const unitFile = join(dir, 'landing-allow.service');

    const stub = (name: string, body: string) => {
      const p = join(binDir, name);
      writeFileSync(p, `#!/bin/sh\n${body}\n`);
      chmodSync(p, 0o755);
    };
    stub(
      'nft',
      `case "$1" in
  -c) exit 0 ;;
  list) cat "${nftFile}"; exit 0 ;;
esac`,
    );
    stub('systemctl', 'exit 0');

    const script = [
      'set -eEu -o pipefail',
      `source '${join(pb, 'lib', 'common.sh')}'`,
      `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
      `source '${join(pb, 'schemes', 'relay-landing', 'steps', 'landing-allow-relay.sh')}'`,
      `ALLOW_DIR='${allowDir}'`,
      `ALLOW_NFT='${nftFile}'`,
      `ALLOW_UNIT='${unitFile}'`,
      'pkg_install() { return 0; }',
      'step_apply && step_verify && step_check',
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        VP_STATE_DIR: join(dir, 'state'),
        WITH_RELAY_ADDRESS: '198.51.100.1',
        WITH_LANDING_ADDRESS: '203.0.113.2',
        WITH_PORTS: '24000,24001',
        WITH_ALLOW_IPV6_PORTS: '24000',
        WITH_ALLOW_DIRECT: 'false',
      },
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    const nft = readFileSync(nftFile, 'utf8');
    const v6AcceptIdx = nft.indexOf(
      'meta nfproto ipv6 meta l4proto { tcp, udp } th dport { 24000 } accept',
    );
    const dropIdx = nft.indexOf('meta l4proto { tcp, udp } th dport { 24000, 24001 } drop');
    expect(v6AcceptIdx).toBeGreaterThan(-1);
    expect(dropIdx).toBeGreaterThan(v6AcceptIdx);
  });
});

describe('N5-3 IPv6 客户端导出与 Daemon 防误报', () => {
  it('buildClientExits 导出 IPv6 备用入口（方括号链接 + 裸地址出站 + 兼容提示）', () => {
    const exits = buildClientExits([
      {
        id: 'main',
        name: 'jp',
        reality: {
          name: 'r',
          server: '203.0.113.1',
          port: 24000,
          uuid: '11111111-1111-4111-8111-111111111111',
          sni: 'www.microsoft.com',
          publicKey: 'abc',
          shortId: '1234',
          fingerprint: 'chrome',
        },
        ipv6: {
          reality: {
            name: 'r6',
            server: '2001:db8::1',
            port: 24000,
            uuid: '11111111-1111-4111-8111-111111111111',
            sni: 'www.microsoft.com',
            publicKey: 'abc',
            shortId: '1234',
            fingerprint: 'chrome',
          },
        },
      },
    ]);
    const entries = exits[0]?.entries ?? [];
    expect(entries).toHaveLength(2);
    expect(entries[1]?.backup).toBe(true);
    expect(entries[1]?.shareLink).toContain('@[2001:db8::1]:24000?');
    expect(entries[1]?.mihomo.server).toBe('2001:db8::1');
    expect(entries[1]?.singBox?.server).toBe('2001:db8::1');

    const readme = renderOutputsReadme(exits, ['mihomo.yaml', 'sing-box.json', 'README.md']);
    expect(readme).toContain('（IPv6 备用入口）');
    expect(compatNotesFor(exits, 'mihomo').join('\n')).toContain('IPv6');
  });

  const v6Target = {
    id: 'g|reality|2001:db8::1:24000',
    group: 'g',
    groupName: 'jp',
    kind: 'reality' as const,
    label: 'Reality',
    host: '2001:db8::1',
    port: 24000,
    sni: 'www.microsoft.com',
  };
  const v4Target = { ...v6Target, id: 'g|reality|203.0.113.1:24000', host: '203.0.113.1' };

  it.each(['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'])(
    'daemon：IPv6 目标 TCP 报 %s（本机无 IPv6 路由）→ skipped，不计失败',
    async (code) => {
      const probe = createProbeTarget(async () => code);
      const r = await probe(v6Target, 1000);
      expect(r.kind).toBe('skipped');
      expect(r.detail).toContain('IPv6');
    },
  );

  it('daemon：IPv4 目标报 ENETUNREACH 仍判失败；IPv6 目标 ECONNREFUSED 仍判 refused', async () => {
    const v4 = await createProbeTarget(async () => 'ENETUNREACH')(v4Target, 1000);
    expect(v4.kind).toBe('error');
    const v6 = await createProbeTarget(async () => 'ECONNREFUSED')(v6Target, 1000);
    expect(v6.kind).toBe('refused');
  });

  it('daemon：IPv4 正常 + IPv6 skipped 时组状态仍为 ok', () => {
    const j = judgeGroup([
      {
        id: 'v4',
        kind: 'reality',
        history: [{ at: '2026-01-01T00:00:00Z', kind: 'ok', detail: 'ok' }],
      },
      {
        id: 'v6',
        kind: 'reality',
        history: [{ at: '2026-01-01T00:00:00Z', kind: 'skipped', detail: '本机无 IPv6 网络路由' }],
      },
    ]);
    expect(j.status).toBe('ok');
  });
});
