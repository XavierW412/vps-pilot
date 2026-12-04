import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

// add-inbound.sh 的凭据比对：面板里的入站与本地生成的期望不一致时，step_check 必须返回 1
// （凭据轮换后要重建入站）。面板 API 用假 curl 代替；需要 bash 和 jq，Windows 跳过。
const hasTools =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('jq', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-inb-cred-'));
const binDir = join(root, 'bin');
mkdirSync(binDir, { recursive: true });

function stub(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}
stub('x-ui', 'echo "apiToken: TESTTOKEN123"');
stub('ss', 'echo "LISTEN 0 0 127.0.0.1:24680 0.0.0.0:* users:((\\"xray\\",pid=1,fd=3))"');
stub(
  'curl',
  `method=GET; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift ;;
    http*) url="$1" ;;
  esac
  shift
done
path="\${url#*/panel/api}"
f="$STUB_DIR/inbounds.json"
case "$method $path" in
  "GET /inbounds/list") jq -c '{success: true, obj: .}' "$f" ;;
  *) exit 22 ;;
esac`,
);

const PORT = 24680;
const UUID = '11111111-2222-3333-4444-555555555555';
const PRIV = 'PRIVATE-KEY-VALUE';
const SHORT = 'aabbccdd';

/** 本地生成的期望入站（settings / streamSettings 是提交用的字符串形态）。 */
function wantInbound() {
  return {
    port: PORT,
    protocol: 'vless',
    enable: true,
    tag: `vps-pilot-${PORT}`,
    settings: JSON.stringify({ clients: [{ id: UUID }] }),
    streamSettings: JSON.stringify({
      network: 'tcp',
      security: 'reality',
      realitySettings: { privateKey: PRIV, shortIds: [SHORT] },
    }),
  };
}

/** 面板返回的入站：settings / streamSettings 是对象形态（3x-ui 3.12.0）。 */
function panelInbound(over: { uuid?: string; priv?: string; short?: string } = {}) {
  return {
    id: 7,
    port: PORT,
    protocol: 'vless',
    enable: true,
    tag: `vps-pilot-${PORT}`,
    settings: { clients: [{ id: over.uuid ?? UUID, flow: 'xtls-rprx-vision' }] },
    streamSettings: {
      network: 'tcp',
      security: 'reality',
      realitySettings: { privateKey: over.priv ?? PRIV, shortIds: [over.short ?? SHORT] },
    },
  };
}

let caseNo = 0;

function makeCase(inbound: unknown) {
  const dir = join(root, `case-${caseNo++}`);
  const stubDir = join(dir, 'stub');
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(stubDir, 'inbounds.json'), JSON.stringify([inbound]));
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
        SECRET_INBOUND_JSON_B64: Buffer.from(JSON.stringify(wantInbound())).toString('base64'),
      },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  return { run };
}

describe.skipIf(!hasTools)('add-inbound：凭据不一致时 step_check 不通过（轮换后要重建）', () => {
  it('UUID / 私钥 / short id 都一致 → step_check 通过', () => {
    const c = makeCase(panelInbound());
    const r = c.run('step_check');
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
  });

  it('UUID 不一致 → step_check 不通过', () => {
    const c = makeCase(panelInbound({ uuid: '99999999-2222-3333-4444-555555555555' }));
    const r = c.run('step_check');
    expect(r.status).toBe(1);
  });

  it('Reality 私钥不一致 → step_check 不通过', () => {
    const c = makeCase(panelInbound({ priv: 'OTHER-PRIVATE-KEY' }));
    const r = c.run('step_check');
    expect(r.status).toBe(1);
  });

  it('short id 不一致 → step_check 不通过', () => {
    const c = makeCase(panelInbound({ short: 'ddeeff00' }));
    const r = c.run('step_check');
    expect(r.status).toBe(1);
  });

  it('面板返回字符串形态的 settings / streamSettings 也能比对通过', () => {
    const c = makeCase({
      ...panelInbound(),
      settings: JSON.stringify({ clients: [{ id: UUID }] }),
      streamSettings: JSON.stringify({
        network: 'tcp',
        security: 'reality',
        realitySettings: { privateKey: PRIV, shortIds: [SHORT] },
      }),
    });
    const r = c.run('step_check');
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
  });

  it('入站不存在 → step_check 不通过', () => {
    const c = makeCase({ id: 7, port: PORT + 1, protocol: 'vless', enable: true, tag: 'other' });
    const r = c.run('step_check');
    expect(r.status).toBe(1);
  });
});
