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
import { parse } from 'yaml';
import { playbooksDir } from '../app.js';

// common/cdn-allow 与 reset 撤销的本机测试：nft / systemctl / ufw 都是假命令，状态在 STUB_DIR 里。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-cdnallow-'));
const binDir = join(root, 'bin');
mkdirSync(binDir, { recursive: true });
function stub(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

// 假 nft：-c 通过；list table 输出“已加载”的规则（systemctl restart 时从规则文件复制）；delete table 清空
stub(
  'nft',
  `echo "nft $*" >>"$STUB_DIR/nft.log"
case "$1" in
  -c) exit 0 ;;
  list) [ -f "$STUB_DIR/loaded" ] && cat "$STUB_DIR/loaded" || exit 1 ;;
  delete) rm -f "$STUB_DIR/loaded" ;;
esac
exit 0`,
);
stub(
  'systemctl',
  `echo "systemctl $*" >>"$STUB_DIR/systemctl.log"
case "$1" in
  restart) cp "$CDN_NFT_FILE" "$STUB_DIR/loaded" ;;
  enable) : >"$STUB_DIR/enabled" ;;
  is-enabled) [ -f "$STUB_DIR/enabled" ] || exit 1 ;;
esac
exit 0`,
);
stub(
  'ufw',
  `echo "ufw $*" >>"$STUB_DIR/ufw.log"
case "$1" in
  status) cat "$STUB_DIR/ufw.status" 2>/dev/null ;;
  allow)
    # allow from <cidr> to any port <p> proto tcp
    echo "$7/tcp   ALLOW   $3" >>"$STUB_DIR/ufw.status" ;;
  --force)
    if [ "$2" = delete ]; then
      cidr="$5"; port="$9"
      grep -v "^$port/tcp .*ALLOW   $cidr\\$" "$STUB_DIR/ufw.status" >"$STUB_DIR/ufw.status.new" || true
      mv "$STUB_DIR/ufw.status.new" "$STUB_DIR/ufw.status"
    fi ;;
esac
exit 0`,
);
stub('dpkg-query', 'exit 0');

const UFW_ACTIVE = 'Status: active\n\nTo   Action   From\n--   ------   ----\n';
const CIDRS = '173.245.48.0/20,103.21.244.0/22,131.0.72.0/22';
let caseNo = 0;

function makeCase(ufw: string | null = UFW_ACTIVE) {
  const dir = join(root, `case-${caseNo++}`);
  const stubDir = join(dir, 'stub');
  mkdirSync(stubDir, { recursive: true });
  if (ufw !== null) writeFileSync(join(stubDir, 'ufw.status'), ufw);
  const nftFile = join(dir, 'cdn-allow.nft');
  const state = join(dir, 'state');
  function run(body: string, env: Record<string, string> = {}) {
    const pb = playbooksDir();
    const script = [
      'set -eEu -o pipefail',
      `source '${join(pb, 'lib', 'common.sh')}'`,
      `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
      `source '${join(pb, 'common', 'cdn-allow', 'apply.sh')}'`,
      `CDN_DIR='${dir}'; CDN_NFT='${nftFile}'; CDN_UNIT='${join(dir, 'unit.service')}'`,
      'pkg_install() { :; }',
      body,
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        STUB_DIR: stubDir,
        CDN_NFT_FILE: nftFile,
        VP_STATE_DIR: state,
        WITH_PORTS: '2053',
        WITH_CIDRS: CIDRS,
        ...env,
      },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  }
  const read = (n: string) =>
    existsSync(join(stubDir, n)) ? readFileSync(join(stubDir, n), 'utf8') : '';
  return {
    dir,
    stubDir,
    nftFile,
    state,
    run,
    read,
    lines: (n: string) => read(n).split('\n').filter(Boolean),
  };
}

const APPLY_VERIFY = 'step_apply; step_verify';

describe.skipIf(!hasBash)('common/cdn-allow', () => {
  it('规则：只放行 Cloudflare 网段访问该端口，其余丢弃；经 systemd 服务加载', () => {
    const c = makeCase(null);
    const r = c.run(APPLY_VERIFY);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const rules = readFileSync(c.nftFile, 'utf8');
    expect(rules).toContain('table inet vps_pilot_cdn');
    expect(rules).toContain(
      'tcp dport { 2053 } ip saddr { 173.245.48.0/20, 103.21.244.0/22, 131.0.72.0/22 } accept',
    );
    expect(rules).toMatch(/tcp dport \{ 2053 \} drop/);
    expect(c.read('systemctl.log')).toContain('enable vps-pilot-cdn-allow');
    expect(c.read('systemctl.log')).toContain('restart vps-pilot-cdn-allow');
    // ufw 没开：不动 ufw，也不记录
    expect(c.lines('ufw.log').filter((l) => l.includes('allow'))).toEqual([]);
    expect(existsSync(join(c.state, 'fw-cdn-rules'))).toBe(false);
  });

  it('ufw 开启：逐段放行并记录到状态目录（先记录再放行）', () => {
    const c = makeCase();
    const r = c.run(APPLY_VERIFY);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(c.lines('ufw.log').filter((l) => l.startsWith('ufw allow'))).toEqual([
      'ufw allow from 173.245.48.0/20 to any port 2053 proto tcp',
      'ufw allow from 103.21.244.0/22 to any port 2053 proto tcp',
      'ufw allow from 131.0.72.0/22 to any port 2053 proto tcp',
    ]);
    expect(readFileSync(join(c.state, 'fw-cdn-rules'), 'utf8')).toBe(
      '2053 173.245.48.0/20\n2053 103.21.244.0/22\n2053 131.0.72.0/22\n',
    );
    // 不会对任意来源放行该端口
    expect(c.read('ufw.status')).not.toMatch(/2053\/tcp\s+ALLOW\s+Anywhere/);
  });

  it('幂等：check 通过后重跑不再改 ufw / 记录', () => {
    const c = makeCase();
    expect(c.run('step_check').status).toBe(1);
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    expect(c.run('step_check').status).toBe(0);
    expect(c.run('step_apply').status).toBe(0);
    expect(c.lines('ufw.log').filter((l) => l.startsWith('ufw allow'))).toHaveLength(3);
    expect(
      readFileSync(join(c.state, 'fw-cdn-rules'), 'utf8').split('\n').filter(Boolean),
    ).toHaveLength(3);
  });

  it('ufw 规则丢了 -> check 不满足、verify 报 E_FW_RULE_MISSING、apply 补回', () => {
    const c = makeCase();
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    writeFileSync(join(c.stubDir, 'ufw.status'), UFW_ACTIVE);
    expect(c.run('step_check').status).toBe(1);
    expect(c.run('step_verify').out).toContain('::error::E_FW_RULE_MISSING::');
    expect(c.run(APPLY_VERIFY).status).toBe(0);
  });

  it('端口变了：旧端口的 ufw 规则按记录删除并从记录里去掉；check 在有旧规则时不满足', () => {
    const c = makeCase();
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    const env = { WITH_PORTS: '8443' };
    expect(c.run('step_check', env).status).toBe(1);
    const r = c.run(APPLY_VERIFY, env);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(c.lines('ufw.log').filter((l) => l.includes('delete'))).toEqual([
      'ufw --force delete allow from 173.245.48.0/20 to any port 2053 proto tcp',
      'ufw --force delete allow from 103.21.244.0/22 to any port 2053 proto tcp',
      'ufw --force delete allow from 131.0.72.0/22 to any port 2053 proto tcp',
    ]);
    expect(c.read('ufw.status')).not.toContain('2053/tcp');
    expect(c.read('ufw.status')).toContain('8443/tcp');
    expect(readFileSync(join(c.state, 'fw-cdn-rules'), 'utf8').split('\n').filter(Boolean)).toEqual(
      ['8443 173.245.48.0/20', '8443 103.21.244.0/22', '8443 131.0.72.0/22'],
    );
    expect(c.run('step_check', env).status).toBe(0);
    // nft 规则文件已换成新端口
    expect(readFileSync(c.nftFile, 'utf8')).toContain('tcp dport { 8443 }');
  });

  it('verify 输出事实 cdn_allow_ports / cdn_allow_cidrs（给 common/firewall 用）', () => {
    const c = makeCase(null);
    const r = c.run(APPLY_VERIFY);
    expect(r.out).toContain('::fact::cdn_allow_ports=2053');
    expect(r.out).toContain(`::fact::cdn_allow_cidrs=${CIDRS}`);
  });

  it('端口 / 网段不合法 -> 失败；规则没加载 -> verify 失败', () => {
    expect(makeCase(null).run('step_apply', { WITH_PORTS: '2053,abc' }).out).toContain(
      'E_CDN_PORTS',
    );
    expect(makeCase(null).run('step_apply', { WITH_CIDRS: '1.2.3.4' }).out).toContain(
      'E_CDN_CIDRS',
    );
    expect(makeCase(null).run('step_verify').out).toContain('E_CDN_NOT_LOADED');
  });

  it('多个端口', () => {
    const c = makeCase(null);
    expect(c.run(APPLY_VERIFY, { WITH_PORTS: '2053, 8443' }).status).toBe(0);
    expect(readFileSync(c.nftFile, 'utf8')).toContain('tcp dport { 2053, 8443 }');
  });

  it('reset__firewall 按记录删除“来自网段”的规则，非法行忽略', () => {
    const c = makeCase();
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    writeFileSync(
      join(c.state, 'fw-cdn-rules'),
      '2053 173.245.48.0/20\nbad line\n2053 131.0.72.0/22\n',
    );
    const base = join(c.dir, 'baseline');
    mkdirSync(base, { recursive: true });
    const pb = playbooksDir();
    const script = [
      'set -eEu -o pipefail',
      `source '${join(pb, 'lib', 'common.sh')}'`,
      `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
      `source '${join(pb, 'schemes', 'reset', 'steps', 'reset.sh')}'`,
      'reset__fw_cdn',
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        STUB_DIR: c.stubDir,
        VP_STATE_DIR: c.state,
      },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(c.lines('ufw.log').filter((l) => l.includes('delete'))).toEqual([
      'ufw --force delete allow from 173.245.48.0/20 to any port 2053 proto tcp',
      'ufw --force delete allow from 131.0.72.0/22 to any port 2053 proto tcp',
    ]);
    // 剩下的只有没记录的那一段
    expect(c.read('ufw.status')).toContain('103.21.244.0/22');
    expect(c.read('ufw.status')).not.toContain('173.245.48.0/20');
  });
});

describe('Cloudflare 网段锁定', () => {
  it('versions.lock.yaml 里有 ipv4 列表、来源 URL 和获取日期，且都是合法 IPv4 CIDR', () => {
    const lock = parse(readFileSync(join(playbooksDir(), 'versions.lock.yaml'), 'utf8')) as {
      components: { cloudflare: { ipv4: string; sourceUrl: string; fetchedAt: string } };
    };
    const cf = lock.components.cloudflare;
    expect(cf.sourceUrl).toMatch(/^https:\/\//);
    expect(cf.fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const list = cf.ipv4.split(',');
    expect(list.length).toBeGreaterThanOrEqual(10);
    for (const c of list) {
      const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(c);
      expect(m, c).not.toBeNull();
      expect(Number(m?.[5])).toBeLessThanOrEqual(32);
      for (const i of [1, 2, 3, 4]) expect(Number(m?.[i])).toBeLessThanOrEqual(255);
    }
  });
});
