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
import { playbooksDir } from '../app.js';

// 现状模式相关剧本函数的本机测试：snapshot 写 inventory.env、inventory 解析 ss、reset 判断 3x-ui 归属。
// 用 PATH 前置的假命令代替真实系统命令；没有 bash（或 Windows）时跳过。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-existing-'));
const binDir = join(root, 'bin');
mkdirSync(binDir, { recursive: true });

function writeStub(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

let caseNo = 0;

/** 在假环境里执行：先 source common.sh 和指定的剧本文件，再跑 body。开启 -E 和 ERR trap，和 vp_main 一致。 */
function run(scriptRel: string, body: string, env: Record<string, string> = {}) {
  const dir = join(root, `case-${caseNo++}`);
  mkdirSync(dir, { recursive: true });
  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `trap 'echo "ERR trap at line $LINENO" >&2' ERR`,
    `source '${join(pb, scriptRel)}'`,
    body,
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      HOME: dir,
      VP_STATE_DIR: join(dir, 'state'),
      ...env,
    },
  });
  return { status: r.status, out: r.stdout, err: r.stderr, dir };
}

describe.skipIf(!hasBash)('baseline/snapshot：inventory.env', () => {
  it('没有 FACT_INV_* 时不失败，生成空文件', () => {
    const dir = join(root, 'inv-empty');
    mkdirSync(dir, { recursive: true });
    const out = join(dir, 'inventory.env');
    const r = run('common/baseline/snapshot.sh', `baseline__write_inventory '${out}'`);
    expect(r.status, r.err).toBe(0);
    expect(r.err).not.toContain('ERR trap');
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out, 'utf8')).toBe('');
  });

  it('有 FACT_INV_* 时写成 键=值', () => {
    const dir = join(root, 'inv-some');
    mkdirSync(dir, { recursive: true });
    const out = join(dir, 'inventory.env');
    const r = run('common/baseline/snapshot.sh', `baseline__write_inventory '${out}'`, {
      FACT_INV_3XUI: '1',
      FACT_INV_UFW: 'active',
      FACT_OTHER: 'x',
    });
    expect(r.status, r.err).toBe(0);
    expect(readFileSync(out, 'utf8').split('\n').filter(Boolean).sort()).toEqual([
      'FACT_INV_3XUI=1',
      'FACT_INV_UFW=active',
    ]);
  });
});

describe.skipIf(!hasBash)('probe/inventory：ss 解析', () => {
  const SS = [
    'LISTEN 0 4096 127.0.0.1:631 0.0.0.0:* users:(("cupsd",pid=1,fd=7))',
    'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=2,fd=3))',
    'LISTEN 0 128 [::]:22 [::]:* users:(("sshd",pid=2,fd=4))',
    'LISTEN 0 4096 *:443 *:* users:(("xray-linux-amd6",pid=3,fd=9))',
    'LISTEN 0 128 [::ffff:127.0.0.1]:8080 [::]:* users:(("java",pid=4,fd=1))',
    'LISTEN 0 128 [::1]:25 [::]:* users:(("master",pid=6,fd=1))',
    'LISTEN 0 128 0.0.0.0:9000 0.0.0.0:* users:(("tor client",pid=5,fd=2))',
    'LISTEN 0 128 0.0.0.0:5000 0.0.0.0:* users:(("foo,bar",pid=7,fd=2))',
    'LISTEN 0 128 0.0.0.0:7000 0.0.0.0:*',
  ].join('\n');

  it('端口去重升序；进程名取第一列之后整段；回环地址（含 ::ffff:127.）被排除', () => {
    writeStub('ss', `cat <<'EOF'\n${SS}\nEOF`);
    const r = run(
      'common/probe/inventory.sh',
      'inventory__collect; echo "PORTS=$INV_TCP_PORTS"; echo "OWNERS=$INV_TCP_OWNERS"',
    );
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('PORTS=22,443,5000,7000,9000\n');
    expect(r.out).toContain(
      'OWNERS=22:sshd,443:xray-linux-amd6,5000:foo bar,7000:?,9000:tor client\n',
    );
  });
});

describe.skipIf(!hasBash)('reset：reset__xui_ours', () => {
  /** 准备基线 inventory.env 与（可选）安装标记，返回 xui_ours 的退出码。 */
  function ours(opts: { inv3xui?: string; marker: boolean; present?: boolean }): number | null {
    const dir = join(root, `ours-${caseNo++}`);
    const base = join(dir, 'baseline');
    const state = join(dir, 'state');
    mkdirSync(base, { recursive: true });
    mkdirSync(state, { recursive: true });
    if (opts.inv3xui !== undefined) {
      writeFileSync(join(base, 'inventory.env'), `FACT_INV_3XUI=${opts.inv3xui}\n`);
    }
    if (opts.marker) writeFileSync(join(state, 'xui-installed'), '1\n');
    const r = run(
      'schemes/reset/steps/reset.sh',
      [
        `BASELINE_DIR='${base}'`,
        `reset__xui_present() { return ${opts.present === false ? 1 : 0}; }`,
        'if reset__xui_ours; then echo OURS; else echo NOT; fi',
      ].join('\n'),
      { VP_STATE_DIR: state },
    );
    expect(r.status, r.err).toBe(0);
    return r.out.trim() === 'OURS' ? 0 : 1;
  }

  it('基线时原来就有 3x-ui 且没有标记：不是本工具的', () => {
    expect(ours({ inv3xui: '1', marker: false })).toBe(1);
  });
  it('基线时原来就有，但有本工具的安装标记：算本工具的', () => {
    expect(ours({ inv3xui: '1', marker: true })).toBe(0);
  });
  it('基线时没有 3x-ui：算本工具的', () => {
    expect(ours({ inv3xui: '0', marker: false })).toBe(0);
  });
  it('没有 inventory.env（旧基线）：按原逻辑算本工具的', () => {
    expect(ours({ marker: false })).toBe(0);
  });
  it('3x-ui 不存在：不是', () => {
    expect(ours({ inv3xui: '0', marker: true, present: false })).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 第二轮复审补充的测试：安装标记、fw_allows_tcp_anywhere、reset 防火墙、inb__fw_open、inv_3xui_ours
// ---------------------------------------------------------------------------

/** 假 ufw：status 输出取自 $UFW_STATUS_FILE；其余调用写进 $UFW_LOG。 */
function writeFakeUfw() {
  writeStub(
    'ufw',
    [
      'if [ "$1" = status ]; then cat "$UFW_STATUS_FILE"; exit 0; fi',
      'echo "ufw $*" >> "$UFW_LOG"',
    ].join('\n'),
  );
}

/** 准备假 ufw 的环境变量与文件，返回 env 和读日志函数。 */
function ufwEnv(status: string) {
  writeFakeUfw();
  const dir = join(root, `ufw-${caseNo++}`);
  mkdirSync(dir, { recursive: true });
  const statusFile = join(dir, 'status');
  const log = join(dir, 'log');
  writeFileSync(statusFile, status);
  writeFileSync(log, '');
  return {
    env: { UFW_STATUS_FILE: statusFile, UFW_LOG: log },
    log: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

const APT = `source '${join(playbooksDir(), 'lib', 'os', 'apt.sh')}'`;
const UFW_ACTIVE = 'Status: active\n\nTo   Action   From\n--   ------   ----\n';

describe.skipIf(!hasBash)('install-3xui：安装标记', () => {
  const script = 'schemes/single-3xui/steps/install-3xui.sh';

  it('没有标记时 check 返回 1（即使二进制、版本、服务都满足）', () => {
    writeStub('systemctl', 'exit 0');
    const dir = join(root, `xui-${caseNo++}`);
    mkdirSync(dir, { recursive: true });
    const bin = join(dir, 'x-ui');
    writeFileSync(bin, '#!/bin/sh\necho v3.12.0\n');
    chmodSync(bin, 0o755);
    const r = run(script, `XUI_BIN='${bin}'; if step_check; then echo SAT; else echo NOT; fi`, {
      WITH_VERSION: 'v3.12.0',
    });
    expect(r.status, r.err).toBe(0);
    expect(r.out.trim()).toBe('NOT');
  });

  it('标记为 pending 时 check 不算满足；时间戳标记才算', () => {
    writeStub('systemctl', 'exit 0');
    const dir = join(root, `xui-${caseNo++}`);
    mkdirSync(join(dir, 'state'), { recursive: true });
    const bin = join(dir, 'x-ui');
    writeFileSync(bin, '#!/bin/sh\necho v3.12.0\n');
    chmodSync(bin, 0o755);
    const check = (content: string) => {
      writeFileSync(join(dir, 'state', 'xui-installed'), content);
      return run(script, `XUI_BIN='${bin}'; if step_check; then echo SAT; else echo NOT; fi`, {
        WITH_VERSION: 'v3.12.0',
        VP_STATE_DIR: join(dir, 'state'),
      }).out.trim();
    };
    expect(check('pending\n')).toBe('NOT');
    expect(check('1700000000\n')).toBe('SAT');
  });

  it('标记为 pending 且 3x-ui 已存在时 apply 不报 E_XUI_FOREIGN（继续往下走到下载）', () => {
    writeStub('ss', 'exit 0');
    writeStub('curl', 'exit 22');
    const dir = join(root, `xui-${caseNo++}`);
    mkdirSync(join(dir, 'state'), { recursive: true });
    const bin = join(dir, 'x-ui');
    writeFileSync(bin, '#!/bin/sh\necho v3.12.0\n');
    chmodSync(bin, 0o755);
    const body = `XUI_BIN='${bin}'; XUI_MARK='${join(dir, 'state', 'xui-installed')}'; pkg_install() { :; }; step_apply`;
    const env = {
      VP_STATE_DIR: join(dir, 'state'),
      FACT_ARCH: 'amd64',
      WITH_TARBALL_AMD64_URL: 'https://x/x-ui-linux-amd64.tar.gz',
      WITH_TARBALL_AMD64_SHA256: 'a'.repeat(64),
      SECRET_PANEL_PORT: '34567',
    };
    // 没有标记：外来 3x-ui
    const foreign = run(script, body, env);
    expect(foreign.out).toContain('E_XUI_FOREIGN');
    // 有 pending 标记：通过检查，失败在下载
    writeFileSync(join(dir, 'state', 'xui-installed'), 'pending\n');
    const resumed = run(script, body, env);
    expect(resumed.out).not.toContain('E_XUI_FOREIGN');
    expect(resumed.out).toContain('E_DOWNLOAD');
  });

  it('全新机器：通过检查后、下载前写入 pending 标记', () => {
    writeStub('ss', 'exit 0');
    writeStub('curl', 'exit 22');
    const dir = join(root, `xui-${caseNo++}`);
    const state = join(dir, 'state');
    mkdirSync(dir, { recursive: true });
    const r = run(
      script,
      `XUI_BIN='${join(dir, 'none')}'; XUI_MARK='${join(state, 'xui-installed')}'; pkg_install() { :; }; step_apply`,
      {
        VP_STATE_DIR: state,
        FACT_ARCH: 'amd64',
        WITH_TARBALL_AMD64_URL: 'https://x/x-ui-linux-amd64.tar.gz',
        WITH_TARBALL_AMD64_SHA256: 'a'.repeat(64),
        SECRET_PANEL_PORT: '34567',
      },
    );
    expect(r.out).toContain('E_DOWNLOAD');
    expect(readFileSync(join(state, 'xui-installed'), 'utf8').trim()).toBe('pending');
  });
});

describe.skipIf(!hasBash)('适配层：fw_allows_tcp_anywhere', () => {
  const allows = (status: string, port: string): boolean => {
    const u = ufwEnv(status);
    const r = run(
      'lib/os/apt.sh',
      `if fw_allows_tcp_anywhere ${port}; then echo YES; else echo NO; fi`,
      u.env,
    );
    expect(r.status, r.err).toBe(0);
    return r.out.trim() === 'YES';
  };

  it('对任意来源放行（IPv4 / IPv6 / ALLOW IN）算已放行', () => {
    expect(allows(`${UFW_ACTIVE}443/tcp   ALLOW   Anywhere\n`, '443')).toBe(true);
    expect(allows(`${UFW_ACTIVE}443/tcp (v6)   ALLOW   Anywhere (v6)\n`, '443')).toBe(true);
    expect(allows(`${UFW_ACTIVE}443/tcp   ALLOW IN   Anywhere\n`, '443')).toBe(true);
  });

  it('限定来源的规则不算', () => {
    expect(allows(`${UFW_ACTIVE}443/tcp   ALLOW   10.0.0.0/8\n`, '443')).toBe(false);
  });

  it('端口前缀不能混淆；没有规则不算', () => {
    expect(allows(`${UFW_ACTIVE}1443/tcp   ALLOW   Anywhere\n`, '443')).toBe(false);
    expect(allows(UFW_ACTIVE, '443')).toBe(false);
  });

  it('放行规则之前有 DENY / REJECT 不算；DENY 在放行之后不影响', () => {
    expect(
      allows(`${UFW_ACTIVE}443/tcp   DENY   1.2.3.4\n443/tcp   ALLOW   Anywhere\n`, '443'),
    ).toBe(false);
    expect(
      allows(`${UFW_ACTIVE}443/tcp   REJECT   Anywhere\n443/tcp   ALLOW   Anywhere\n`, '443'),
    ).toBe(false);
    expect(
      allows(`${UFW_ACTIVE}443/tcp   ALLOW   Anywhere\n443/tcp   DENY   1.2.3.4\n`, '443'),
    ).toBe(true);
  });
});

describe.skipIf(!hasBash)('add-inbound：inb__fw_open', () => {
  const script = 'schemes/single-3xui/steps/add-inbound.sh';
  const open = (status: string) => {
    const u = ufwEnv(status);
    const dir = join(root, `inb-${caseNo++}`);
    const state = join(dir, 'state');
    const r = run(
      script,
      // 日志里记录“记录文件写入”发生在 ufw allow 之前还是之后
      `${APT}; fw_allow_tcp() { echo "recorded=$(cat "$INB_FW_FILE" 2>/dev/null || true)" >> "$UFW_LOG"; ufw allow "$1/tcp"; }; inb__fw_open`,
      { ...u.env, VP_STATE_DIR: state, IN_INBOUND_PORT: '443' },
    );
    expect(r.status, r.err).toBe(0);
    const f = join(state, 'fw-inbound-port');
    return { log: u.log(), record: existsSync(f) ? readFileSync(f, 'utf8') : null };
  };

  it('规则已存在（任意来源）时不记录、不放行', () => {
    const r = open(`${UFW_ACTIVE}443/tcp   ALLOW   Anywhere\n`);
    expect(r.record).toBeNull();
    expect(r.log).toEqual([]);
  });

  it('规则不存在时先记录再放行', () => {
    const r = open(UFW_ACTIVE);
    expect(r.record).toBe('443\n');
    expect(r.log).toEqual(['recorded=443', 'ufw allow 443/tcp']);
  });

  it('只有限定来源的规则时视为未放行', () => {
    const r = open(`${UFW_ACTIVE}443/tcp   ALLOW   10.0.0.0/8\n`);
    expect(r.record).toBe('443\n');
  });

  it('ufw 未开启时不动', () => {
    const r = open('Status: inactive\n');
    expect(r.record).toBeNull();
    expect(r.log).toEqual([]);
  });
});

describe.skipIf(!hasBash)('reset：reset__firewall', () => {
  const script = 'schemes/reset/steps/reset.sh';

  function fw(opts: {
    status: string;
    inventory?: string;
    marker?: boolean;
    ports?: string;
    ufwTxt?: string;
  }) {
    const u = ufwEnv(opts.status);
    const dir = join(root, `rfw-${caseNo++}`);
    const base = join(dir, 'baseline');
    const state = join(dir, 'state');
    mkdirSync(base, { recursive: true });
    mkdirSync(state, { recursive: true });
    if (opts.inventory !== undefined) writeFileSync(join(base, 'inventory.env'), opts.inventory);
    if (opts.ufwTxt !== undefined) writeFileSync(join(base, 'ufw.txt'), opts.ufwTxt);
    if (opts.marker) writeFileSync(join(state, 'firewall-enabled-by-us'), '');
    if (opts.ports !== undefined) writeFileSync(join(state, 'fw-inbound-port'), opts.ports);
    writeStub('systemctl', 'exit 0');
    const r = run(script, `${APT}; BASELINE_DIR='${base}'; reset__firewall`, {
      ...u.env,
      VP_STATE_DIR: state,
    });
    expect(r.status, r.err).toBe(0);
    return u.log();
  }

  it('基线 ufw active：只删记录的端口，不 reset / disable', () => {
    const log = fw({
      status: UFW_ACTIVE,
      inventory: 'FACT_INV_UFW=active\n',
      ports: '443\n8443\nbad\n',
    });
    expect(log).toEqual(['ufw --force delete allow 443/tcp', 'ufw --force delete allow 8443/tcp']);
  });

  it('inactive + 有 inventory.env + 无标记：不 reset，但仍删记录的端口', () => {
    const log = fw({
      status: 'Status: inactive\n',
      inventory: 'FACT_INV_UFW=inactive\n',
      ufwTxt: 'Status: inactive\n',
      ports: '443\n',
    });
    expect(log).toEqual(['ufw --force delete allow 443/tcp']);
  });

  it('inactive + 有 inventory.env + 有标记：reset 并 disable', () => {
    const log = fw({
      status: 'Status: inactive\n',
      inventory: 'FACT_INV_UFW=inactive\n',
      ufwTxt: 'Status: inactive\n',
      marker: true,
    });
    expect(log).toEqual(['ufw --force reset', 'ufw --force disable']);
  });

  it('没有 inventory.env：走旧逻辑直接 reset', () => {
    const log = fw({ status: 'Status: inactive\n', ufwTxt: 'Status: inactive\n' });
    expect(log).toEqual(['ufw --force reset', 'ufw --force disable']);
  });
});

describe.skipIf(!hasBash)('reset：卸载 3x-ui 后重启 fail2ban', () => {
  it('卸载了 3x-ui 且 fail2ban 在运行时重启 fail2ban', () => {
    const dir = join(root, `rf2b-${caseNo++}`);
    const log = join(dir, 'log');
    mkdirSync(dir, { recursive: true });
    writeFileSync(log, '');
    writeStub('systemctl', 'echo "systemctl $*" >> "$SC_LOG"; exit 0');
    for (const c of ['rm', 'sysctl', 'timedatectl']) writeStub(c, 'exit 0');
    const r = run(
      'schemes/reset/steps/reset.sh',
      [
        `BASELINE_DIR='${join(dir, 'baseline')}'`,
        'reset__xui_ours() { return 0; }',
        'reset__xui_present() { return 0; }',
        'reset__uninstall_xui() { :; }',
        'reset__firewall() { :; }',
        'reset__swap() { :; }',
        'reset__auto_upgrades() { :; }',
        'reset__timezone() { :; }',
        'reset__purge_new_packages() { :; }',
        'step_apply',
      ].join('\n'),
      { SC_LOG: log },
    );
    expect(r.status, r.err).toBe(0);
    expect(readFileSync(log, 'utf8')).toContain('systemctl restart fail2ban');
  });
});

describe.skipIf(!hasBash)('probe/inventory：inv_3xui_ours', () => {
  const facts = (markerContent: string | null) => {
    const dir = join(root, `ino-${caseNo++}`);
    const state = join(dir, 'state');
    mkdirSync(state, { recursive: true });
    if (markerContent !== null) writeFileSync(join(state, 'xui-installed'), markerContent);
    writeStub('ss', 'exit 0');
    return run('common/probe/inventory.sh', 'step_apply', { VP_STATE_DIR: state }).out;
  };
  it('标记存在（含 pending）为 1，否则 0', () => {
    expect(facts('1700000000\n')).toContain('::fact::inv_3xui_ours=1');
    expect(facts('pending\n')).toContain('::fact::inv_3xui_ours=1');
    expect(facts(null)).toContain('::fact::inv_3xui_ours=0');
  });
});

describe.skipIf(!hasBash)('适配层：UDP 放行函数', () => {
  const allows = (status: string, port: string): boolean => {
    const u = ufwEnv(status);
    const r = run(
      'lib/os/apt.sh',
      `if fw_allows_udp_anywhere ${port}; then echo YES; else echo NO; fi`,
      u.env,
    );
    expect(r.status, r.err).toBe(0);
    return r.out.trim() === 'YES';
  };

  it('fw_allows_udp_anywhere：只认 udp 规则，规则判定同 TCP（任意来源、DENY 在前不算、端口前缀不混淆）', () => {
    expect(allows(`${UFW_ACTIVE}443/udp   ALLOW   Anywhere\n`, '443')).toBe(true);
    expect(allows(`${UFW_ACTIVE}443/udp (v6)   ALLOW   Anywhere (v6)\n`, '443')).toBe(true);
    // 只放行了 tcp 不算放行 udp（反之亦然）
    expect(allows(`${UFW_ACTIVE}443/tcp   ALLOW   Anywhere\n`, '443')).toBe(false);
    expect(allows(`${UFW_ACTIVE}443/udp   ALLOW   10.0.0.0/8\n`, '443')).toBe(false);
    expect(allows(`${UFW_ACTIVE}1443/udp   ALLOW   Anywhere\n`, '443')).toBe(false);
    expect(
      allows(`${UFW_ACTIVE}443/udp   DENY   1.2.3.4\n443/udp   ALLOW   Anywhere\n`, '443'),
    ).toBe(false);
    expect(allows(UFW_ACTIVE, '443')).toBe(false);
  });

  it('fw_allow_udp / fw_delete_allow_udp 调用对应的 ufw 命令', () => {
    const u = ufwEnv(UFW_ACTIVE);
    const r = run('lib/os/apt.sh', 'fw_allow_udp 443; fw_delete_allow_udp 443', u.env);
    expect(r.status, r.err).toBe(0);
    expect(u.log()).toEqual(['ufw allow 443/udp', 'ufw --force delete allow 443/udp']);
  });
});

describe.skipIf(!hasBash)('reset：Hysteria2 的 UDP 规则与证书目录', () => {
  const script = 'schemes/reset/steps/reset.sh';

  it('reset__firewall 删除 fw-inbound-udp-port 记录的 UDP 规则（与 TCP 记录分开，非法行忽略）', () => {
    const u = ufwEnv(UFW_ACTIVE);
    const dir = join(root, `rudp-${caseNo++}`);
    const base = join(dir, 'baseline');
    const state = join(dir, 'state');
    mkdirSync(base, { recursive: true });
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'fw-inbound-port'), '443\n');
    writeFileSync(join(state, 'fw-inbound-udp-port'), '443\nbad\n8443\n');
    writeStub('systemctl', 'exit 0');
    const r = run(script, `${APT}; BASELINE_DIR='${base}'; reset__firewall`, {
      ...u.env,
      VP_STATE_DIR: state,
    });
    expect(r.status, r.err).toBe(0);
    expect(u.log().slice(0, 3)).toEqual([
      'ufw --force delete allow 443/tcp',
      'ufw --force delete allow 443/udp',
      'ufw --force delete allow 8443/udp',
    ]);
  });

  it('没有 UDP 记录时不调用 ufw 删除 UDP 规则', () => {
    const u = ufwEnv(UFW_ACTIVE);
    const dir = join(root, `rudp-${caseNo++}`);
    mkdirSync(join(dir, 'state'), { recursive: true });
    const r = run(script, `${APT}; reset__fw_inbound_udp`, {
      ...u.env,
      VP_STATE_DIR: join(dir, 'state'),
    });
    expect(r.status, r.err).toBe(0);
    expect(u.log()).toEqual([]);
  });

  it('证书目录存在时算本工具的残留（reset__our_files_present），apply 会删除它', () => {
    const dir = join(root, `rhy2-${caseNo++}`);
    const hy2 = join(dir, 'vps-pilot-hy2');
    mkdirSync(hy2, { recursive: true });
    const r = run(
      script,
      `OUR_FILES=(); RESET_HY2_DIR='${hy2}'; if reset__our_files_present; then echo PRESENT; else echo GONE; fi`,
    );
    expect(r.status, r.err).toBe(0);
    expect(r.out.trim()).toBe('PRESENT');
    // apply 里删除该目录（reset 的 apply 依赖真实系统，这里只确认脚本里有这一步）
    const src = readFileSync(join(playbooksDir(), script), 'utf8');
    expect(src).toContain('rm -rf "$RESET_HY2_DIR"');
  });
});
