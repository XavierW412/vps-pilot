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

// panel-lockdown.sh 的“强制重置凭据”（WITH_FORCE_CREDENTIAL_RESET）：凭据轮换时用。
// 面板与数据库都用假命令代替；需要 bash，Windows 跳过。
const hasTools =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-lock-'));
const binDir = join(root, 'bin');
mkdirSync(binDir, { recursive: true });

function stub(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

// x-ui setting：-getListen / -show 返回设置；带 -username/-password 的调用记进 log
stub(
  'x-ui',
  `case "$1 $2" in
  "setting -getListen") echo "listenIP: 127.0.0.1"; exit 0 ;;
  "setting -show") echo "port: 24999"; echo "webBasePath: /basepath/"; echo "hasDefaultCredential: false"; exit 0 ;;
esac
if [ "$1" = "setting" ]; then
  echo "x-ui $*" >>"$STUB_DIR/xui.log"
  case "$*" in
    *-password*)
      if [ -n "$XUI_FAIL_CREDENTIALS" ]; then
        echo "Failed to update username and password: stub"
      else
        echo "Username and password updated successfully"
      fi
      ;;
  esac
  exit 0
fi
exit 1`,
);
// sqlite3：只回答查询
stub(
  'sqlite3',
  `case "$2" in
  *subListen*) echo "127.0.0.1" ;;
  *subPort*) echo "2096" ;;
esac
exit 0`,
);
// ss：面板端口在 127.0.0.1 监听，订阅端口不监听
stub(
  'ss',
  `for a in "$@"; do
  case "$a" in
    *:24999*) echo "LISTEN 0 0 127.0.0.1:24999 0.0.0.0:*" ;;
  esac
done
exit 0`,
);
stub('systemctl', 'exit 0');

const PANEL_PORT = '24999';
const BASEPATH = 'basepath';

let caseNo = 0;

function makeCase(
  opts: { force?: string; password?: string; username?: string; failCredentials?: boolean } = {},
) {
  const dir = join(root, `case-${caseNo++}`);
  const stubDir = join(dir, 'stub');
  mkdirSync(stubDir, { recursive: true });
  mkdirSync(join(dir, 'state'), { recursive: true });
  writeFileSync(join(dir, 'x-ui.db'), '');
  // 已轮换过 install Token 的标记
  writeFileSync(join(dir, 'state', 'install-token-rotated'), '1');
  const run = (body: string) => {
    const pb = playbooksDir();
    const script = [
      'set -eEu -o pipefail',
      `source '${join(pb, 'lib', 'common.sh')}'`,
      `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
      `source '${join(pb, 'schemes', 'single-3xui', 'steps', 'panel-lockdown.sh')}'`,
      `XUI_BIN='${join(binDir, 'x-ui')}'`,
      `XUI_DB='${join(dir, 'x-ui.db')}'`,
      'pkg_install() { :; }',
      'fw_is_active() { return 1; }',
      body,
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        STUB_DIR: stubDir,
        TMPDIR: dir,
        VP_STATE_DIR: join(dir, 'state'),
        SECRET_PANEL_PORT: PANEL_PORT,
        SECRET_PANEL_BASE_PATH: BASEPATH,
        SECRET_PANEL_USERNAME: opts.username ?? 'paneluser',
        SECRET_PANEL_PASSWORD: opts.password ?? 'panelpassword',
        ...(opts.force ? { WITH_FORCE_CREDENTIAL_RESET: opts.force } : {}),
        ...(opts.failCredentials ? { XUI_FAIL_CREDENTIALS: '1' } : {}),
      },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  const xuiLog = () => {
    const p = join(stubDir, 'xui.log');
    return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean) : [];
  };
  return { run, xuiLog };
}

describe.skipIf(!hasTools)('panel-lockdown：强制重置凭据', () => {
  it('默认（没有强制开关）：step_check 通过，不会重置凭据', () => {
    const c = makeCase();
    const r = c.run('step_check');
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const applied = c.run('step_apply');
    expect(applied.status, `${applied.out}\n${applied.err}`).toBe(0);
    // 设置与本地记录一致 → 不重写凭据
    expect(c.xuiLog().filter((l) => l.includes('-password'))).toHaveLength(0);
  });

  it('强制开关打开：step_check 不通过（要重跑 apply）', () => {
    const c = makeCase({ force: 'true' });
    const r = c.run('step_check');
    expect(r.status).toBe(1);
  });

  it('强制开关打开：apply 用新的用户名与密码重置面板，且不动端口与路径', () => {
    const c = makeCase({ force: 'true', username: 'newuser', password: 'newpassword' });
    const r = c.run('step_apply');
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const resets = c.xuiLog().filter((l) => l.includes('-password'));
    expect(resets).toHaveLength(1);
    expect(resets[0]).toContain('-username newuser');
    expect(resets[0]).toContain('-password newpassword');
    // 只重置凭据：端口与路径不动
    expect(resets[0]).not.toContain('-port');
    expect(resets[0]).not.toContain('-webBasePath');
  });

  it('x-ui 没有确认更新（退出码仍是 0）时必须报错，不能静默通过', () => {
    const c = makeCase({ force: 'true', failCredentials: true });
    const r = c.run('step_apply');
    expect(r.status).toBe(1);
    expect(r.out).toContain('E_PANEL_CREDENTIALS');
  });

  it('强制开关的值不是真时不强制（false / 空 / 乱写都不触发）', () => {
    for (const v of ['false', '', 'maybe']) {
      const c = makeCase({ force: v });
      const r = c.run('step_check');
      expect(r.status, `force=${v}`).toBe(0);
    }
  });
});
