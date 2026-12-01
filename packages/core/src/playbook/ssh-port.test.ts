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
import { beforeAll, describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

// 这些测试在本机用 bash 执行 lib/os/apt.sh 里生成端口配置 / 回滚脚本的函数，
// systemctl / sshd / ufw 用 PATH 前置的假脚本代替。没有 bash（例如 Windows）时跳过。
// Windows（Git Bash）下 PATH 分隔符和路径写法不同，这些测试只在 Linux / macOS 上跑。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-sshport-'));
const binDir = join(root, 'bin');

function writeStub(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

let caseNo = 0;

/** 在假环境里执行一段 bash，先 source common.sh 和 apt.sh。 */
function run(body: string, env: Record<string, string> = {}) {
  const state = join(root, `state-${caseNo++}`);
  mkdirSync(state, { recursive: true });
  const jail = join(state, 'f2b.local');
  writeFileSync(jail, '[sshd]\nport = ssh\n');
  const pb = playbooksDir();
  const script = [
    'set -eu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
    // 模式由测试决定，不依赖真机上有没有 sshd-socket-generator
    `os_ssh_listen_mode() { printf '%s' "$STUB_MODE"; }`,
    body,
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      VP_STATE_DIR: state,
      STUB_MODE: 'service',
      STUB_JAIL: jail,
      ...env,
    },
  });
  return { status: r.status, out: r.stdout, err: r.stderr, state, jail };
}

describe.skipIf(!hasBash)('ssh-port：端口配置 / 回滚脚本（lib/os/apt.sh）', () => {
  beforeAll(() => {
    mkdirSync(binDir, { recursive: true });
    // systemctl：is-active 由 STUB_SOCKET 控制；show 输出 STUB_LISTEN；其他一律成功
    writeStub(
      'systemctl',
      `case "$1" in
  show) printf '%s\\n' "$STUB_LISTEN" ;;
  *) exit 0 ;;
esac`,
    );
    // sshd -T：每个端口一行 port，再带一个无关选项
    writeStub(
      'sshd',
      `if [ "$1" = -t ] && [ -n "\${STUB_SSHD_T_FAIL:-}" ]; then exit 1; fi
echo 'passwordauthentication no'
for p in $STUB_SSHD_PORTS; do echo "port $p"; done
echo 'listenaddress 0.0.0.0:22'`,
    );
    writeStub('ss', `printf '%s\\n' "$STUB_SS"`);
    writeStub('ufw', `if [ "$1" = status ]; then echo 'Status: active'; fi`);
  });

  const ports = (mode: string, ...p: string[]) => run(`os_ssh_ports_script ${mode} ${p.join(' ')}`);

  describe('os_ssh_ports_script', () => {
    it('service：写 Port 列表，sshd -t 后 reload ssh，不动 socket', () => {
      const r = ports('service', '2222', '3333');
      expect(r.status).toBe(0);
      expect(r.out).toContain("echo 'Port 2222'");
      expect(r.out).toContain("echo 'Port 3333'");
      expect(r.out).not.toContain("echo 'Port 22'");
      expect(r.out).toContain('sshd -t');
      expect(r.out).toContain('systemctl reload ssh');
      expect(r.out).not.toContain('restart ssh.socket');
      expect(r.out).toContain('rm -f /etc/systemd/system/ssh.socket.d/vps-pilot-port.conf');
      expect(r.out).toContain('/etc/ssh/sshd_config.d/00-vps-pilot-port.conf');
    });

    it('socket-generator：写 Port 列表，daemon-reload + restart ssh.socket（reload 对监听器无效）', () => {
      const r = ports('socket-generator', '22', '3333');
      expect(r.status).toBe(0);
      expect(r.out).toContain("echo 'Port 22'");
      expect(r.out).toContain("echo 'Port 3333'");
      expect(r.out).toContain('systemctl daemon-reload');
      expect(r.out).toContain('systemctl restart ssh.socket');
      expect(r.out).not.toContain('systemctl reload');
    });

    it('socket-dropin：写 ssh.socket drop-in（先清空再逐个 ListenStream），daemon-reload + restart，删除 Port 配置', () => {
      const r = ports('socket-dropin', '2222', '3333');
      expect(r.status).toBe(0);
      expect(r.out).toContain("echo '[Socket]'");
      expect(r.out.indexOf("echo 'ListenStream='")).toBeLessThan(
        r.out.indexOf("echo 'ListenStream=2222'"),
      );
      expect(r.out).toContain("echo 'ListenStream=3333'");
      expect(r.out).not.toContain("echo 'ListenStream=22'");
      expect(r.out).toContain('/etc/systemd/system/ssh.socket.d/vps-pilot-port.conf');
      expect(r.out).toContain('rm -f /etc/ssh/sshd_config.d/00-vps-pilot-port.conf');
      expect(r.out).toContain('systemctl daemon-reload');
      expect(r.out).toContain('systemctl restart ssh.socket');
    });

    it('只有新端口时不含其他端口', () => {
      const r = ports('service', '3333');
      expect(r.out).toContain("echo 'Port 3333'");
      expect(r.out.match(/echo 'Port /g)).toHaveLength(1);
    });

    it('未知模式返回失败', () => {
      expect(ports('bogus', '22').status).not.toBe(0);
    });
  });

  describe('端口集合工具', () => {
    it('os_ssh_ports_union / csv：去重、按数值排序', () => {
      const r = run(`os_ssh_ports_csv 3333 22 2222 22; echo; os_ssh_ports_union 10 9`);
      expect(r.out.split('\n')).toEqual(['22,2222,3333', '9', '10', '']);
    });

    it('os_ssh_actual_ports：service / socket-generator 读 sshd -T 的 port 行', () => {
      const r = run('os_ssh_actual_ports', {
        STUB_MODE: 'socket-generator',
        STUB_SSHD_PORTS: '2222 22',
      });
      expect(r.out).toBe('22\n2222\n');
    });

    it('os_ssh_actual_ports：socket-dropin 读 ssh.socket 的 Listen（IPv4 / IPv6 去重）', () => {
      const listen = [
        'Listen=[::]:22 (Stream)',
        'Listen=0.0.0.0:22 (Stream)',
        'Listen=0.0.0.0:2222 (Stream)',
      ].join('\n');
      const r = run('os_ssh_actual_ports', {
        STUB_MODE: 'socket-dropin',
        STUB_LISTEN: listen,
        STUB_SSHD_PORTS: '9999',
      });
      expect(r.out).toBe('22\n2222\n');
    });
  });

  describe('OLD 旧端口集合', () => {
    it('首次按实际端口计算并保存，重跑沿用（关闭旧端口后实际端口只剩新端口也不会变成 {新}）', () => {
      const r = run(
        `os_ssh_old_ports 3333
echo ---
export STUB_SSHD_PORTS='2222 3333'
os_ssh_old_ports 3333
echo ---
export STUB_SSHD_PORTS='3333'
os_ssh_old_ports 3333
echo ---
cat "$(os_ssh_old_ports_file)"`,
        { STUB_SSHD_PORTS: '2222' },
      );
      expect(r.status).toBe(0);
      expect(r.out).toBe('2222\n---\n2222\n---\n2222\n---\nnew=3333\n2222\n');
    });

    it('保存的是另一个新端口、或实际端口超出范围（陈旧）时重新计算', () => {
      const r = run(
        `os_ssh_old_ports 2222
export STUB_SSHD_PORTS='3333'
echo ---
os_ssh_old_ports 2222`,
        { STUB_SSHD_PORTS: '22' },
      );
      expect(r.out).toBe('22\n---\n3333\n');
    });

    it('新端口在实际端口里：OLD 含新端口（add-port 据此视为无需改端口）', () => {
      const r = run(`os_ssh_old_ports 2222`, { STUB_SSHD_PORTS: '22 2222' });
      expect(r.out).toBe('22\n2222\n');
    });

    it('算不出实际端口时返回失败', () => {
      const r = run(`os_ssh_old_ports 2222`, { STUB_SSHD_PORTS: '' });
      expect(r.status).not.toBe(0);
    });

    it('os_ssh_old_ports_saved：新端口不一致时视为没有', () => {
      const r = run(`os_ssh_old_ports 3333 >/dev/null; os_ssh_old_ports_saved 4444`, {
        STUB_SSHD_PORTS: '22',
      });
      expect(r.status).not.toBe(0);
    });
  });

  describe('drop-old-port 的回滚脚本', () => {
    const rollback = (mode: string, oldPorts: string) =>
      run(
        `source '${join(playbooksDir(), 'common', 'ssh-port', 'drop-old-port.sh')}'
F2B_PORT_JAIL="$STUB_JAIL"
ROLLBACK_SCRIPT="$VP_STATE_DIR/rollback.sh"
os_ssh_old_ports 3333 >/dev/null
drop__load_old
drop__write_rollback_script
cat "$ROLLBACK_SCRIPT"`,
        {
          STUB_MODE: mode,
          STUB_SSHD_PORTS: oldPorts,
          STUB_LISTEN: oldPorts
            .split(' ')
            .map((p) => `Listen=0.0.0.0:${p} (Stream)`)
            .join('\n'),
          WITH_NEW_PORT: '3333',
        },
      );

    it('恢复 OLD ∪ {新}：ufw 放行每个旧端口、fail2ban 端口、service 模式 reload', () => {
      const r = rollback('service', '22 2222');
      expect(r.status).toBe(0);
      expect(r.out.startsWith('#!/bin/sh')).toBe(true);
      expect(r.out).toMatch(/ufw allow 22\/tcp \|\| true/);
      expect(r.out).toMatch(/ufw allow 2222\/tcp \|\| true/);
      expect(r.out).not.toMatch(/ufw allow 3333\/tcp/);
      expect(r.out).toContain("echo 'port = 22,2222,3333'");
      expect(r.out).toContain('fail2ban-client reload');
      for (const p of ['22', '2222', '3333']) expect(r.out).toContain(`echo 'Port ${p}'`);
      expect(r.out).toContain('systemctl reload ssh');
    });

    it('旧端口不是 22 时不会写死 22', () => {
      const r = rollback('socket-generator', '2222');
      expect(r.out).not.toMatch(/ufw allow 22\/tcp/);
      expect(r.out).not.toContain("echo 'Port 22'");
      expect(r.out).toContain("echo 'port = 2222,3333'");
      expect(r.out).toContain("echo 'Port 2222'");
      expect(r.out).toContain("echo 'Port 3333'");
      expect(r.out).toContain('systemctl daemon-reload');
      expect(r.out).toContain('systemctl restart ssh.socket');
    });

    it('socket-dropin 模式：写 drop-in 并 restart ssh.socket', () => {
      const r = rollback('socket-dropin', '22');
      expect(r.out).toContain("echo 'ListenStream=22'");
      expect(r.out).toContain("echo 'ListenStream=3333'");
      expect(r.out).toContain('systemctl restart ssh.socket');
    });
  });

  describe('os_ssh_actual_ports：并入实际监听', () => {
    it('service 模式并入 ss 里 sshd 进程监听的端口，忽略其他进程', () => {
      const ss = [
        'LISTEN 0 128 0.0.0.0:2222 0.0.0.0:* users:(("sshd",pid=1,fd=3))',
        'LISTEN 0 128 [::]:2222 [::]:* users:(("sshd",pid=1,fd=4))',
        'LISTEN 0 128 0.0.0.0:443 0.0.0.0:* users:(("x-ui",pid=2,fd=3))',
      ].join('\n');
      const r = run('os_ssh_actual_ports', { STUB_SSHD_PORTS: '22', STUB_SS: ss });
      expect(r.out).toBe('22\n2222\n');
    });

    it('socket-generator 模式并入 ssh.socket 的 Listen（厂商 drop-in 覆盖的端口）', () => {
      const r = run('os_ssh_actual_ports', {
        STUB_MODE: 'socket-generator',
        STUB_SSHD_PORTS: '22',
        STUB_LISTEN: 'Listen=0.0.0.0:2200 (Stream)',
      });
      expect(r.out).toBe('22\n2200\n');
    });
  });

  // 加载步骤脚本，用可控的假 vp_port_listening 等替身执行步骤函数。
  const step = (file: string, body: string, env: Record<string, string> = {}) =>
    run(
      `source '${join(playbooksDir(), 'common', 'ssh-port', file)}'
vp_port_listening() { local p; for p in $STUB_LISTENING; do if [ "$p" = "$1" ]; then return 0; fi; done; return 1; }
vp_wait_until() { shift 2; "$@"; }
vp_rollback_pending() { return 1; }
vp_schedule_rollback() { echo "SCHEDULED $1"; }
vp_cancel_rollback() { echo "CANCELLED $1"; }
fw_is_active() { return 1; }
F2B_PORT_JAIL="$STUB_JAIL"
ROLLBACK_SCRIPT="$VP_STATE_DIR/rollback.sh"
${body}`,
      { WITH_NEW_PORT: '3333', STUB_SSHD_PORTS: '22', STUB_LISTENING: '22', ...env },
    );

  describe('add-port', () => {
    const apply = (env: Record<string, string>, extra = '') =>
      step(
        'add-port.sh',
        `f2b__installed() { return 1; }
os_ssh_apply_ports() { echo "APPLY $*"; }
os_ssh_revert_ports() { echo REVERTED; }
${extra}
step_apply`,
        env,
      );

    it('其他配置里还有 Port 行：恢复配置并报 E_SSH_PORT_OTHER_CONFIG', () => {
      const r = apply(
        { STUB_LISTENING: '22 3333' },
        `os_ssh_other_port_lines() { echo '/etc/ssh/sshd_config.d/50-x.conf:12:Port 22'; }`,
      );
      expect(r.status).toBe(1);
      expect(r.out).toContain('APPLY 22 3333');
      expect(r.out).toContain('REVERTED');
      expect(r.out).toMatch(
        /::error::E_SSH_PORT_OTHER_CONFIG::.*\/etc\/ssh\/sshd_config.d\/50-x.conf:12:Port 22/,
      );
    });

    describe('主配置里的 Port 行（厂商镜像）', () => {
      const original = '# header\nInclude /etc/ssh/sshd_config.d/*.conf\nPort 22\nUsePAM yes\n';
      const mainCase = (extra: string, env: Record<string, string> = {}, content = original) => {
        const main = join(root, `main-${caseNo++}`);
        writeFileSync(main, content);
        const r = apply(
          {
            STUB_LISTENING: '22 3333',
            STUB_SSHD_PORTS: '22 3333',
            OS_SSH_MAIN_CONFIG: main,
            ...env,
          },
          `os_ssh_old_ports() { echo 22; }
${extra.replaceAll('MAIN', main)}`,
        );
        return { ...r, main, backup: join(r.state, 'sshd_config.before-port') };
      };
      const mainLines = `os_ssh_other_port_lines() { if grep -E '^[[:space:]]*Port ' "MAIN" >/dev/null; then echo "MAIN:3:Port 22"; fi; }`;

      it('只在主配置、端口在 OLD 里：注释并备份，不报错', () => {
        const r = mainCase(mainLines);
        expect(r.status).toBe(0);
        expect(r.out).toContain('APPLY 22 3333');
        expect(r.out).not.toContain('::error::');
        expect(readFileSync(r.main, 'utf8')).toBe(
          original.replace('Port 22', '# vps-pilot: Port 22'),
        );
        expect(readFileSync(r.backup, 'utf8')).toBe(original);
      });

      it('Port 行在 drop-in 里：仍报 E_SSH_PORT_OTHER_CONFIG，主配置不动', () => {
        const r = mainCase(
          `os_ssh_other_port_lines() { echo '/etc/ssh/sshd_config.d/50-x.conf:1:Port 22'; }`,
        );
        expect(r.out).toContain('::error::E_SSH_PORT_OTHER_CONFIG::');
        expect(readFileSync(r.main, 'utf8')).toBe(original);
        expect(existsSync(r.backup)).toBe(false);
      });

      it('主配置和 drop-in 都有：不动主配置', () => {
        const r = mainCase(
          `os_ssh_other_port_lines() { echo "MAIN:3:Port 22"; echo '/etc/ssh/sshd_config.d/50-x.conf:1:Port 22'; }`,
        );
        expect(r.out).toContain('E_SSH_PORT_OTHER_CONFIG');
        expect(readFileSync(r.main, 'utf8')).toBe(original);
      });

      it('主配置的端口不在 OLD 里：仍报 E_SSH_PORT_OTHER_CONFIG', () => {
        const r = mainCase(
          `os_ssh_other_port_lines() { echo "MAIN:3:Port 4444"; }`,
          {},
          original.replace('Port 22', 'Port 4444'),
        );
        expect(r.out).toContain('::error::E_SSH_PORT_OTHER_CONFIG::');
        expect(readFileSync(r.main, 'utf8')).toContain('\nPort 4444\n');
        expect(existsSync(r.backup)).toBe(false);
      });

      it('重跑幂等：备份不被覆盖，注释不重复', () => {
        const r1 = mainCase(mainLines);
        expect(r1.status).toBe(0);
        const commented = readFileSync(r1.main, 'utf8');
        // 第二次：主配置已无未注释的 Port 行；备份已存在，内容保持原样
        const again = apply(
          { STUB_LISTENING: '22 3333', STUB_SSHD_PORTS: '22 3333', OS_SSH_MAIN_CONFIG: r1.main },
          `os_ssh_old_ports() { echo 22; }
${mainLines.replaceAll('MAIN', r1.main)}
mkdir -p "$VP_STATE_DIR"; printf 'ORIGINAL' > "$VP_STATE_DIR/sshd_config.before-port"
os_ssh_main_port_fix 22; os_ssh_main_port_fix 22`,
        );
        expect(again.status).toBe(0);
        expect(readFileSync(r1.main, 'utf8')).toBe(commented);
        expect(commented.match(/# vps-pilot: /g)).toHaveLength(1);
        expect(readFileSync(join(again.state, 'sshd_config.before-port'), 'utf8')).toBe('ORIGINAL');
      });

      it('已有备份时再次注释不覆盖备份', () => {
        const r = mainCase(
          `mkdir -p "$VP_STATE_DIR"; printf 'ORIGINAL' > "$VP_STATE_DIR/sshd_config.before-port"
${mainLines}`,
        );
        expect(r.status).toBe(0);
        expect(readFileSync(r.backup, 'utf8')).toBe('ORIGINAL');
      });

      it('sshd -t 失败：主配置从备份还原并报 E_SSHD_CONFIG', () => {
        const r = mainCase(mainLines, { STUB_SSHD_T_FAIL: '1' });
        expect(r.status).toBe(1);
        expect(r.out).toContain('::error::E_SSHD_CONFIG::');
        expect(r.out).not.toContain('APPLY');
        expect(readFileSync(r.main, 'utf8')).toBe(original);
      });

      it('应用失败：主配置从备份还原', () => {
        const r = mainCase(`${mainLines}\nos_ssh_apply_ports() { return 1; }`);
        expect(r.status).toBe(1);
        expect(r.out).toContain('::error::E_SSHD_CONFIG::');
        expect(readFileSync(r.main, 'utf8')).toBe(original);
      });
    });

    it('实际监听多出我们没写的端口：同样恢复并报错', () => {
      const r = apply(
        { STUB_LISTENING: '22 3333', STUB_SSHD_PORTS: '22 4444' },
        `os_ssh_old_ports() { echo 22; }
os_ssh_other_port_lines() { :; }`,
      );
      expect(r.status).toBe(1);
      expect(r.out).toContain('REVERTED');
      expect(r.out).toMatch(/E_SSH_PORT_OTHER_CONFIG::.*多出的监听端口：4444/);
    });

    it('没有多余端口：不恢复，不报错', () => {
      const r = apply(
        { STUB_LISTENING: '22 3333', STUB_SSHD_PORTS: '22 3333' },
        `os_ssh_old_ports() { echo 22; }
os_ssh_other_port_lines() { :; }`,
      );
      expect(r.status).toBe(0);
      expect(r.out).not.toContain('REVERTED');
      expect(r.out).not.toContain('::error::');
    });

    it('当前连接端口不在 OLD 里：任何改动之前报 E_SSH_PORT_OLD_UNKNOWN', () => {
      const r = apply({ WITH_CURRENT_PORT: '2200' });
      expect(r.status).toBe(1);
      expect(r.out).toContain('::error::E_SSH_PORT_OLD_UNKNOWN::');
      expect(r.out).not.toContain('APPLY');
    });

    it('当前连接端口在 OLD 里：继续（本机记录已是新端口的重跑也放行）', () => {
      const extra = `os_ssh_old_ports() { echo 22; }
os_ssh_other_port_lines() { :; }`;
      for (const cur of ['22', '3333']) {
        const r = apply(
          { WITH_CURRENT_PORT: cur, STUB_LISTENING: '22 3333', STUB_SSHD_PORTS: '22 3333' },
          extra,
        );
        expect(r.out).not.toContain('E_SSH_PORT_OLD_UNKNOWN');
        expect(r.out).toContain('APPLY 22 3333');
      }
    });
  });

  describe('drop-old-port 应用失败', () => {
    const drop = (listening: string) =>
      step(
        'drop-old-port.sh',
        `os_ssh_old_ports 3333 >/dev/null
os_ssh_apply_ports() { return 1; }
step_apply`,
        { STUB_LISTENING: listening },
      );

    it('配置恢复后 OLD ∪ {新} 都在监听：取消回滚', () => {
      const r = drop('22 3333');
      expect(r.status).toBe(1);
      expect(r.out).toContain('SCHEDULED sshport');
      expect(r.out).toContain('CANCELLED sshport');
      expect(r.out).toContain('::error::E_SSHD_CONFIG::');
    });

    it('恢复后仍有端口没监听：保留回滚任务', () => {
      const r = drop('3333');
      expect(r.status).toBe(1);
      expect(r.out).toContain('SCHEDULED sshport');
      expect(r.out).not.toContain('CANCELLED');
      expect(r.out).toMatch(/E_SSHD_CONFIG::.*保留自动回滚/);
    });
  });

  describe('confirm', () => {
    const confirm = (old: string, newPort: string, listening: string) =>
      step(
        'confirm.sh',
        `os_ssh_old_ports ${newPort} >/dev/null
step_verify; echo VERIFIED`,
        { WITH_NEW_PORT: newPort, STUB_SSHD_PORTS: old, STUB_LISTENING: listening },
      );

    it('正常：旧端口已关、新端口在监听', () => {
      const r = confirm('22', '3333', '3333');
      expect(r.out).toContain('VERIFIED');
    });

    it('旧端口重新监听（回滚已触发）：E_SSH_PORT_ROLLED_BACK 并提示 --from', () => {
      const r = confirm('22', '3333', '22 3333');
      expect(r.status).toBe(1);
      expect(r.out).toMatch(/E_SSH_PORT_ROLLED_BACK::.*--from common\/ssh-port\/drop-old-port/);
    });

    it('新端口没监听：E_SSH_PORT_ROLLED_BACK', () => {
      const r = confirm('22', '3333', '22');
      expect(r.out).toContain('E_SSH_PORT_ROLLED_BACK');
    });

    it('新端口本来就在 OLD 里：22 仍在监听也直接通过（不会死循环）', () => {
      const r = confirm('22 2222', '2222', '22 2222');
      expect(r.status).toBe(0);
      expect(r.out).toContain('VERIFIED');
    });
  });
});
