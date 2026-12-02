import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

// add-inbound.sh 的端口冲突判断：纯 UDP 入站（hysteria 等）不占 TCP 端口，不算冲突。
// 面板 API 用假 curl 代替（状态在 STUB_DIR/inbounds.json）；需要 bash 和 jq，Windows 跳过。
const hasTools =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('jq', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-inb-'));
const binDir = join(root, 'bin');
mkdirSync(binDir, { recursive: true });

function stub(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}
stub('x-ui', 'echo "apiToken: TESTTOKEN123"');
stub('ss', 'cat "$STUB_DIR/ss.out" 2>/dev/null; exit 0');
stub(
  'curl',
  `method=GET; body=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift ;;
    --data-binary) body="\${2#@}"; shift ;;
    http*) url="$1" ;;
  esac
  shift
done
path="\${url#*/panel/api}"
f="$STUB_DIR/inbounds.json"
[ -f "$f" ] || echo '[]' >"$f"
case "$method $path" in
  "GET /inbounds/list") jq -c '{success: true, obj: .}' "$f" ;;
  "POST /inbounds/add")
    echo "add" >>"$STUB_DIR/api.log"
    jq -c --slurpfile b "$body" '. + [($b[0] + {id: ((map(.id) | max // 0) + 1)})]' "$f" >"$f.new" && mv "$f.new" "$f"
    echo '{"success":true}' ;;
  "POST /inbounds/del/"*)
    echo "del \${path#/inbounds/del/}" >>"$STUB_DIR/api.log"
    echo '{"success":true}' ;;
  *) exit 22 ;;
esac`,
);

const PORT = 24680;
let caseNo = 0;

function makeCase(inbounds: unknown[]) {
  const dir = join(root, `case-${caseNo++}`);
  const stubDir = join(dir, 'stub');
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(stubDir, 'inbounds.json'), JSON.stringify(inbounds));
  const run = (body: string) => {
    const pb = playbooksDir();
    const script = [
      'set -eEu -o pipefail',
      `source '${join(pb, 'lib', 'common.sh')}'`,
      `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
      `source '${join(pb, 'schemes', 'single-3xui', 'steps', 'add-inbound.sh')}'`,
      `XUI_BIN='${join(binDir, 'x-ui')}'`,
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
        WITH_INBOUND_PORT: String(PORT),
        SECRET_PANEL_PORT: '24999',
        SECRET_PANEL_BASE_PATH: 'basepath',
        SECRET_INBOUND_JSON_B64: Buffer.from(
          JSON.stringify({ tag: `vps-pilot-${PORT}`, port: PORT, protocol: 'vless' }),
        ).toString('base64'),
      },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  const apiLog = () => {
    try {
      return readFileSync(join(stubDir, 'api.log'), 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  return { run, apiLog };
}

const stream = (network: string) => JSON.stringify({ network });
const taken = (c: ReturnType<typeof makeCase>) =>
  c.run('INB_TOKEN=t; inb__port_taken_by_other').status === 0;

describe.skipIf(!hasTools)('add-inbound：端口冲突只看占用 TCP 的入站', () => {
  it('同端口的 hysteria / wireguard / amneziawg / tuic / kcp / quic 入站不算冲突', () => {
    for (const other of [
      { protocol: 'hysteria', streamSettings: stream('hysteria') },
      { protocol: 'wireguard' },
      { protocol: 'amneziawg' },
      { protocol: 'tuic' },
      { protocol: 'vless', streamSettings: stream('kcp') },
      { protocol: 'vmess', streamSettings: stream('quic') },
    ]) {
      const c = makeCase([{ id: 1, tag: 'vps-pilot-hy2-24680', port: PORT, ...other }]);
      expect(taken(c), JSON.stringify(other)).toBe(false);
    }
  });

  it('同端口的 TCP 入站（tcp / ws / 没有 streamSettings / streamSettings 不是 JSON）算冲突；别的端口不算', () => {
    for (const other of [
      { protocol: 'vless', streamSettings: stream('tcp') },
      { protocol: 'vmess', streamSettings: stream('ws') },
      { protocol: 'trojan' },
      { protocol: 'vless', streamSettings: 'not json' },
    ]) {
      const c = makeCase([{ id: 1, tag: 'someone', port: PORT, ...other }]);
      expect(taken(c), JSON.stringify(other)).toBe(true);
    }
    expect(taken(makeCase([{ id: 1, tag: 'someone', port: PORT + 1, protocol: 'vless' }]))).toBe(
      false,
    );
  });

  it('自己的 tag 不算冲突', () => {
    expect(
      taken(makeCase([{ id: 1, tag: `vps-pilot-${PORT}`, port: PORT, protocol: 'vless' }])),
    ).toBe(false);
  });

  it('面板返回对象形态的 streamSettings（3x-ui 3.12.0）时，kcp / quic 不算冲突、tcp / ws 算冲突', () => {
    // 真面板的列表接口给的是对象（老版本给字符串），两条路径都要判对，
    // 否则会把同端口的 UDP 入站当成 TCP 占用（部署直接失败），或漏报占用。
    for (const network of ['kcp', 'quic']) {
      const c = makeCase([
        {
          id: 1,
          tag: 'vps-pilot-hy2-24680',
          port: PORT,
          protocol: 'vless',
          streamSettings: { network },
        },
      ]);
      expect(taken(c), network).toBe(false);
    }
    for (const network of ['tcp', 'ws', 'http']) {
      const c = makeCase([
        { id: 1, tag: 'someone', port: PORT, protocol: 'vless', streamSettings: { network } },
      ]);
      expect(taken(c), network).toBe(true);
    }
    // 不是对象的形态（数组 / null）按“无法判断”处理：算冲突（宁可停下也不要静默占用）
    for (const bad of [[1, 2], null]) {
      const c = makeCase([
        { id: 1, tag: 'someone', port: PORT, protocol: 'vless', streamSettings: bad },
      ]);
      expect(taken(c), JSON.stringify(bad)).toBe(true);
    }
  });

  it('面板已有同端口 hy2 入站、Reality 入站缺失时 apply 能重建 Reality', () => {
    const c = makeCase([
      {
        id: 1,
        tag: `vps-pilot-hy2-${PORT}`,
        port: PORT,
        protocol: 'hysteria',
        streamSettings: stream('hysteria'),
      },
    ]);
    const r = c.run('step_apply');
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(r.out).not.toContain('E_PORT_IN_USE');
    expect(c.apiLog()).toEqual(['add']);
  });
});
