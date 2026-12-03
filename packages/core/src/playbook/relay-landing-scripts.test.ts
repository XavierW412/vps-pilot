import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

// relay-forward / landing-allow-relay / reset 的本机测试：用 PATH 前置的假命令代替系统命令。bash 缺失或 Windows 跳过。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-relay-sh-'));
const binDir = join(root, 'bin');
mkdirSync(binDir, { recursive: true });
let caseNo = 0;

function stub(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

// nft 语法检查（需要 unshare -rn 与 nft；不可用时跳过相关用例）
const nftCheckable = (() => {
  if (!hasBash) return false;
  const f = join(root, 'probe.nft');
  writeFileSync(f, 'table ip vp_probe { }\n');
  return spawnSync('unshare', ['-rn', 'nft', '-c', '-f', f], { stdio: 'ignore' }).status === 0;
})();

function run(files: string[], body: string, env: Record<string, string> = {}) {
  const dir = join(root, `case-${caseNo++}`);
  mkdirSync(dir, { recursive: true });
  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
    ...files.map((f) => `source '${join(pb, f)}'`),
    body,
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      VP_STATE_DIR: join(dir, 'state'),
      CASE: dir,
      ...env,
    },
  });
  return { status: r.status, out: r.stdout, err: r.stderr, dir };
}

const RELAY = 'schemes/relay-landing/steps/relay-forward.sh';
const ALLOW = 'schemes/relay-landing/steps/landing-allow-relay.sh';
const RESET = 'schemes/reset/steps/reset.sh';
const relayEnv = {
  WITH_LISTEN_PORT: '24001',
  WITH_LANDING_ADDRESS: '10.0.0.2',
  WITH_LANDING_PORT: '25001',
};

describe.skipIf(!hasBash)('relay-forward：规则文本', () => {
  it('TCP + UDP 的 DNAT（只改写本机地址），masquerade 限定落地机与端口；表里没有 forward 链', () => {
    const r = run([RELAY], 'relay__ruleset 10.0.0.2', relayEnv);
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain(
      'fib daddr type local meta l4proto { tcp, udp } th dport 24001 dnat ip to 10.0.0.2:25001',
    );
    expect(r.out).toContain(
      'ip daddr 10.0.0.2 meta l4proto { tcp, udp } th dport 25001 masquerade',
    );
    expect(r.out).not.toContain('chain forward');
  });

  it.skipIf(!nftCheckable)('规则文本通过 nft -c 语法检查', () => {
    const r = run([RELAY], 'relay__ruleset 10.0.0.2 > "$CASE/r.nft"', relayEnv);
    expect(r.status, r.err).toBe(0);
    const c = spawnSync('unshare', ['-rn', 'nft', '-c', '-f', join(r.dir, 'r.nft')], {
      encoding: 'utf8',
    });
    expect(c.status, c.stderr).toBe(0);
  });

  it('fw_mode：ufw active → ufw；ufw 未开且 iptables FORWARD DROP → iptables；否则 none', () => {
    stub('ufw', 'echo "Status: active"');
    stub('iptables', 'echo "-P FORWARD ACCEPT"');
    expect(run([RELAY], 'relay__fw_mode', relayEnv).out).toBe('ufw');
    stub('ufw', 'echo "Status: inactive"');
    expect(run([RELAY], 'relay__fw_mode', relayEnv).out).toBe('none');
    stub('iptables', 'echo "-P FORWARD DROP"');
    expect(run([RELAY], 'relay__fw_mode', relayEnv).out).toBe('iptables');
  });

  it('unit：none / ufw 没有 iptables 行；iptables 方式带 ExecStartPost / ExecStop（含注释标记、tcp 与 udp）', () => {
    for (const mode of ['none', 'ufw']) {
      const r = run([RELAY], `relay__unit ${mode} 10.0.0.2`, relayEnv);
      expect(r.out).toContain('ExecStart=/usr/sbin/nft -f /etc/vps-pilot/relay.nft');
      expect(r.out).not.toContain('iptables');
    }
    const r = run([RELAY], 'relay__unit iptables 10.0.0.2', relayEnv);
    const start = r.out.split('\n').filter((l) => l.startsWith('ExecStartPost='));
    const stop = r.out.split('\n').filter((l) => l.startsWith('ExecStop=-/bin/sh'));
    expect(start).toHaveLength(3);
    expect(stop).toHaveLength(1);
    expect(start[0]).toContain('iptables -C FORWARD -d 10.0.0.2 -p tcp --dport 25001');
    expect(start[0]).toContain('|| iptables -I FORWARD 1 -d 10.0.0.2 -p tcp --dport 25001');
    expect(start[1]).toContain('-p udp --dport 25001');
    expect(start[2]).toContain('--ctstate ESTABLISHED,RELATED');
    expect(start.every((l) => l.includes('--comment vps-pilot-relay'))).toBe(true);
    // 停止时按注释标记清理所有本工具的 FORWARD 规则（$$ 是 systemd 对 $ 的转义）
    expect(stop[0]).toContain('iptables -S FORWARD | grep -F -- vps-pilot-relay');
    // unit 文件里要写两个反斜杠（systemd 会把 \\ 变成 \，再交给 sh）
    expect(stop[0]).toContain('sed "s/^-A /-D /; s/\\\\"//g"');
    expect(stop[0]).toContain('iptables $$r');
    // 模拟 systemd 的 Exec= 转义（\\ → \，\" → "）后，命令必须是合法 shell（否则 ExecStop 静默失效）
    const m = stop[0].match(/^ExecStop=-.*\/bin\/sh -c '(.*)'$/);
    expect(m, stop[0]).not.toBeNull();
    const systemdArg = (m as RegExpMatchArray)[1].replace(/\\(["'\\])/g, (_all, c: string) => c);
    const sh = spawnSync('sh', ['-n', '-c', systemdArg], { encoding: 'utf8' });
    expect(sh.status, `ExecStop 命令语法错误：${sh.stderr}`).toBe(0);
  });
});

describe.skipIf(!hasBash)('relay-forward：apply / check / verify', () => {
  const setup = () => `
RELAY_DIR="$CASE/etc"; RELAY_NFT="$RELAY_DIR/relay.nft"; RELAY_UNIT="$CASE/relay.service"; RELAY_SYSCTL="$CASE/fwd.conf"
relay__landing_reachable() { return 0; }
pkg_install() { echo "pkg_install $*" >>"$CASE/log"; }`;
  const commonStubs = () => {
    stub('ss', 'exit 0');
    stub(
      'nft',
      'echo "nft $*" >>"$CASE/log"; if [ "$1" = list ]; then echo "fib daddr type local meta l4proto { tcp, udp } th dport 24001 dnat ip to 10.0.0.2:25001"; fi',
    );
    stub('systemctl', 'echo "systemctl $*" >>"$CASE/log"; exit 0');
    stub('sysctl', 'if [ "$1" = -n ]; then echo 1; else echo "sysctl $*" >>"$CASE/log"; fi');
    stub('conntrack', 'echo "conntrack $*" >>"$CASE/log"; exit 1');
    stub('ip', 'echo "10.0.0.2 via 10.0.0.254 dev eth0 src 10.0.0.77 uid 0"');
  };

  it('无防火墙：写规则、重启服务、清 UDP conntrack；check 为真（幂等）；输出出口地址事实', () => {
    commonStubs();
    stub('ufw', 'echo "Status: inactive"');
    stub('iptables', 'echo "-P FORWARD ACCEPT"');
    const r = run(
      [RELAY],
      `${setup()}\nstep_apply\nstep_check && echo CHECK_OK\nstep_verify`,
      relayEnv,
    );
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('CHECK_OK');
    expect(r.out).toContain('::fact::relay_egress_ip=10.0.0.77');
    const log = readFileSync(join(r.dir, 'log'), 'utf8');
    expect(log).toContain('pkg_install nftables');
    expect(log).toContain('pkg_install conntrack');
    expect(log).toContain('systemctl restart vps-pilot-relay');
    expect(log).toContain('conntrack -D -p udp --orig-port-dst 24001');
    expect(readFileSync(join(r.dir, 'etc', 'relay.nft'), 'utf8')).toContain(
      'th dport 24001 dnat ip to 10.0.0.2:25001',
    );
  });

  it('换 unit 之前先停旧服务（旧 unit 的 ExecStop 清掉旧规则）；没有旧 unit 时不停', () => {
    commonStubs();
    stub('ufw', 'echo "Status: inactive"');
    stub('iptables', 'echo "-P FORWARD ACCEPT"');
    const first = run([RELAY], `${setup()}\nstep_apply`, relayEnv);
    expect(readFileSync(join(first.dir, 'log'), 'utf8')).not.toContain('systemctl stop');
    const again = run([RELAY], `${setup()}\ntouch "$RELAY_UNIT"\nstep_apply`, relayEnv);
    const log = readFileSync(join(again.dir, 'log'), 'utf8');
    expect(log.indexOf('systemctl stop vps-pilot-relay')).toBeGreaterThan(-1);
    expect(log.indexOf('systemctl stop vps-pilot-relay')).toBeLessThan(
      log.indexOf('systemctl restart vps-pilot-relay'),
    );
  });

  it('ufw active：先记录再 ufw route allow tcp / udp；规则不存在时 verify 报 E_RELAY_FORWARD_BLOCKED', () => {
    commonStubs();
    stub('iptables', 'echo "-P FORWARD DROP"');
    // 有状态的 ufw 桩：route allow 写入 rules 文件，status 输出里带 ALLOW FWD 行
    stub(
      'ufw',
      `echo "ufw $*" >>"$CASE/log"
case "$1" in
  status) echo "Status: active"; [ -f "$CASE/rules" ] && cat "$CASE/rules" ;;
  route) [ "$2" = allow ] && echo "$6 $8/$4          ALLOW FWD   Anywhere" >>"$CASE/rules" ;;
esac
exit 0`,
    );
    const ok = run(
      [RELAY],
      `${setup()}\nstep_apply\nstep_check && echo CHECK_OK\nstep_verify`,
      relayEnv,
    );
    expect(ok.status, ok.err).toBe(0);
    expect(ok.out).toContain('CHECK_OK');
    const log = readFileSync(join(ok.dir, 'log'), 'utf8');
    expect(log).toContain('ufw route allow proto tcp to 10.0.0.2 port 25001');
    expect(log).toContain('ufw route allow proto udp to 10.0.0.2 port 25001');
    const rec = readFileSync(join(ok.dir, 'state', 'fw-route-allow'), 'utf8')
      .trim()
      .split('\n');
    expect(rec).toEqual(['10.0.0.2 25001 tcp', '10.0.0.2 25001 udp']);
    // 没有 route 规则时：verify 失败
    stub('ufw', 'case "$1" in status) echo "Status: active";; esac; exit 0');
    const bad = run([RELAY], `${setup()}\nstep_verify`, relayEnv);
    expect(bad.status).not.toBe(0);
    expect(bad.out).toContain('E_RELAY_FORWARD_BLOCKED');
  });

  it('iptables FORWARD DROP（Docker）：unit 里有规则；iptables -C 不存在时 verify 失败', () => {
    commonStubs();
    stub('ufw', 'echo "Status: inactive"');
    stub('iptables', 'if [ "$1" = -S ]; then echo "-P FORWARD DROP"; else exit 1; fi');
    const apply = run([RELAY], `${setup()}\nstep_apply\ncat "$RELAY_UNIT"`, relayEnv);
    expect(apply.status, apply.err).toBe(0);
    expect(apply.out).toContain('ExecStartPost=/bin/sh -c');
    const bad = run([RELAY], `${setup()}\nstep_verify`, relayEnv);
    expect(bad.out).toContain('E_RELAY_FORWARD_BLOCKED');
    stub('iptables', 'if [ "$1" = -S ]; then echo "-P FORWARD DROP"; else exit 0; fi');
    const good = run([RELAY], `${setup()}\nstep_verify`, relayEnv);
    expect(good.status, good.err).toBe(0);
  });

  it('没有 conntrack 时清理被跳过且不失败；UDP 端口被占用时报 E_PORT_IN_USE；解析失败报 E_RELAY_RESOLVE', () => {
    const r = run(
      [RELAY],
      `${setup()}\nvp_have() { return 1; }\nrelay__flush_udp_conntrack; echo DONE`,
      relayEnv,
    );
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('DONE');
    stub('ss', 'case "$*" in *-Hlun*) echo "UNCONN 0 0 0.0.0.0:24001 0.0.0.0:*";; esac');
    stub('ufw', 'echo "Status: inactive"');
    stub('iptables', 'echo "-P FORWARD ACCEPT"');
    const busy = run([RELAY], `${setup()}\nstep_apply`, relayEnv);
    expect(busy.status).not.toBe(0);
    expect(busy.out).toContain('E_PORT_IN_USE');
    stub('ss', 'exit 0');
    const resolve = run([RELAY], `${setup()}\ngetent() { return 2; }\nstep_apply`, {
      ...relayEnv,
      WITH_LANDING_ADDRESS: 'nope.invalid',
    });
    expect(resolve.out).toContain('E_RELAY_RESOLVE');
  });

  it('step_verify：已加载表中缺少当前出口的监听端口或目标时失败；兼容带引号/空格的 nft 输出', () => {
    commonStubs();
    stub('ufw', 'echo "Status: inactive"');
    stub('iptables', 'echo "-P FORWARD ACCEPT"');

    // 缺少当前出口监听端口（只有 24002，没有 24001）
    stub(
      'nft',
      'if [ "$1" = list ]; then echo "meta l4proto { tcp, udp } th dport 24002 dnat ip to 10.0.0.2:25001"; fi',
    );
    const missPort = run([RELAY], `${setup()}\nstep_verify`, relayEnv);
    expect(missPort.status).not.toBe(0);
    expect(missPort.out).toContain('E_RELAY_NOT_LOADED');

    // 缺少目标 IP:端口（目标 IP 不一致）
    stub(
      'nft',
      'if [ "$1" = list ]; then echo "meta l4proto { tcp, udp } th dport 24001 dnat ip to 10.0.0.9:25001"; fi',
    );
    const missIp = run([RELAY], `${setup()}\nstep_verify`, relayEnv);
    expect(missIp.status).not.toBe(0);
    expect(missIp.out).toContain('E_RELAY_NOT_LOADED');

    // 缺少目标端口（目标端口不一致）
    stub(
      'nft',
      'if [ "$1" = list ]; then echo "meta l4proto { tcp, udp } th dport 24001 dnat ip to 10.0.0.2:25009"; fi',
    );
    const missLport = run([RELAY], `${setup()}\nstep_verify`, relayEnv);
    expect(missLport.status).not.toBe(0);
    expect(missLport.out).toContain('E_RELAY_NOT_LOADED');

    // 兼容带引号和空格的输出格式
    stub(
      'nft',
      'if [ "$1" = list ]; then echo \'meta l4proto { "tcp", "udp" } th dport "24001" dnat to "10.0.0.2" : "25001"\'; fi',
    );
    const quoted = run([RELAY], `${setup()}\nstep_verify`, relayEnv);
    expect(quoted.status, quoted.err).toBe(0);
  });
});

describe.skipIf(!hasBash)('relay-forward：多个落地机（出口）', () => {
  const setup = () => `
RELAY_DIR="$CASE/etc"; RELAY_NFT="$RELAY_DIR/relay.nft"; RELAY_UNIT="$CASE/relay.service"; RELAY_SYSCTL="$CASE/fwd.conf"
relay__landing_reachable() { return 0; }
pkg_install() { echo "pkg_install $*" >>"$CASE/log"; }`;
  const commonStubs = () => {
    stub('ss', 'exit 0');
    stub(
      'nft',
      'echo "nft $*" >>"$CASE/log"; if [ "$1" = list ]; then echo "fib daddr type local meta l4proto { tcp, udp } th dport 24001 dnat ip to 10.0.0.2:25001"; fi',
    );
    stub('systemctl', 'echo "systemctl $*" >>"$CASE/log"; exit 0');
    stub('sysctl', 'if [ "$1" = -n ]; then echo 1; else echo "sysctl $*" >>"$CASE/log"; fi');
    stub('conntrack', 'echo "conntrack $*" >>"$CASE/log"; exit 1');
    stub('ip', 'echo "10.0.0.2 via 10.0.0.254 dev eth0 src 10.0.0.77 uid 0"');
  };
  const exitsFile = (dir: string) => readFileSync(join(dir, 'etc', 'relay-exits'), 'utf8');
  const nftFile = (dir: string) => readFileSync(join(dir, 'etc', 'relay.nft'), 'utf8');

  it('两个出口各写一条规则；再写一个出口不会把前一个冲掉', () => {
    commonStubs();
    const r = run(
      [RELAY],
      `${setup()}
step_apply
echo "--- exits ---"; cat "$RELAY_DIR/relay-exits"`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001' },
    );
    expect(r.status, r.err).toBe(0);
    expect(exitsFile(r.dir)).toContain('24001 10.0.0.2 25001');
    expect(exitsFile(r.dir)).toContain('24002 10.0.0.3 25001');

    // 再跑一次第二个出口（只写它自己），第一个的规则仍在
    const r2 = run(
      [RELAY],
      `${setup()}
step_apply`,
      {
        ...relayEnv,
        WITH_LISTEN_PORT: '24002',
        WITH_LANDING_ADDRESS: '10.0.0.3',
        WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001',
      },
    );
    expect(r2.status, r2.err).toBe(0);
    expect(exitsFile(r2.dir)).toContain('24001 10.0.0.2 25001');
    expect(exitsFile(r2.dir)).toContain('24002 10.0.0.3 25001');
    expect(nftFile(r2.dir)).toContain('th dport 24001 dnat ip to 10.0.0.2:25001');
    expect(nftFile(r2.dir)).toContain('th dport 24002 dnat ip to 10.0.0.3:25001');
  });

  it('计划里删掉的出口：残留的转发规则会被裁掉', () => {
    commonStubs();
    stub('ufw', 'echo "Status: inactive"');
    stub('iptables', 'echo "-P FORWARD ACCEPT"');
    // 机器上有历史残留（两个出口），新计划只剩一个
    const r = run(
      [RELAY],
      `${setup()}
mkdir -p "$RELAY_DIR"; printf '24001 10.0.0.2 25001\n24002 10.0.0.3 25001\n' > "$RELAY_DIR/relay-exits"
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001' },
    );
    expect(r.status, r.err).toBe(0);
    expect(exitsFile(r.dir)).toContain('24001 10.0.0.2 25001');
    expect(exitsFile(r.dir)).not.toContain('24002');
    expect(nftFile(r.dir)).not.toContain('24002');
  });

  it('删除出口后重跑 step_check 返回非 0，走 vp_main 进入 step_apply 裁剪残留规则', () => {
    commonStubs();
    stub('ufw', 'echo "Status: inactive"');
    stub('iptables', 'echo "-P FORWARD ACCEPT"');
    stub(
      'nft',
      'echo "nft $*" >>"$CASE/log"; if [ "$1" = list ]; then cat "$CASE/etc/relay.nft"; fi',
    );
    const r = run(
      [RELAY],
      `${setup()}
# 先按两个出口部署完成
WITH_EXITS='24001 10.0.0.2 25001;24002 10.0.0.3 25001'
step_apply
step_check && echo BEFORE_OK
# 删除第二个出口后，step_check 必须返回非 0，不能误判 satisfied
WITH_EXITS='24001 10.0.0.2 25001'
if step_check; then echo UNEXPECTED_CHECK_OK; else echo AFTER_DELETE_CHECK_FAIL; fi
# 走完整 vp_main 会进入 step_apply 裁剪旧规则并输出 ::result::ok
vp_main`,
      relayEnv,
    );
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('BEFORE_OK');
    expect(r.out).toContain('AFTER_DELETE_CHECK_FAIL');
    expect(r.out).not.toContain('UNEXPECTED_CHECK_OK');
    expect(r.out).toContain('::result::ok');
    expect(r.out).not.toContain('::result::satisfied');
    expect(exitsFile(r.dir).trim()).toBe('24001 10.0.0.2 25001');
    expect(nftFile(r.dir)).toContain('th dport 24001 dnat ip to 10.0.0.2:25001');
    expect(nftFile(r.dir)).not.toContain('24002');
    expect(nftFile(r.dir)).not.toContain('10.0.0.3');
  });

  it('ufw 模式下两台不同 IP 共用同一 landingPort：删掉一台只删被删 IP 的 ufw 规则，保留另一台', () => {
    commonStubs();
    stub('iptables', 'echo "-P FORWARD ACCEPT"');
    stub(
      'ufw',
      `echo "ufw $*" >>"$CASE/log"
case "$1" in
  status) echo "Status: active"; [ -f "$CASE/rules" ] && cat "$CASE/rules" ;;
  route) [ "$2" = allow ] && echo "$6 $8/$4          ALLOW FWD   Anywhere" >>"$CASE/rules" ;;
esac
exit 0`,
    );
    const r = run(
      [RELAY],
      `${setup()}
mkdir -p "$VP_STATE_DIR"
printf '10.0.0.2 25001 tcp\n10.0.0.2 25001 udp\n10.0.0.3 25001 tcp\n10.0.0.3 25001 udp\n' >"$VP_STATE_DIR/fw-route-allow"
printf '10.0.0.2 25001/tcp          ALLOW FWD   Anywhere\n10.0.0.2 25001/udp          ALLOW FWD   Anywhere\n10.0.0.3 25001/tcp          ALLOW FWD   Anywhere\n10.0.0.3 25001/udp          ALLOW FWD   Anywhere\n' >"$CASE/rules"
rest=GLOBAL_REST
step_apply
echo "REST_AFTER=$rest"`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001' },
    );
    expect(r.status, r.err).toBe(0);
    // rest 已声明为 local，不能覆盖外层变量
    expect(r.out).toContain('REST_AFTER=GLOBAL_REST');
    const log = readFileSync(join(r.dir, 'log'), 'utf8');
    expect(log).toContain('ufw --force route delete allow proto tcp to 10.0.0.3 port 25001');
    expect(log).toContain('ufw --force route delete allow proto udp to 10.0.0.3 port 25001');
    expect(log).not.toContain('route delete allow proto tcp to 10.0.0.2');
    expect(log).not.toContain('route delete allow proto udp to 10.0.0.2');
    const rec = readFileSync(join(r.dir, 'state', 'fw-route-allow'), 'utf8')
      .trim()
      .split('\n');
    expect(rec).toEqual(['10.0.0.2 25001 tcp', '10.0.0.2 25001 udp']);
  });

  it('WITH_EXITS 含非法项时报错退出且不在目录遗留临时文件', () => {
    commonStubs();
    stub('ufw', 'echo "Status: inactive"');
    stub('iptables', 'echo "-P FORWARD ACCEPT"');

    // 格式非法项
    const badFmt = run([RELAY], `${setup()}\nstep_apply`, {
      ...relayEnv,
      WITH_EXITS: '24001 10.0.0.2 25001;not-a-valid-exit',
    });
    expect(badFmt.status).not.toBe(0);
    expect(badFmt.out).toContain('E_RELAY_EXITS');
    expect(
      readdirSync(join(badFmt.dir, 'etc')).filter((f) => f.startsWith('.relay-exits.')),
    ).toEqual([]);

    // 域名无法解析
    const badDns = run([RELAY], `${setup()}\ngetent() { return 2; }\nstep_apply`, {
      ...relayEnv,
      WITH_EXITS: '24001 10.0.0.2 25001;24002 nope.invalid 25001',
    });
    expect(badDns.status).not.toBe(0);
    expect(badDns.out).toContain('E_RELAY_RESOLVE');
    expect(
      readdirSync(join(badDns.dir, 'etc')).filter((f) => f.startsWith('.relay-exits.')),
    ).toEqual([]);
  });

  it('多出口多网卡时 step_verify 汇总全部出口的 relay_egress_ip（逗号分隔去重）', () => {
    commonStubs();
    stub('ufw', 'echo "Status: inactive"');
    stub('iptables', 'echo "-P FORWARD ACCEPT"');
    stub(
      'nft',
      `case "$1" in
  list)
    echo "fib daddr type local meta l4proto { tcp, udp } th dport 24001 dnat ip to 10.0.0.2:25001"
    echo "fib daddr type local meta l4proto { tcp, udp } th dport 24002 dnat ip to 1.2.3.4:25001"
    echo "fib daddr type local meta l4proto { tcp, udp } th dport 24003 dnat ip to 5.6.7.8:25002" ;;
esac`,
    );
    stub(
      'ip',
      `case "$4" in
  1.2.3.4) echo "1.2.3.4 via 192.6.121.1 dev eth0 src 192.6.121.92 uid 0" ;;
  10.0.0.2) echo "10.0.0.2 via 10.0.0.1 dev eth1 src 10.0.0.5 uid 0" ;;
  *) echo "$4 via 192.6.121.1 dev eth0 src 192.6.121.92 uid 0" ;;
esac`,
    );
    const r = run([RELAY], `${setup()}\nstep_verify`, {
      ...relayEnv,
      WITH_EXITS: '24001 10.0.0.2 25001;24002 1.2.3.4 25001;24003 5.6.7.8 25002',
    });
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('::fact::relay_egress_ip=10.0.0.5,192.6.121.92');
  });
});

describe.skipIf(!hasBash)('relay-forward：先校验后替换（新增落地机失败不弄断已有出口）', () => {
  const setup = () => `
RELAY_DIR="$CASE/etc"; RELAY_NFT="$RELAY_DIR/relay.nft"; RELAY_UNIT="$CASE/relay.service"; RELAY_SYSCTL="$CASE/fwd.conf"
relay__landing_reachable() { return 0; }
pkg_install() { echo "pkg_install $*" >>"$CASE/log"; }`;
  const commonStubs = () => {
    stub('ss', 'exit 0');
    stub(
      'nft',
      'echo "nft $*" >>"$CASE/log"; if [ "$1" = list ]; then echo "fib daddr type local meta l4proto { tcp, udp } th dport 24001 dnat ip to 10.0.0.2:25001"; fi',
    );
    stub('systemctl', 'echo "systemctl $*" >>"$CASE/log"; exit 0');
    stub('sysctl', 'if [ "$1" = -n ]; then echo 1; else echo "sysctl $*" >>"$CASE/log"; fi');
    stub('conntrack', 'echo "conntrack $*" >>"$CASE/log"; exit 1');
    stub('ip', 'echo "10.0.0.2 via 10.0.0.254 dev eth0 src 10.0.0.77 uid 0"');
    stub('ufw', 'echo "Status: inactive"');
    stub('iptables', 'echo "-P FORWARD ACCEPT"');
  };
  // 已经部署过的机器：旧规则文件 + 旧出口清单 + 旧 unit
  const deployed = `
mkdir -p "$RELAY_DIR"
printf '24001 10.0.0.2 25001\\n' >"$RELAY_DIR/relay-exits"
printf 'OLD RULES\\n' >"$RELAY_NFT"
printf 'OLD UNIT\\n' >"$RELAY_UNIT"`;
  const exitsFile = (dir: string) => readFileSync(join(dir, 'etc', 'relay-exits'), 'utf8');
  const nftFile = (dir: string) => readFileSync(join(dir, 'etc', 'relay.nft'), 'utf8');
  const logOf = (dir: string) =>
    existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8') : '';

  it('nft 校验失败：旧规则、旧出口清单、旧服务都不动', () => {
    commonStubs();
    // nft -c 校验失败（规则不合法）
    stub(
      'nft',
      'echo "nft $*" >>"$CASE/log"; if [ "$1" = "-c" ]; then echo "syntax error" >&2; exit 1; fi',
    );
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001' },
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RELAY_NFT');
    // 旧规则文件、旧出口清单原封不动
    expect(nftFile(r.dir)).toBe('OLD RULES\n');
    expect(exitsFile(r.dir)).toBe('24001 10.0.0.2 25001\n');
    // 旧服务没有被停掉（线上转发保持原样）
    const log = logOf(r.dir);
    expect(log).toContain('nft -c -f');
    expect(log).not.toContain('systemctl stop vps-pilot-relay');
    expect(log).not.toContain('systemctl restart vps-pilot-relay');
  });

  it('出口清单解析失败：旧规则、旧出口清单、旧服务都不动', () => {
    commonStubs();
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;not-a-valid-exit' },
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RELAY_EXITS');
    expect(nftFile(r.dir)).toBe('OLD RULES\n');
    expect(exitsFile(r.dir)).toBe('24001 10.0.0.2 25001\n');
    const log = logOf(r.dir);
    expect(log).not.toContain('systemctl stop vps-pilot-relay');
    expect(log).not.toContain('systemctl restart vps-pilot-relay');
  });

  it('校验通过才替换：nft -c 在停旧服务之前，新规则和新清单都装上了', () => {
    commonStubs();
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001' },
    );
    expect(r.status, r.err).toBe(0);
    const log = logOf(r.dir);
    expect(log.indexOf('nft -c -f')).toBeGreaterThan(-1);
    expect(log.indexOf('nft -c -f')).toBeLessThan(log.indexOf('systemctl stop vps-pilot-relay'));
    expect(exitsFile(r.dir)).toContain('24001 10.0.0.2 25001');
    expect(exitsFile(r.dir)).toContain('24002 10.0.0.3 25001');
    expect(nftFile(r.dir)).toContain('th dport 24001 dnat ip to 10.0.0.2:25001');
    expect(nftFile(r.dir)).toContain('th dport 24002 dnat ip to 10.0.0.3:25001');
  });

  it('新规则加载失败：恢复旧规则和旧清单，并重新拉起旧服务', () => {
    commonStubs();
    // 只让第一次 restart 失败（模拟新规则加载失败），恢复时的 restart 应该成功
    stub(
      'systemctl',
      `echo "systemctl $*" >>"$CASE/log"
if [ "$1" = restart ] && [ ! -f "$CASE/restarted" ]; then touch "$CASE/restarted"; exit 1; fi
exit 0`,
    );
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001' },
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RELAY_LOAD');
    expect(r.out).toContain('已恢复旧规则');
    // 规则文件、出口清单、unit 都恢复成旧内容
    expect(nftFile(r.dir)).toBe('OLD RULES\n');
    expect(exitsFile(r.dir)).toBe('24001 10.0.0.2 25001\n');
    expect(readFileSync(join(r.dir, 'relay.service'), 'utf8')).toBe('OLD UNIT\n');
    const log = logOf(r.dir);
    // 两次 restart：一次加载新规则失败，一次恢复旧服务
    expect(log.match(/systemctl restart vps-pilot-relay/g)).toHaveLength(2);
  });

  it('替换窗口内失败（daemon-reload 失败）：旧服务被重新拉起，旧规则恢复', () => {
    commonStubs();
    stub(
      'systemctl',
      `echo "systemctl $*" >>"$CASE/log"
if [ "$1" = daemon-reload ]; then exit 1; fi
exit 0`,
    );
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001' },
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RELAY_LOAD');
    expect(r.out).toContain('已恢复旧规则');
    expect(nftFile(r.dir)).toBe('OLD RULES\n');
    expect(exitsFile(r.dir)).toBe('24001 10.0.0.2 25001\n');
    const log = logOf(r.dir);
    // 旧服务被停过之后失败 → 恢复时重新拉起
    expect(log).toContain('systemctl stop vps-pilot-relay');
    expect(log).toContain('systemctl restart vps-pilot-relay');
  });

  it('落地机域名解析不出来时报 E_RELAY_RESOLVE，旧规则和旧服务都不动', () => {
    commonStubs();
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
getent() { return 2; }
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 nope.invalid 25001' },
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RELAY_RESOLVE');
    expect(nftFile(r.dir)).toBe('OLD RULES\n');
    expect(exitsFile(r.dir)).toBe('24001 10.0.0.2 25001\n');
    expect(logOf(r.dir)).not.toContain('systemctl stop vps-pilot-relay');
  });

  it('替换窗口内被 Ctrl+C 中断（SIGINT）：恢复旧规则并重新拉起旧服务', () => {
    commonStubs();
    // 停旧服务时收到 SIGINT（模拟部署中途 Ctrl+C）
    stub(
      'systemctl',
      `echo "systemctl $*" >>"$CASE/log"
if [ "$1" = stop ]; then kill -INT $PPID; fi
exit 0`,
    );
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001' },
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('已恢复旧规则');
    expect(nftFile(r.dir)).toBe('OLD RULES\n');
    expect(exitsFile(r.dir)).toBe('24001 10.0.0.2 25001\n');
    const log = logOf(r.dir);
    expect(log).toContain('systemctl stop vps-pilot-relay');
    expect(log).toContain('systemctl restart vps-pilot-relay');
  });

  it('恢复也失败时报 E_RELAY_RECOVER（明确说转发仍然中断）', () => {
    commonStubs();
    // 所有 restart 都失败：既装不上新规则，也拉不起旧服务
    stub(
      'systemctl',
      'echo "systemctl $*" >>"$CASE/log"; case "$1" in restart) exit 1;; esac; exit 0',
    );
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001' },
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RELAY_RECOVER');
    expect(r.out).toContain('转发仍然中断');
  });

  it('恢复时旧文件回填失败也算恢复失败（E_RELAY_RECOVER），旧规则备份保留在 .bak', () => {
    commonStubs();
    // 停旧服务之后 cp 开始失败（磁盘满 / 权限问题的模拟）
    stub(
      'cp',
      `echo "cp $*" >>"$CASE/log"
if [ -f "$CASE/cp-fail" ]; then exit 1; fi
exec /bin/cp "$@"`,
    );
    stub(
      'systemctl',
      `echo "systemctl $*" >>"$CASE/log"
if [ "$1" = stop ]; then touch "$CASE/cp-fail"; fi
if [ "$1" = restart ] && [ ! -f "$CASE/restarted" ]; then touch "$CASE/restarted"; exit 1; fi
exit 0`,
    );
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001' },
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RELAY_RECOVER');
    expect(r.out).toContain('.bak');
    // 恢复失败时旧规则备份不能被删（人工恢复的唯一副本）
    expect(existsSync(join(r.dir, 'etc', '.bak'))).toBe(true);
  });

  it('替换窗口内被 SIGTERM 中断：恢复旧规则并报错 E_RELAY_INTERRUPTED', () => {
    commonStubs();
    // 停旧服务时收到 SIGTERM（模拟部署中途被终止）
    stub(
      'systemctl',
      `echo "systemctl $*" >>"$CASE/log"
if [ "$1" = stop ]; then kill -TERM $PPID; fi
exit 0`,
    );
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001' },
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RELAY_INTERRUPTED');
    expect(r.out).toContain('已恢复旧规则');
    expect(nftFile(r.dir)).toBe('OLD RULES\n');
    expect(exitsFile(r.dir)).toBe('24001 10.0.0.2 25001\n');
  });

  it('上一次遗留的备份不会被下一次 apply 删掉（改名保留）', () => {
    commonStubs();
    const r = run(
      [RELAY],
      `${setup()}
mkdir -p "$RELAY_DIR/.bak"
printf 'OLD GOOD RULES\\n' >"$RELAY_DIR/.bak/nft.MANUAL"
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001' },
    );
    expect(r.status, r.err).toBe(0);
    const kept = readdirSync(join(r.dir, 'etc')).filter((f) => f.startsWith('.bak.'));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(r.dir, 'etc', kept[0], 'nft.MANUAL'), 'utf8')).toBe(
      'OLD GOOD RULES\n',
    );
  });

  it('成功后没有残留文件（.bak 目录、临时文件都清掉了）', () => {
    commonStubs();
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001' },
    );
    expect(r.status, r.err).toBe(0);
    expect(existsSync(join(r.dir, 'etc', '.bak'))).toBe(false);
    expect(readdirSync(join(r.dir, 'etc')).filter((f) => f.startsWith('.relay-'))).toEqual([]);
    expect(readdirSync(r.dir).filter((f) => f.startsWith('relay.service.'))).toEqual([]);
  });

  it('ufw 放行失败报 E_RELAY_FWD_ALLOW；放行动作发生在新规则加载之后', () => {
    commonStubs();
    stub('iptables', 'echo "-P FORWARD ACCEPT"');
    stub(
      'ufw',
      `echo "ufw $*" >>"$CASE/log"
case "$1" in
  status) echo "Status: active" ;;
  route) [ "$2" = allow ] && exit 1 ;;
esac
exit 0`,
    );
    const r = run(
      [RELAY],
      `${setup()}
${deployed}
step_apply`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001' },
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RELAY_FWD_ALLOW');
    const log = logOf(r.dir);
    // 放行规则在服务重启（新规则加载）之后才写
    expect(log.indexOf('ufw route allow')).toBeGreaterThan(
      log.indexOf('systemctl restart vps-pilot-relay'),
    );
  });
});

describe.skipIf(!hasBash)('relay-forward：verify 逐个出口检查 DNAT 规则', () => {
  const setup = () => `
RELAY_DIR="$CASE/etc"; RELAY_NFT="$RELAY_DIR/relay.nft"; RELAY_UNIT="$CASE/relay.service"; RELAY_SYSCTL="$CASE/fwd.conf"
relay__landing_reachable() { return 0; }
pkg_install() { echo "pkg_install $*" >>"$CASE/log"; }`;

  it('表里缺少第二个出口的 DNAT 规则时 verify 失败（E_RELAY_NOT_LOADED）', () => {
    stub('ss', 'exit 0');
    stub('systemctl', 'exit 0');
    stub('sysctl', 'if [ "$1" = -n ]; then echo 1; fi');
    stub('ufw', 'echo "Status: inactive"');
    stub('iptables', 'echo "-P FORWARD ACCEPT"');
    stub('ip', 'echo "10.0.0.2 via 10.0.0.254 dev eth0 src 10.0.0.77 uid 0"');
    // 表里只有第一个出口的规则
    stub(
      'nft',
      'if [ "$1" = list ]; then echo "fib daddr type local meta l4proto { tcp, udp } th dport 24001 dnat ip to 10.0.0.2:25001"; fi',
    );
    const r = run(
      [RELAY],
      `${setup()}
mkdir -p "$RELAY_DIR"
printf '24001 10.0.0.2 25001\\n24002 10.0.0.3 25001\\n' >"$RELAY_DIR/relay-exits"
step_verify`,
      { ...relayEnv, WITH_EXITS: '24001 10.0.0.2 25001;24002 10.0.0.3 25001' },
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RELAY_NOT_LOADED');
    expect(r.out).toContain('24002');
  });
});

describe.skipIf(!hasBash)('landing-allow-relay：规则文本', () => {
  const env = { WITH_RELAY_ADDRESS: '10.0.0.1', WITH_PORTS: '25001' };

  it('TCP + UDP 只放行中转机来源集合，其余同端口 drop；端口是列表', () => {
    const one = run([ALLOW], 'allow__ruleset "$(allow__relay_set)" "$(allow__port_set)"', env);
    expect(one.out).toContain(
      'meta l4proto { tcp, udp } th dport { 25001 } ip saddr { 10.0.0.1 } accept',
    );
    expect(one.out).toContain('meta l4proto { tcp, udp } th dport { 25001 } drop');
    const two = run([ALLOW], 'allow__port_set', { ...env, WITH_PORTS: '25001, 25002' });
    expect(two.out).toBe('25001, 25002');
  });

  it('来源集合 = 配置地址 ∪ 公网地址 ∪ 出口地址，去重；空值忽略', () => {
    const set = (extra: Record<string, string>) =>
      run([ALLOW], 'allow__relay_set', { ...env, ...extra }).out;
    expect(set({ WITH_RELAY_PUBLIC_IP: '1.1.1.1', WITH_RELAY_EGRESS_IP: '10.0.0.77' })).toBe(
      '10.0.0.1, 1.1.1.1, 10.0.0.77',
    );
    expect(set({ WITH_RELAY_PUBLIC_IP: '10.0.0.1', WITH_RELAY_EGRESS_IP: '' })).toBe('10.0.0.1');
    expect(set({ WITH_RELAY_PUBLIC_IP: '', WITH_RELAY_EGRESS_IP: '1.1.1.1' })).toBe(
      '10.0.0.1, 1.1.1.1',
    );
  });

  it('出口地址是内网地址且落地机在公网：不放行出口地址；落地机也在内网则放行', () => {
    const set = (extra: Record<string, string>) =>
      run([ALLOW], 'allow__relay_set', { ...env, WITH_RELAY_EGRESS_IP: '10.0.0.77', ...extra }).out;
    // 落地机在公网：内网出口地址不放行
    expect(set({ WITH_LANDING_ADDRESS: '8.8.8.8' })).toBe('10.0.0.1');
    for (const priv of ['172.16.0.5', '172.31.255.1', '192.168.1.2', '100.64.0.9', '100.127.1.1']) {
      expect(set({ WITH_LANDING_ADDRESS: '8.8.8.8', WITH_RELAY_EGRESS_IP: priv })).toBe('10.0.0.1');
    }
    // 不是私有段：照常放行
    expect(set({ WITH_LANDING_ADDRESS: '8.8.8.8', WITH_RELAY_EGRESS_IP: '172.32.0.1' })).toBe(
      '10.0.0.1, 172.32.0.1',
    );
    expect(set({ WITH_LANDING_ADDRESS: '8.8.8.8', WITH_RELAY_EGRESS_IP: '100.128.0.1' })).toBe(
      '10.0.0.1, 100.128.0.1',
    );
    // 落地机也在内网：内网出口地址有意义，放行
    expect(set({ WITH_LANDING_ADDRESS: '10.0.0.2' })).toBe('10.0.0.1, 10.0.0.77');
    // 出口地址与配置地址相同时不受影响
    expect(set({ WITH_LANDING_ADDRESS: '8.8.8.8', WITH_RELAY_EGRESS_IP: '10.0.0.1' })).toBe(
      '10.0.0.1',
    );
  });

  it('WITH_RELAY_EGRESS_IP 含逗号分隔多个地址（公网 + 私网）：公网落地机只放行公网项，私网落地机同时放行两项', () => {
    const set = (extra: Record<string, string>) =>
      run([ALLOW], 'allow__relay_set', {
        ...env,
        WITH_RELAY_EGRESS_IP: '192.6.121.92,10.0.0.5',
        ...extra,
      }).out;
    // 公网落地机：只放行公网项 192.6.121.92，过滤私网项 10.0.0.5
    expect(set({ WITH_LANDING_ADDRESS: '8.8.8.8' })).toBe('10.0.0.1, 192.6.121.92');
    // 私网落地机：同时放行两项
    expect(set({ WITH_LANDING_ADDRESS: '10.0.0.2' })).toBe('10.0.0.1, 192.6.121.92, 10.0.0.5');
    // 支持空格、重复项、忽略非法项
    expect(
      set({
        WITH_LANDING_ADDRESS: '10.0.0.2',
        WITH_RELAY_EGRESS_IP: ' 192.6.121.92, not-an-ip, 10.0.0.5, 192.6.121.92 ',
      }),
    ).toBe('10.0.0.1, 192.6.121.92, 10.0.0.5');
  });

  it('公网地址与配置地址不一致时 apply 警告', () => {
    stub('nft', 'exit 0');
    stub('systemctl', 'exit 0');
    const r = run(
      [ALLOW],
      'ALLOW_DIR="$CASE/etc"; ALLOW_NFT="$ALLOW_DIR/a.nft"; ALLOW_UNIT="$CASE/a.service"\npkg_install() { :; }\nstep_apply\ncat "$ALLOW_NFT"',
      { ...env, WITH_RELAY_PUBLIC_IP: '1.1.1.1' },
    );
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('::warn::');
    expect(r.out).toContain('ip saddr { 10.0.0.1, 1.1.1.1 } accept');
  });

  it('端口列表不合法时 apply 报 E_ALLOW_PORTS；无法解析中转机报 E_ALLOW_RESOLVE', () => {
    const r = run([ALLOW], 'step_apply', { ...env, WITH_PORTS: '25001,abc' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_ALLOW_PORTS');
    const r2 = run([ALLOW], 'getent() { return 2; }\nstep_apply', {
      ...env,
      WITH_RELAY_ADDRESS: 'nope.invalid',
    });
    expect(r2.out).toContain('E_ALLOW_RESOLVE');
  });

  it.skipIf(!nftCheckable)('规则文本通过 nft -c', () => {
    const r = run(
      [ALLOW],
      'allow__ruleset "10.0.0.1, 1.1.1.1" "25001, 25002" > "$CASE/a.nft"',
      env,
    );
    const c = spawnSync('unshare', ['-rn', 'nft', '-c', '-f', join(r.dir, 'a.nft')], {
      encoding: 'utf8',
    });
    expect(c.status, c.stderr).toBe(0);
  });

  it('nft -c 校验失败时：报 E_ALLOW_NFT、旧规则文件和 unit 原样不动、无 restart、无临时文件残留', () => {
    const r = run(
      [ALLOW],
      `
mkdir -p "$CASE/etc" "$CASE/bin"
cat <<'EOF' >"$CASE/bin/nft"
#!/bin/sh
echo "nft $*" >>"$CASE/nft.log"
if [ "$1" = "-c" ]; then
  cat "$3" >"$CASE/checked.nft"
  exit 1
fi
exit 0
EOF
cat <<'EOF' >"$CASE/bin/systemctl"
#!/bin/sh
echo "systemctl $*" >>"$CASE/systemctl.log"
exit 0
EOF
chmod +x "$CASE/bin/nft" "$CASE/bin/systemctl"
PATH="$CASE/bin:$PATH"
ALLOW_DIR="$CASE/etc"
ALLOW_NFT="$ALLOW_DIR/landing-allow.nft"
ALLOW_UNIT="$CASE/landing-allow.service"
printf 'old nft content\n' >"$ALLOW_NFT"
printf 'old unit content\n' >"$ALLOW_UNIT"
pkg_install() { :; }
step_apply
`,
      env,
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('::error::E_ALLOW_NFT::');
    expect(readFileSync(join(r.dir, 'etc', 'landing-allow.nft'), 'utf8')).toBe('old nft content\n');
    expect(readFileSync(join(r.dir, 'landing-allow.service'), 'utf8')).toBe('old unit content\n');
    expect(existsSync(join(r.dir, 'systemctl.log'))).toBe(false);
    expect(readFileSync(join(r.dir, 'checked.nft'), 'utf8')).toContain(
      'ip saddr { 10.0.0.1 } accept',
    );
    const leftover = readdirSync(join(r.dir, 'etc')).filter((f) => f !== 'landing-allow.nft');
    expect(leftover).toEqual([]);
  });

  it('nft -c 校验通过时：先校验临时文件再替换正式文件，随后写 unit 并 restart，无临时文件残留', () => {
    const r = run(
      [ALLOW],
      `
mkdir -p "$CASE/etc" "$CASE/bin"
cat <<'EOF' >"$CASE/bin/nft"
#!/bin/sh
echo "nft $*" >>"$CASE/calls.log"
exit 0
EOF
cat <<'EOF' >"$CASE/bin/systemctl"
#!/bin/sh
echo "systemctl $*" >>"$CASE/calls.log"
exit 0
EOF
chmod +x "$CASE/bin/nft" "$CASE/bin/systemctl"
PATH="$CASE/bin:$PATH"
ALLOW_DIR="$CASE/etc"
ALLOW_NFT="$ALLOW_DIR/landing-allow.nft"
ALLOW_UNIT="$CASE/landing-allow.service"
printf 'old nft content\n' >"$ALLOW_NFT"
pkg_install() { :; }
step_apply
`,
      env,
    );
    expect(r.status, r.err).toBe(0);
    expect(readFileSync(join(r.dir, 'etc', 'landing-allow.nft'), 'utf8')).toContain(
      'ip saddr { 10.0.0.1 } accept',
    );
    expect(readFileSync(join(r.dir, 'landing-allow.service'), 'utf8')).toContain(
      'ExecStart=/usr/sbin/nft -f',
    );
    const calls = readFileSync(join(r.dir, 'calls.log'), 'utf8').trim().split('\n');
    expect(calls[0]).toMatch(/^nft -c -f .*\/etc\/\.landing-allow\.nft\./);
    expect(calls.slice(1)).toEqual([
      'systemctl daemon-reload',
      'systemctl enable vps-pilot-landing-allow',
      'systemctl restart vps-pilot-landing-allow',
    ]);
    const leftover = readdirSync(join(r.dir, 'etc')).filter((f) => f !== 'landing-allow.nft');
    expect(leftover).toEqual([]);
  });
});

describe.skipIf(!hasBash)('reset：撤销 relay-landing', () => {
  const body = (baseline: string | null) => `
RESET_UNIT_DIR="$CASE/units"; RESET_FORWARD_SYSCTL="$CASE/fwd.conf"; BASELINE_DIR="$CASE/base"
mkdir -p "$RESET_UNIT_DIR" "$BASELINE_DIR"
touch "$RESET_UNIT_DIR/vps-pilot-relay.service" "$RESET_UNIT_DIR/vps-pilot-landing-allow.service" "$RESET_FORWARD_SYSCTL"
${baseline === null ? '' : `printf 'net.ipv4.ip_forward = ${baseline}\\n' >"$BASELINE_DIR/sysctl.txt"`}
reset__relay_landing`;

  const stubs = () => {
    stub('systemctl', 'echo "systemctl $*" >>"$CASE/log"');
    stub('nft', 'echo "nft $*" >>"$CASE/log"');
    stub('sysctl', 'echo "sysctl $*" >>"$CASE/log"');
  };

  it('停止两个服务、删除两张表、ip_forward 恢复为基线值', () => {
    stubs();
    const r = run([RESET], body('0'));
    expect(r.status, r.err).toBe(0);
    const log = readFileSync(join(r.dir, 'log'), 'utf8');
    expect(log).toContain('systemctl disable --now vps-pilot-relay');
    expect(log).toContain('systemctl disable --now vps-pilot-landing-allow');
    expect(log).toContain('nft delete table ip vps_pilot_relay');
    expect(log).toContain('nft delete table inet vps_pilot_landing');
    expect(log).toContain('sysctl -w net.ipv4.ip_forward=0');
  });

  it('删除 relay-forward 记录的 ufw route 规则（只删记录里的）', () => {
    stubs();
    stub('ufw', 'echo "ufw $*" >>"$CASE/log"');
    const r = run(
      [RESET],
      `RESET_UNIT_DIR="$CASE/none"; RESET_FORWARD_SYSCTL="$CASE/none.conf"
mkdir -p "$VP_STATE_DIR"
printf '10.0.0.2 25001 tcp\\n10.0.0.2 25001 udp\\nbad line\\n' >"$VP_STATE_DIR/fw-route-allow"
reset__relay_landing`,
    );
    expect(r.status, r.err).toBe(0);
    const log = readFileSync(join(r.dir, 'log'), 'utf8');
    expect(log).toContain('ufw --force route delete allow proto tcp to 10.0.0.2 port 25001');
    expect(log).toContain('ufw --force route delete allow proto udp to 10.0.0.2 port 25001');
    expect(log.match(/route delete/g)).toHaveLength(2);
  });

  it('基线是 1 则恢复为 1；基线没有记录则不改并警告', () => {
    stubs();
    expect(readFileSync(join(run([RESET], body('1')).dir, 'log'), 'utf8')).toContain(
      'ip_forward=1',
    );
    const r = run([RESET], body(null));
    expect(r.out).toContain('::warn::');
    expect(
      existsSync(join(r.dir, 'log')) && readFileSync(join(r.dir, 'log'), 'utf8'),
    ).not.toContain('sysctl -w');
  });

  it('没有本工具的服务和 sysctl 文件时不动 ip_forward；OUR_FILES 含所有新文件', () => {
    stubs();
    const r = run(
      [RESET],
      'RESET_UNIT_DIR="$CASE/none"; RESET_FORWARD_SYSCTL="$CASE/none.conf"\nreset__relay_landing\nprintf "%s\\n" "${OUR_FILES[@]}"',
    );
    expect(r.status, r.err).toBe(0);
    expect(
      existsSync(join(r.dir, 'log')) && readFileSync(join(r.dir, 'log'), 'utf8'),
    ).not.toContain('sysctl -w');
    for (const f of [
      '/etc/vps-pilot/relay.nft',
      '/etc/vps-pilot/landing-allow.nft',
      '/etc/systemd/system/vps-pilot-relay.service',
      '/etc/systemd/system/vps-pilot-landing-allow.service',
      '/etc/sysctl.d/90-vps-pilot-forward.conf',
    ]) {
      expect(r.out).toContain(f);
    }
  });
});

describe.skipIf(!hasBash)('reset：还原要真的还原（表 / 规则 / 服务 / 文件）', () => {
  const setup = () => `
RESET_UNIT_DIR="$CASE/units"; RESET_FORWARD_SYSCTL="$CASE/fwd.conf"; BASELINE_DIR="$CASE/base"
mkdir -p "$RESET_UNIT_DIR" "$BASELINE_DIR"
printf 'net.ipv4.ip_forward = 0\\n' >"$BASELINE_DIR/sysctl.txt"`;
  // systemctl：is-active / is-enabled 一律返回“非活动”（表已删、服务已停）
  const stubs = () => {
    stub(
      'systemctl',
      'echo "systemctl $*" >>"$CASE/log"; case "$1" in is-active|is-enabled) exit 1;; esac; exit 0',
    );
    stub('sysctl', 'echo "sysctl $*" >>"$CASE/log"; if [ "$1" = -n ]; then echo 1; fi');
  };
  // 不依赖宿主机的真实状态（开发机上可能装了 3x-ui）
  const hermetic = () => `
reset__xui_ours() { return 1; }
reset__our_files_present() { return 1; }`;
  const logOf = (dir: string) =>
    existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8') : '';

  it('nftables 表删不掉时直接报错（不再当成还原成功）', () => {
    stubs();
    // delete 失败、list 还能看到表：表没删掉
    stub(
      'nft',
      'echo "nft $*" >>"$CASE/log"; if [ "$1" = delete ]; then exit 1; fi; if [ "$1" = list ]; then echo "table ip vps_pilot_relay { }"; fi',
    );
    const r = run([RESET], `${setup()}\nreset__relay_landing`);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RESET_NFT');
  });

  it('verify：中转 / 落地的表还在时报 E_RESET_NFT', () => {
    stubs();
    stub('nft', 'if [ "$1" = list ]; then echo "table ip vps_pilot_relay { }"; fi');
    const r = run([RESET], `${setup()}\n${hermetic()}\nstep_verify`);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RESET_NFT');
  });

  it('verify：FORWARD 链里还有带标记的放行规则时报 E_RESET_FWD', () => {
    stubs();
    stub('nft', 'if [ "$1" = list ]; then exit 1; fi; exit 0');
    stub(
      'iptables',
      'echo "-A FORWARD -d 10.0.0.2 -p tcp --dport 25001 -m comment --comment vps-pilot-relay -j ACCEPT"',
    );
    const r = run([RESET], `${setup()}\n${hermetic()}\nstep_verify`);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RESET_FWD');
  });

  it('verify：ufw 里还有转发放行规则时报 E_RESET_FWD', () => {
    stubs();
    stub('nft', 'if [ "$1" = list ]; then exit 1; fi; exit 0');
    stub('iptables', 'exit 1');
    stub('ufw', 'echo "Status: active"; echo "10.0.0.2 25001/tcp          ALLOW FWD   Anywhere"');
    const r = run(
      [RESET],
      `${setup()}
${hermetic()}
RESET_FW_RULES="route 10.0.0.2 25001 tcp"
step_verify`,
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RESET_FWD');
  });

  it('verify：服务还在运行时报错 E_RESET_UNIT', () => {
    stub(
      'systemctl',
      'echo "systemctl $*" >>"$CASE/log"; if [ "$1" = is-active ]; then exit 0; fi; exit 1',
    );
    stub('sysctl', 'if [ "$1" = -n ]; then echo 1; fi');
    stub('nft', 'if [ "$1" = list ]; then exit 1; fi; exit 0');
    stub('iptables', 'exit 1');
    const r = run([RESET], `${setup()}\n${hermetic()}\nstep_verify`);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('E_RESET_UNIT');
  });

  it('unit 文件不在时也会停掉服务（服务还在跑时表也还在）', () => {
    stubs();
    stub('nft', 'if [ "$1" = list ]; then exit 1; fi; exit 0');
    stub('iptables', 'exit 1');
    const r = run([RESET], `${setup()}\nreset__relay_landing`);
    expect(r.status, r.err).toBe(0);
    const log = logOf(r.dir);
    for (const unit of ['vps-pilot-relay', 'vps-pilot-landing-allow', 'vps-pilot-cdn-allow']) {
      expect(log).toContain(`systemctl disable --now ${unit}`);
    }
  });

  it('apply：清掉 FORWARD 链里带标记的放行规则（服务文件不在时的残留）', () => {
    stubs();
    stub('nft', 'if [ "$1" = list ]; then exit 1; fi; exit 0');
    stub(
      'iptables',
      `echo "iptables $*" >>"$CASE/log"
case "$1" in
  -S) echo "-A FORWARD -d 10.0.0.2 -p tcp --dport 25001 -m comment --comment vps-pilot-relay -j ACCEPT" ;;
esac
exit 0`,
    );
    const r = run([RESET], `${setup()}\nreset__relay_landing`);
    expect(r.status, r.err).toBe(0);
    expect(logOf(r.dir)).toContain(
      'iptables -D FORWARD -d 10.0.0.2 -p tcp --dport 25001 -m comment --comment vps-pilot-relay -j ACCEPT',
    );
  });

  it('ufw 残留：apply 落盘的记录，单独跑 verify 也能查出来（跨进程）', () => {
    stubs();
    stub('nft', 'if [ "$1" = list ]; then exit 1; fi; exit 0');
    stub('iptables', 'exit 1');
    stub('ufw', 'echo "Status: active"; echo "10.0.0.2 25001/tcp          ALLOW FWD   Anywhere"');
    const dir = mkdtempSync(join(tmpdir(), 'vp-reset-keep-'));
    const keep = join(dir, 'fw-rules.txt');
    try {
      // 第一次：apply 里删规则并把条目落盘
      const first = run(
        [RESET],
        `${setup()}
RESET_FW_RULES_KEEP="${keep}"
mkdir -p "$VP_STATE_DIR"
printf '10.0.0.2 25001 tcp\\n' >"$VP_STATE_DIR/fw-route-allow"
reset__fw_route
reset__fw_rules_keep`,
      );
      expect(first.status, first.err).toBe(0);
      expect(existsSync(keep)).toBe(true);
      // 第二次：另一个进程只跑 verify（记录文件还在 → 能查到残留）
      const second = run(
        [RESET],
        `${setup()}
${hermetic()}
RESET_FW_RULES_KEEP="${keep}"
step_verify`,
      );
      expect(second.status).not.toBe(0);
      expect(second.out).toContain('E_RESET_FWD');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('verify 通过后记录文件被删掉（下次不会按旧条目误报残留）', () => {
    stubs();
    stub('nft', 'if [ "$1" = list ]; then exit 1; fi; exit 0');
    stub('iptables', 'exit 1');
    stub('ufw', 'echo "Status: active"');
    // 内核参数与基线一致（基线里 ip_forward = 0）
    stub(
      'sysctl',
      'if [ "$1" = -n ]; then case "$2" in net.ipv4.ip_forward) echo 0;; *) echo 1;; esac; fi',
    );
    const dir = mkdtempSync(join(tmpdir(), 'vp-reset-keep-'));
    const keep = join(dir, 'fw-rules.txt');
    try {
      writeFileSync(keep, 'route 10.0.0.2 25001 tcp\n');
      const r = run(
        [RESET],
        `${setup()}
${hermetic()}
RESET_FW_RULES_KEEP="${keep}"
step_verify
[ -e "${keep}" ] && echo STILL_THERE || echo GONE`,
      );
      expect(r.status, r.err).toBe(0);
      expect(r.out).toContain('GONE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('OUR_FILES 包含 fail2ban 的端口 jail；ssh-key 的 drop-in 单独处理', () => {
    const r = run([RESET], 'printf "%s\\n" "${OUR_FILES[@]}"');
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('/etc/fail2ban/jail.d/vps-pilot-sshd-port.local');
    // drop-in 不在 OUR_FILES 里（删它要先确认还有密码登录）
    expect(r.out).not.toContain('/etc/ssh/sshd_config.d/00-vps-pilot-pubkey.conf');
  });

  it('ssh-key 的 drop-in：只有它多余时才删，否则保留并提示（不能让人失联）', () => {
    stubs();
    stub('nft', 'if [ "$1" = list ]; then exit 1; fi; exit 0');
    stub('iptables', 'exit 1');
    const body = `${setup()}
RESET_PUBKEY_CONF="$CASE/pubkey.conf"
printf 'PubkeyAuthentication yes\\n' >"$RESET_PUBKEY_CONF"
reset__pubkey_dropin
[ -e "$RESET_PUBKEY_CONF" ] && echo STILL_THERE || echo GONE`;
    // 去掉 drop-in 后公钥登录仍然成立 → drop-in 是多余的 → 删掉
    stub('sshd', 'echo "pubkeyauthentication yes"');
    const ok = run([RESET], body);
    expect(ok.status, ok.err).toBe(0);
    expect(ok.out).toContain('GONE');
    // 去掉 drop-in 后公钥登录就不成立 → 保留并警告（删了会失联）
    stub('sshd', 'echo "pubkeyauthentication no"');
    const keep = run([RESET], body);
    expect(keep.status, keep.err).toBe(0);
    expect(keep.out).toContain('STILL_THERE');
    expect(keep.out).toContain('::warn::');
  });

  it('残留的表 / 服务存在时 step_check 不为真（要走 apply 去清理）', () => {
    stubs();
    // 表还在 → 不能判“已满足”，否则 apply 永远不跑，残留清不掉
    stub('nft', 'if [ "$1" = list ]; then echo "table ip vps_pilot_relay { }"; fi');
    stub('iptables', 'exit 1');
    const r = run(
      [RESET],
      `${setup()}
reset__xui_ours() { return 1; }
reset__our_files_present() { return 1; }
if step_check; then echo CHECK_SATISFIED; else echo CHECK_NEEDS_WORK; fi`,
    );
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('CHECK_NEEDS_WORK');
    expect(r.out).not.toContain('CHECK_SATISFIED');
  });

  it('服务还在跑时 step_check 也不为真', () => {
    stub('systemctl', 'if [ "$1" = is-active ]; then exit 0; fi; exit 1');
    stub('sysctl', 'if [ "$1" = -n ]; then echo 1; fi');
    stub('nft', 'if [ "$1" = list ]; then exit 1; fi; exit 0');
    stub('iptables', 'exit 1');
    const r = run(
      [RESET],
      `${setup()}
reset__xui_ours() { return 1; }
reset__our_files_present() { return 1; }
if step_check; then echo CHECK_SATISFIED; else echo CHECK_NEEDS_WORK; fi`,
    );
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('CHECK_NEEDS_WORK');
  });
});

describe.skipIf(!hasBash)('single-3xui 脚本：入站端口参数', () => {
  it('WITH_INBOUND_PORT 优先，没有再退回 IN_INBOUND_PORT', () => {
    const f = 'schemes/single-3xui/steps/add-inbound.sh';
    expect(
      run([f], 'echo "$INB_PORT $INB_TAG"', {
        WITH_INBOUND_PORT: '111',
        IN_INBOUND_PORT: '222',
      }).out.trim(),
    ).toBe('111 vps-pilot-111');
    expect(run([f], 'echo "$INB_PORT"', { IN_INBOUND_PORT: '222' }).out.trim()).toBe('222');
    const h = 'schemes/single-3xui/steps/xray-hardening.sh';
    expect(
      run([h], 'echo "$XH_PORT"', { WITH_INBOUND_PORT: '111', IN_INBOUND_PORT: '222' }).out.trim(),
    ).toBe('111');
  });
});
