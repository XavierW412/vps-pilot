import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

// 这些测试在本机用 bash 执行 lib/os/apt.sh 里生成端口配置 / 回滚脚本的函数，
// systemctl / sshd / ufw 用 PATH 前置的假脚本代替。没有 bash（例如 Windows）时跳过。
const hasBash = spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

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
      `echo 'passwordauthentication no'
for p in $STUB_SSHD_PORTS; do echo "port $p"; done
echo 'listenaddress 0.0.0.0:22'`,
    );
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
});
