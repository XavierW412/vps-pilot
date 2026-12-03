import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

// N1-3：持久回滚定时器（重启后不丢），以及 reset 对残留回滚 unit / 脚本的清理。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-rollback-'));
let caseNo = 0;

function makeCase(body: string, extraEnv: Record<string, string> = {}) {
  const dir = join(root, `case-${caseNo++}`);
  const binDir = join(dir, 'bin');
  const systemdDir = join(dir, 'systemd');
  const stateDir = join(dir, 'state');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(systemdDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  // 模拟 systemctl：用状态文件记录 active / enabled 状态和全部调用参数
  writeFileSync(
    join(binDir, 'systemctl'),
    `#!/bin/sh
echo "systemctl $*" >>"$CASE_DIR/systemctl.log"
case "$1" in
  enable)
    # systemctl enable --now <unit>
    unit="$3"
    : >"$CASE_DIR/enabled.$unit"
    : >"$CASE_DIR/active.$unit"
    ;;
  disable)
    # systemctl disable --now <unit> 或 systemctl disable <unit>
    if [ "$2" = "--now" ]; then
      unit="$3"
      rm -f "$CASE_DIR/enabled.$unit" "$CASE_DIR/active.$unit"
    else
      unit="$2"
      rm -f "$CASE_DIR/enabled.$unit"
    fi
    ;;
  stop)
    rm -f "$CASE_DIR/active.$2"
    ;;
  is-active)
    [ -f "$CASE_DIR/active.$3" ] && exit 0 || exit 3
    ;;
  is-enabled)
    [ -f "$CASE_DIR/enabled.$3" ] && exit 0 || exit 1
    ;;
esac
exit 0
`,
  );
  chmodSync(join(binDir, 'systemctl'), 0o755);

  const pb = playbooksDir();
  const script = ['set -eEu -o pipefail', `source '${join(pb, 'lib', 'common.sh')}'`, body].join(
    '\n',
  );

  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      CASE_DIR: dir,
      VP_STATE_DIR: stateDir,
      VP_SYSTEMD_DIR: systemdDir,
      ...extraEnv,
    },
  });

  const log = () => {
    try {
      return readFileSync(join(dir, 'systemctl.log'), 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  return { status: r.status, out: r.stdout, err: r.stderr, dir, systemdDir, stateDir, log };
}

describe.skipIf(!hasBash)('lib/common.sh：持久回滚定时器', () => {
  it('安排简单命令：生成 0700 脚本、service、Persistent=true timer，并 enable --now', () => {
    const r = makeCase('vp_schedule_rollback firewall 300 /usr/sbin/ufw --force disable');
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(r.out).toContain('::fact::rollback_unit_firewall=vps-pilot-rollback-firewall');

    const scriptPath = join(r.stateDir, 'rollback', 'firewall.sh');
    const servicePath = join(r.systemdDir, 'vps-pilot-rollback-firewall.service');
    const timerPath = join(r.systemdDir, 'vps-pilot-rollback-firewall.timer');

    expect(existsSync(scriptPath)).toBe(true);
    expect(statSync(scriptPath).mode & 0o777).toBe(0o700);
    const scriptBody = readFileSync(scriptPath, 'utf8');
    expect(scriptBody).toContain('/usr/sbin/ufw --force disable');
    const syn = spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
    expect(syn.status, syn.stderr).toBe(0);

    const svcBody = readFileSync(servicePath, 'utf8');
    expect(svcBody).toContain('Type=oneshot');
    expect(svcBody).toContain(`ExecStart=/bin/bash "${scriptPath}"`);
    expect(svcBody).not.toContain('ufw --force disable');

    const timerBody = readFileSync(timerPath, 'utf8');
    expect(timerBody).toMatch(/^OnCalendar=\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/m);
    expect(timerBody).toContain('Persistent=true');
    expect(timerBody).toContain('RemainAfterElapse=no');
    expect(timerBody).toContain('AccuracySec=1s');
    expect(timerBody).toContain('Unit=vps-pilot-rollback-firewall.service');
    expect(timerBody).toContain('WantedBy=timers.target');

    const calls = r.log();
    expect(calls).toContain('systemctl daemon-reload');
    expect(calls).toContain('systemctl enable --now vps-pilot-rollback-firewall.timer');
  });

  it('安排含空格/引号/操作符的复杂命令：bash -n 通过且实际执行不破坏参数，并自动清理', () => {
    const r = makeCase(
      `vp_schedule_rollback sshd 120 /bin/sh -c 'printf "%s\\n" "hello world" > "'"$CASE_DIR"'/ran.txt" && echo ok >> "'"$CASE_DIR"'/ran.txt"'`,
    );
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);

    const scriptPath = join(r.stateDir, 'rollback', 'sshd.sh');
    const servicePath = join(r.systemdDir, 'vps-pilot-rollback-sshd.service');
    const timerPath = join(r.systemdDir, 'vps-pilot-rollback-sshd.timer');

    expect(spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' }).status).toBe(0);
    // service 里绝不拼入命令文本
    expect(readFileSync(servicePath, 'utf8')).not.toContain('hello world');

    // 直接执行回滚脚本，验证命令确实执行且随后清理 unit 与自身脚本，并停止 timer
    const execRes = spawnSync('/bin/bash', [scriptPath], {
      encoding: 'utf8',
      env: {
        PATH: `${join(r.dir, 'bin')}:${process.env.PATH ?? ''}`,
        CASE_DIR: r.dir,
      },
    });
    expect(execRes.status, execRes.stderr).toBe(0);
    expect(readFileSync(join(r.dir, 'ran.txt'), 'utf8')).toBe('hello world\nok\n');
    expect(existsSync(timerPath)).toBe(false);
    expect(existsSync(servicePath)).toBe(false);
    expect(existsSync(scriptPath)).toBe(false);
    expect(existsSync(join(r.dir, 'active.vps-pilot-rollback-sshd.timer'))).toBe(false);
    expect(existsSync(join(r.dir, 'enabled.vps-pilot-rollback-sshd.timer'))).toBe(false);
  });

  it('vp_rollback_pending 在 active 或 enabled 时返回 0；vp_cancel_rollback 后全部清理且返回非 0', () => {
    const r = makeCase(`
vp_schedule_rollback firewall 300 /usr/sbin/ufw --force disable
vp_rollback_pending firewall
echo "pending_after_schedule=$?"
rm -f "$CASE_DIR/active.vps-pilot-rollback-firewall.timer"
vp_rollback_pending firewall
echo "pending_enabled_only=$?"
vp_cancel_rollback firewall
set +e
vp_rollback_pending firewall
echo "pending_after_cancel=$?"
`);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(r.out).toContain('pending_after_schedule=0');
    expect(r.out).toContain('pending_enabled_only=0');
    expect(r.out).toContain('pending_after_cancel=1');
    expect(existsSync(join(r.stateDir, 'rollback', 'firewall.sh'))).toBe(false);
    expect(existsSync(join(r.systemdDir, 'vps-pilot-rollback-firewall.service'))).toBe(false);
    expect(existsSync(join(r.systemdDir, 'vps-pilot-rollback-firewall.timer'))).toBe(false);
    expect(r.log()).toContain('systemctl disable --now vps-pilot-rollback-firewall.timer');
  });

  it('非法参数时报错 E_ROLLBACK_ARGS', () => {
    const r = makeCase('vp_schedule_rollback "../bad" 300 true');
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_ROLLBACK_ARGS::');
  });
});

describe.skipIf(!hasBash)('reset.sh：清理残留持久回滚 unit 与脚本', () => {
  it('残留 vps-pilot-rollback-* unit 时 step_check 返回 1、apply 全部清理、verify 通过', () => {
    const pb = playbooksDir();
    const r = makeCase(
      `
source '${join(pb, 'lib', 'os', 'apt.sh')}'
source '${join(pb, 'schemes', 'reset', 'steps', 'reset.sh')}'
RESET_UNIT_DIR="$VP_SYSTEMD_DIR"
RESET_FORWARD_SYSCTL="$CASE_DIR/fwd.conf"
RESET_HY2_DIR="$CASE_DIR/hy2"
RESET_CDN_DIR="$CASE_DIR/cdn"
RESET_PUBKEY_CONF="$CASE_DIR/pubkey"
RESET_FW_RULES_KEEP="$CASE_DIR/fw-rules.txt"
BASELINE_DIR="$CASE_DIR/base"
OUR_FILES=()
reset__swap() { :; }
reset__firewall() { :; }
reset__cert_dirs() { :; }
reset__exit_fingerprint() { :; }
reset__relay_landing() { :; }
reset__auto_upgrades() { :; }
reset__timezone() { :; }
reset__purge_new_packages() { :; }
reset__xui_ours() { return 1; }
reset__xui_present() { return 1; }
nft() { return 1; }
iptables() { return 1; }
sysctl() { return 0; }
mkdir -p "$BASELINE_DIR" "$VP_SYSTEMD_DIR/timers.target.wants" "$VP_STATE_DIR/rollback"
: >"$VP_SYSTEMD_DIR/vps-pilot-rollback-firewall.timer"
: >"$VP_SYSTEMD_DIR/vps-pilot-rollback-firewall.service"
: >"$VP_SYSTEMD_DIR/timers.target.wants/vps-pilot-rollback-firewall.timer"
: >"$VP_STATE_DIR/rollback/firewall.sh"
if step_check; then echo "check=0"; else echo "check=1"; fi
step_apply
step_verify
`,
    );
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(r.out).toContain('check=1');
    expect(existsSync(join(r.systemdDir, 'vps-pilot-rollback-firewall.timer'))).toBe(false);
    expect(existsSync(join(r.systemdDir, 'vps-pilot-rollback-firewall.service'))).toBe(false);
    expect(
      existsSync(join(r.systemdDir, 'timers.target.wants', 'vps-pilot-rollback-firewall.timer')),
    ).toBe(false);
    expect(existsSync(join(r.stateDir, 'rollback', 'firewall.sh'))).toBe(false);
  });
});
