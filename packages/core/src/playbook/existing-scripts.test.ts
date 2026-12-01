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
    env: { PATH: `${binDir}:${process.env.PATH ?? ''}`, VP_STATE_DIR: join(dir, 'state'), ...env },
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
