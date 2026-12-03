import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

// N1-5：时区探测全部走 HTTPS，失败时照旧跳过不阻塞。
const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-tz-'));
let caseNo = 0;

function makeCase(opts: { curlStub: string; jqStub?: string; currentTz?: string; body: string }) {
  const dir = join(root, `case-${caseNo++}`);
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });

  writeFileSync(join(binDir, 'curl'), `#!/bin/sh\n${opts.curlStub}\n`);
  chmodSync(join(binDir, 'curl'), 0o755);

  writeFileSync(join(dir, 'current_tz'), opts.currentTz ?? 'Etc/UTC');
  writeFileSync(
    join(binDir, 'timedatectl'),
    `#!/bin/sh
case "$1" in
  show) cat "$CASE_DIR/current_tz" ;;
  set-timezone)
    printf '%s\\n' "$2" >"$CASE_DIR/current_tz"
    echo "set-timezone $2" >>"$CASE_DIR/tz.log"
    ;;
esac
exit 0
`,
  );
  chmodSync(join(binDir, 'timedatectl'), 0o755);

  if (opts.jqStub !== undefined) {
    writeFileSync(join(binDir, 'jq'), `#!/bin/sh\n${opts.jqStub}\n`);
    chmodSync(join(binDir, 'jq'), 0o755);
  }

  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'common', 'init', 'timezone.sh')}'`,
    opts.body,
  ].join('\n');

  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      CASE_DIR: dir,
      VP_STATE_DIR: join(dir, 'state'),
      WITH_TIMEZONE: 'auto',
    },
  });
  const log = () => {
    try {
      return readFileSync(join(dir, 'tz.log'), 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  return { status: r.status, out: r.stdout, err: r.stderr, log };
}

describe('common/init/timezone.sh：HTTPS 约束', () => {
  it('脚本中不含任何明文 http:// 探测地址', () => {
    const content = readFileSync(join(playbooksDir(), 'common', 'init', 'timezone.sh'), 'utf8');
    expect(content).not.toContain('http://');
    expect(content).toContain('https://ipinfo.io/timezone');
    expect(content).toContain('https://get.geojs.io/v1/ip/geo.json');
  });
});

describe.skipIf(!hasBash)('common/init/timezone.sh：探测与降级', () => {
  it('主接口（ipinfo）成功：设置主接口返回的时区', () => {
    const r = makeCase({
      curlStub: `
case "$*" in
  *"https://ipinfo.io/timezone"*) printf 'UTC\\n'; exit 0 ;;
  *) exit 22 ;;
esac
`,
      body: 'step_apply && step_verify',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(r.log()).toEqual(['set-timezone UTC']);
  });

  it('主接口失败、备用接口（geojs）成功：解析 JSON 并设置备用接口时区', () => {
    const r = makeCase({
      curlStub: `
case "$*" in
  *"https://ipinfo.io/timezone"*) exit 22 ;;
  *"https://get.geojs.io/v1/ip/geo.json"*) printf '{"timezone":"Asia\\/Tokyo"}\\n'; exit 0 ;;
  *) exit 22 ;;
esac
`,
      jqStub: `node -e 'const d = JSON.parse(require("fs").readFileSync(0, "utf8")); if (d.timezone) console.log(d.timezone);'`,
      body: 'step_apply && step_verify',
    });
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(r.log()).toEqual(['set-timezone Asia/Tokyo']);
  });

  it('主备接口均失败：apply 报 not_applicable、verify 发警告并保持当前时区', () => {
    const app = makeCase({
      curlStub: 'exit 22',
      currentTz: 'UTC',
      body: 'step_apply',
    });
    expect(app.status).toBe(0);
    expect(app.out).toContain('::result::not_applicable');
    expect(app.log()).toEqual([]);

    const ver = makeCase({
      curlStub: 'exit 22',
      currentTz: 'UTC',
      body: 'step_verify',
    });
    expect(ver.status).toBe(0);
    expect(ver.out).toContain('::warn::');
    expect(ver.out).toContain('::fact::timezone=UTC');
  });
});
