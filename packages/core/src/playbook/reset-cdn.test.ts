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

// reset 对 CDN / Hysteria2 证书目录的处理：3x-ui 保留（现状模式）时先通过面板 API 删除本工具的入站，面板不可用就保留目录并警告。
const hasTools =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('jq', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-resetcdn-'));
const binDir = join(root, 'bin');
mkdirSync(binDir, { recursive: true });
function stub(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}
// 假 x-ui：setting -show 输出端口和路径；-getApiToken 输出 Token（STUB_NO_PANEL 时失败）
stub(
  'x-ui',
  `[ -n "$STUB_NO_PANEL" ] && exit 1
case "$*" in
  *-getApiToken*) echo "apiToken: RESETTOKEN123" ;;
  *-show*) printf 'port: 24999\\nwebBasePath: /basepath/\\nhasDefaultCredential: false\\n' ;;
esac`,
);
stub(
  'curl',
  `echo "curl $*" >>"$STUB_DIR/curl.log"
method=GET; hdr=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift ;;
    -H) case "$2" in @*) hdr="\${2#@}" ;; esac; shift ;;
    http*) url="$1" ;;
  esac
  shift
done
[ -n "$hdr" ] && cp "$hdr" "$STUB_DIR/last-header"
path="\${url#*/panel/api}"
f="$STUB_DIR/inbounds.json"
case "$method $path" in
  "GET /inbounds/list") jq -c '{success: true, obj: .}' "$f" ;;
  "POST /inbounds/del/"*)
    id="\${path#/inbounds/del/}"
    [ -n "$STUB_DEL_FAIL" ] && exit 22
    echo "del $id" >>"$STUB_DIR/api.log"
    jq -c --argjson id "$id" 'map(select(.id != $id))' "$f" >"$f.new" && mv "$f.new" "$f"
    echo '{"success":true}' ;;
  *) exit 22 ;;
esac`,
);

let caseNo = 0;
function makeCase(opts: { xui: boolean; panelDown?: boolean }) {
  const dir = join(root, `case-${caseNo++}`);
  const stubDir = join(dir, 'stub');
  mkdirSync(stubDir, { recursive: true });
  const hy2 = join(dir, 'hy2');
  const cdn = join(dir, 'cf-origin');
  mkdirSync(hy2, { recursive: true });
  mkdirSync(cdn, { recursive: true });
  writeFileSync(join(hy2, 'server.crt'), 'x');
  writeFileSync(join(cdn, 'static-1a2b.example.com.crt'), 'x');
  writeFileSync(
    join(stubDir, 'inbounds.json'),
    JSON.stringify([
      { id: 1, tag: 'vps-pilot-24680', port: 24680 },
      { id: 2, tag: 'vps-pilot-hy2-24680', port: 24680 },
      { id: 3, tag: 'vps-pilot-cdn-2053', port: 2053 },
      { id: 4, tag: 'user-own-inbound', port: 443 },
    ]),
  );
  function run(body: string, env: Record<string, string> = {}) {
    const pb = playbooksDir();
    const script = [
      'set -eEu -o pipefail',
      `source '${join(pb, 'lib', 'common.sh')}'`,
      `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
      `source '${join(pb, 'schemes', 'reset', 'steps', 'reset.sh')}'`,
      `RESET_HY2_DIR='${hy2}'; RESET_CDN_DIR='${cdn}'; RESET_XUI_BIN='${join(binDir, 'x-ui')}'; OUR_FILES=()`,
      opts.xui ? 'reset__xui_present() { return 0; }' : 'reset__xui_present() { return 1; }',
      body,
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        STUB_DIR: stubDir,
        VP_STATE_DIR: join(dir, 'state'),
        ...(opts.panelDown ? { STUB_NO_PANEL: '1' } : {}),
        ...env,
      },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  }
  const read = (n: string) =>
    existsSync(join(stubDir, n)) ? readFileSync(join(stubDir, n), 'utf8') : '';
  const inbounds = () => JSON.parse(read('inbounds.json')) as Array<{ tag: string }>;
  return { hy2, cdn, run, read, inbounds };
}

describe.skipIf(!hasTools)('reset：证书目录与面板入站', () => {
  it('3x-ui 保留：先通过面板 API 删除 vps-pilot-* 入站（不碰用户自己的），再删证书目录', () => {
    const c = makeCase({ xui: true });
    const r = c.run('reset__cert_dirs; reset__our_files_present && echo PRESENT || echo GONE');
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(c.inbounds().map((i) => i.tag)).toEqual(['user-own-inbound']);
    expect(existsSync(c.hy2)).toBe(false);
    expect(existsSync(c.cdn)).toBe(false);
    expect(r.out).toContain('GONE');
    // Token 只走头文件，不在命令行
    expect(c.read('curl.log')).not.toContain('RESETTOKEN123');
    expect(c.read('last-header')).toContain('Authorization: Bearer RESETTOKEN123');
  });

  it('面板不可用：保留证书目录并警告；verify 不把保留的目录当残留', () => {
    const c = makeCase({ xui: true, panelDown: true });
    const r = c.run(
      'reset__cert_dirs; echo "keep=$RESET_KEEP_CERTS"; reset__our_files_present && echo PRESENT || echo GONE',
    );
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(existsSync(c.hy2)).toBe(true);
    expect(existsSync(c.cdn)).toBe(true);
    expect(r.out).toContain('::warn::');
    expect(r.out).toContain('保留证书目录');
    expect(r.out).toContain('keep=1');
    expect(r.out).toContain('GONE');
    expect(c.inbounds()).toHaveLength(4);
  });

  it('删除入站失败：同样保留证书目录', () => {
    const c = makeCase({ xui: true });
    const r = c.run('reset__cert_dirs', { STUB_DEL_FAIL: '1' });
    expect(r.out).toContain('保留证书目录');
    expect(existsSync(c.cdn)).toBe(true);
  });

  it('没有 3x-ui（由本工具卸载或不存在）：直接删除目录，不调用面板', () => {
    const c = makeCase({ xui: false });
    const r = c.run('reset__cert_dirs');
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(existsSync(c.hy2)).toBe(false);
    expect(existsSync(c.cdn)).toBe(false);
    expect(c.read('curl.log')).toBe('');
  });

  it('reset__cdn_hosts 从证书目录取域名（用于提示手动删除 DNS 记录）；apply 末尾有 vp_warn 提示', () => {
    const c = makeCase({ xui: false });
    const r = c.run('reset__cdn_hosts');
    expect(r.out.trim()).toBe('static-1a2b.example.com');
    const src = readFileSync(join(playbooksDir(), 'schemes', 'reset', 'steps', 'reset.sh'), 'utf8');
    expect(src).toContain('的 DNS 记录不会自动删除');
    // verify 会逐张检查四张表（CDN 放行表在列表里）
    expect(src).toContain('"inet vps_pilot_cdn"');
  });
});
