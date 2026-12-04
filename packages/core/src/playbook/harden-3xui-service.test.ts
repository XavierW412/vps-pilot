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

// single-3xui/harden-3xui-service：写 systemd drop-in（自动重启 / OOM 保护 / 句柄上限），
// 用 systemctl show 校验参数真的生效，drop-in 内容幂等。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-harden-'));
let caseNo = 0;

function makeCase(live: { restart?: string; oom?: string; nofile?: string; active?: boolean }) {
  const dir = join(root, `case-${caseNo++}`);
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const dropin = join(dir, 'x-ui.service.d', '90-vps-pilot.conf');

  writeFileSync(
    join(binDir, 'systemctl'),
    `#!/bin/sh
cmd="$1"; shift
[ -f "$CASE_DIR/live" ] && . "$CASE_DIR/live"
case "$cmd" in
  show)
    prop=""
    for a in "$@"; do
      case "$a" in
        -p) next=prop;;
        --value) next="";;
        *)
          if [ "\${next:-}" = prop ]; then prop="$a"; fi
          next=""
          ;;
      esac
    done
    case "$prop" in
      Restart) printf '%s\\n' "\${LIVE_RESTART:-on-failure}";;
      OOMScoreAdjust) printf '%s\\n' "\${LIVE_OOM:-0}";;
      LimitNOFILE) printf '%s\\n' "\${LIVE_NOFILE:-524288}";;
      *) printf '\\n';;
    esac
    ;;
  daemon-reload) echo reload >>"$CASE_DIR/systemctl.log";;
  restart) echo "restart $1" >>"$CASE_DIR/systemctl.log";;
  is-active) exit "\${LIVE_ACTIVE:-0}";;
esac
exit 0
`,
  );
  chmodSync(join(binDir, 'systemctl'), 0o755);

  const liveFile = join(dir, 'live');
  writeFileSync(
    liveFile,
    [
      `LIVE_RESTART=${live.restart ?? 'on-failure'}`,
      `LIVE_OOM=${live.oom ?? '0'}`,
      `LIVE_NOFILE=${live.nofile ?? '524288'}`,
      `LIVE_ACTIVE=${live.active === false ? '3' : '0'}`,
    ].join('\n') + '\n',
  );

  return { dir, binDir, dropin, liveFile };
}

function run(c: ReturnType<typeof makeCase>, body: string) {
  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'schemes', 'single-3xui', 'steps', 'harden-3xui-service.sh')}'`,
    body,
  ].join('\n');
  return spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${c.binDir}:${process.env.PATH ?? ''}`,
      HOME: c.dir,
      CASE_DIR: c.dir,
      VP_STATE_DIR: join(c.dir, 'state'),
      XHS_DROPIN_DIR: join(c.dir, 'x-ui.service.d'),
      XHS_DROPIN: c.dropin,
      XHS_ACTIVE_WAIT: '2',
    },
  });
}

describe('single-3xui/harden-3xui-service', () => {
  it('apply 写 drop-in 并重启服务', { skip: !hasBash }, () => {
    const c = makeCase({});
    const r = run(c, 'step_apply');
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(c.dropin, 'utf8');
    expect(text).toContain('Restart=always');
    expect(text).toContain('OOMScoreAdjust=-500');
    expect(text).toContain('LimitNOFILE=1048576');
    expect(text).toContain('StartLimitIntervalSec=0');
    const log = readFileSync(join(c.dir, 'systemctl.log'), 'utf8');
    expect(log).toContain('reload');
    expect(log).toContain('restart x-ui');
  });

  it('参数已生效时 step_check 满足（幂等）', { skip: !hasBash }, () => {
    const c = makeCase({ restart: 'always', oom: '-500', nofile: '1048576' });
    run(c, 'step_apply');
    const r = run(c, 'step_check && echo satisfied || echo missing');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('satisfied');
  });

  it('服务没生效参数时 step_check 不满足', { skip: !hasBash }, () => {
    const c = makeCase({ restart: 'on-failure', oom: '0', nofile: '524288' });
    run(c, 'step_apply');
    const r = run(c, 'step_check && echo satisfied || echo missing');
    expect(r.stdout.trim()).toBe('missing');
  });

  it('drop-in 内容被改过时 step_check 不满足', { skip: !hasBash }, () => {
    const c = makeCase({ restart: 'always', oom: '-500', nofile: '1048576' });
    mkdirSync(join(c.dir, 'x-ui.service.d'), { recursive: true });
    writeFileSync(c.dropin, '[Service]\nRestart=always\n');
    const r = run(c, 'step_check && echo satisfied || echo missing');
    expect(r.stdout.trim()).toBe('missing');
  });

  it('句柄上限被系统下调到 >=65536 也算满足', { skip: !hasBash }, () => {
    const c = makeCase({ restart: 'always', oom: '-500', nofile: '524288' });
    run(c, 'step_apply');
    const r = run(c, 'step_check && echo satisfied || echo missing');
    expect(r.stdout.trim()).toBe('satisfied');
  });

  it('参数没生效时 verify 报 E_XUI_SERVICE_HARDEN', { skip: !hasBash }, () => {
    const c = makeCase({ restart: 'on-failure' });
    run(c, 'step_apply');
    const r = run(c, 'step_verify');
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toContain('E_XUI_SERVICE_HARDEN');
  });

  it('服务起不来时 verify 也失败', { skip: !hasBash }, () => {
    const c = makeCase({ restart: 'always', oom: '-500', nofile: '1048576', active: false });
    run(c, 'step_apply');
    const r = run(c, 'step_verify');
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toContain('E_XUI_SERVICE_HARDEN');
  });
});
