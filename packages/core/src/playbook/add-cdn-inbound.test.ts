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
import { buildXuiCdnInbound } from '../export/cdn.js';

// 在本机用 bash 执行 add-cdn-inbound.sh：curl（面板 API）/ ss / x-ui / openssl 都换成 PATH 前置的假命令。
// 只用 POSIX 工具，不用 GNU 专有命令；需要 bash 和 jq，Windows 跳过。
const hasTools =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('jq', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-cdni-'));
const binDir = join(root, 'bin');
mkdirSync(binDir, { recursive: true });

function stub(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

stub('x-ui', 'echo "apiToken: TESTTOKEN123"');
stub('openssl', 'echo "notAfter=Dec  1 00:00:00 2041 GMT"');
stub(
  'curl',
  `echo "curl $*" >>"$STUB_DIR/curl.log"
method=GET; body=""; hdr=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift ;;
    --data-binary) body="\${2#@}"; shift ;;
    -H) case "$2" in @*) hdr="\${2#@}" ;; esac; shift ;;
    http*) url="$1" ;;
  esac
  shift
done
[ -n "$hdr" ] && cp "$hdr" "$STUB_DIR/last-header"
path="\${url#*/panel/api}"
f="$STUB_DIR/inbounds.json"
[ -f "$f" ] || echo '[]' >"$f"
case "$method $path" in
  "GET /inbounds/list")
    # 真面板（3x-ui 3.12.0）返回的 settings / streamSettings 已经是对象；老版本返回字符串。
    # 归一化规则与剧本里的 asobj 一致；原始响应落盘，用例据此断言面板到底给的是哪种形态。
    if [ -n "$STUB_PANEL_STRING_FORM" ]; then
      jq -c '{success: true, obj: .}' "$f" >"$STUB_DIR/list.out"
    else
      jq -c 'def asobj: (if type == "string" then (try fromjson catch {}) else . end) | if type == "object" then . else {} end; {success: true, obj: [ .[] | .settings = (.settings | asobj) | .streamSettings = (.streamSettings | asobj) ]}' "$f" >"$STUB_DIR/list.out"
    fi
    cat "$STUB_DIR/list.out" ;;
  "POST /inbounds/add")
    if [ -n "$STUB_ADD_FAIL" ]; then echo '{"success":false,"msg":"boom"}'; exit 0; fi
    echo "add" >>"$STUB_DIR/api.log"
    jq -c --slurpfile b "$body" '. + [($b[0] + {id: ((map(.id) | max // 0) + 1)})]' "$f" >"$f.new" && mv "$f.new" "$f"
    echo '{"success":true}' ;;
  "POST /inbounds/del/"*)
    id="\${path#/inbounds/del/}"
    echo "del $id" >>"$STUB_DIR/api.log"
    jq -c --argjson id "$id" 'map(select(.id != $id))' "$f" >"$f.new" && mv "$f.new" "$f"
    echo '{"success":true}' ;;
  *) echo "unexpected: $method $path" >&2; exit 22 ;;
esac`,
);
stub('ss', 'cat "$STUB_DIR/ss.out" 2>/dev/null; exit 0');

const PORT = 2053;
const HOST = 'static-1a2b.example.com';
const UUID = '11111111-2222-3333-4444-555555555555';
const CERT = '-----BEGIN CERTIFICATE-----\nQUFBQQ==\nQkJCQg==\n-----END CERTIFICATE-----';
const KEY = '-----BEGIN PRIVATE KEY-----\nS0VZLU1BVEVSSUFM\n-----END PRIVATE KEY-----';

function inboundB64(path = '/PATHAAAAAAAAAAAA', port = PORT, uuid = UUID, host = HOST) {
  return Buffer.from(
    JSON.stringify(
      buildXuiCdnInbound({
        port,
        remark: 'r-cdn',
        uuid,
        email: `vps-pilot-cdn-${port}`,
        hostname: host,
        path,
      }),
    ),
  ).toString('base64');
}

/**
 * 手写的“真实面板形态”入站（照 3x-ui 3.12.0 的 GET /inbounds/list 返回写）：
 * settings / streamSettings 是对象，不是我们自己提交的字符串。
 */
function panelInbound(path = '/PATHAAAAAAAAAAAA', port = PORT, uuid = UUID, host = HOST) {
  return {
    id: 9,
    up: 0,
    down: 0,
    total: 0,
    remark: 'r-cdn',
    enable: true,
    expiryTime: 0,
    listen: '',
    port,
    protocol: 'vless',
    tag: `vps-pilot-cdn-${port}`,
    settings: {
      clients: [
        {
          id: uuid,
          flow: '',
          email: `vps-pilot-cdn-${port}`,
          limitIp: 0,
          totalGB: 0,
          expiryTime: 0,
          enable: true,
          tgId: '',
          subId: `vps-pilot-cdn-${port}`,
          reset: 0,
        },
      ],
      decryption: 'none',
      fallbacks: [],
    },
    streamSettings: {
      network: 'xhttp',
      security: 'tls',
      externalProxy: [],
      tlsSettings: {
        serverName: host,
        alpn: ['h2', 'http/1.1'],
        certificates: [
          {
            certificateFile: `/etc/x-ui/cf-origin/${host}.crt`,
            keyFile: `/etc/x-ui/cf-origin/${host}.key`,
            useFile: true,
          },
        ],
      },
      xhttpSettings: { path, host, mode: 'packet-up' },
    },
    sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic', 'fakedns'] },
  };
}

let caseNo = 0;

function makeCase(opts: { listening?: boolean } = {}) {
  const dir = join(root, `case-${caseNo++}`);
  const stubDir = join(dir, 'stub');
  mkdirSync(stubDir, { recursive: true });
  function setListening(on: boolean, proc = 'xray-linux-amd6') {
    writeFileSync(
      join(stubDir, 'ss.out'),
      on ? `LISTEN 0 4096 0.0.0.0:${PORT} 0.0.0.0:* users:(("${proc}",pid=1,fd=3))\n` : '',
    );
  }
  if (opts.listening) setListening(true);
  const certDir = join(dir, 'cf-origin');
  const read = (name: string) => {
    const p = join(stubDir, name);
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  };
  function run(body: string, env: Record<string, string> = {}) {
    const pb = playbooksDir();
    const script = [
      'set -eEu -o pipefail',
      `source '${join(pb, 'lib', 'common.sh')}'`,
      `source '${join(pb, 'lib', 'os', 'apt.sh')}'`,
      `source '${join(pb, 'schemes', 'single-3xui', 'steps', 'add-cdn-inbound.sh')}'`,
      `XUI_BIN='${join(binDir, 'x-ui')}'`,
      `CDNI_DIR='${certDir}'`,
      'vp_wait_until() { shift 2; "$@"; }',
      body,
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        STUB_DIR: stubDir,
        TMPDIR: dir,
        VP_STATE_DIR: join(dir, 'state'),
        WITH_CDN_PORT: String(PORT),
        WITH_CDN_HOSTNAME: HOST,
        SECRET_CDN_CERT: CERT,
        SECRET_CDN_KEY: KEY,
        SECRET_PANEL_PORT: '24999',
        SECRET_PANEL_BASE_PATH: 'basepath',
        SECRET_CDN_INBOUND_JSON_B64: inboundB64(),
        ...env,
      },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  }
  const inbounds = (): Array<Record<string, unknown>> =>
    JSON.parse(read('inbounds.json') || '[]') as Array<Record<string, unknown>>;
  const lines = (name: string) => read(name).split('\n').filter(Boolean);
  return { dir, stubDir, certDir, run, read, lines, inbounds, setListening };
}

const fact = (out: string, key: string) => new RegExp(`^::fact::${key}=(.*)$`, 'm').exec(out)?.[1];
const APPLY_VERIFY = 'step_apply; step_verify';
const perm = (p: string, mode: string) =>
  spawnSync('find', [p, '-maxdepth', '0', '-perm', mode], { encoding: 'utf8' }).stdout.trim();

describe.skipIf(!hasTools)('add-cdn-inbound：首次部署', () => {
  it('写证书（目录 0700、私钥 0600、内容一致）、提交入站 JSON、输出事实', () => {
    const c = makeCase({ listening: true });
    const r = c.run(APPLY_VERIFY);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const crt = join(c.certDir, `${HOST}.crt`);
    const key = join(c.certDir, `${HOST}.key`);
    expect(readFileSync(crt, 'utf8')).toBe(`${CERT}\n`);
    expect(readFileSync(key, 'utf8')).toBe(`${KEY}\n`);
    expect(perm(c.certDir, '700')).toBe(c.certDir);
    expect(perm(key, '600')).toBe(key);
    expect(existsSync(`${key}.new`)).toBe(false);
    const inbounds = c.inbounds();
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0]).toMatchObject({
      tag: `vps-pilot-cdn-${PORT}`,
      protocol: 'vless',
      port: PORT,
    });
    const ss = JSON.parse(inbounds[0]?.streamSettings as string);
    expect(ss.network).toBe('xhttp');
    expect(ss.xhttpSettings.mode).toBe('packet-up');
    expect(c.lines('api.log')).toEqual(['add']);
    expect(fact(r.out, 'cdn_inbound_tag')).toBe(`vps-pilot-cdn-${PORT}`);
    expect(fact(r.out, 'cdn_cert_not_after')).toBe('Dec  1 00:00:00 2041 GMT');
  });

  it('Token 不在命令行里；证书 / 私钥内容不出现在日志输出里', () => {
    const c = makeCase({ listening: true });
    const r = c.run(APPLY_VERIFY);
    expect(r.status).toBe(0);
    expect(c.read('curl.log')).not.toContain('TESTTOKEN123');
    expect(c.read('last-header')).toContain('Authorization: Bearer TESTTOKEN123');
    expect(r.out + r.err).not.toContain('S0VZLU1BVEVSSUFM');
    expect(c.read('curl.log')).not.toContain('S0VZLU1BVEVSSUFM');
  });
});

describe.skipIf(!hasTools)('add-cdn-inbound：check 与续跑', () => {
  it('部署前 check 不满足，部署后满足', () => {
    const c = makeCase({ listening: true });
    expect(c.run('step_check').status).toBe(1);
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    expect(c.run('step_check').status).toBe(0);
  });

  it('续跑：配置一致、证书没变 -> 不删除重建', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    const r = c.run(APPLY_VERIFY);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(c.lines('api.log')).toEqual(['add']);
  });

  it('面板返回对象形式（3x-ui 3.12.0）/ 字符串形式（老版本）都能比对通过', () => {
    // 面板列表接口返回的 settings / streamSettings 在新版本里是对象，老版本是字符串，两种都要能校验。
    // 断言面板实际给的形态，避免“测试其实没走到对象形态”。
    const panelType = (c: ReturnType<typeof makeCase>): string => {
      const list = JSON.parse(c.read('list.out')) as { obj: Array<{ settings: unknown }> };
      return Array.isArray(list.obj[0]?.settings) ? 'array' : typeof list.obj[0]?.settings;
    };
    const obj = makeCase({ listening: true });
    expect(obj.run(APPLY_VERIFY).status).toBe(0);
    expect(panelType(obj)).toBe('object');
    expect(obj.run('step_check').status).toBe(0);
    expect(obj.run(APPLY_VERIFY).status).toBe(0);
    expect(obj.lines('api.log')).toEqual(['add']);

    const str = makeCase({ listening: true });
    expect(str.run(APPLY_VERIFY, { STUB_PANEL_STRING_FORM: '1' }).status).toBe(0);
    expect(panelType(str)).toBe('string');
    expect(str.run('step_check', { STUB_PANEL_STRING_FORM: '1' }).status).toBe(0);
    expect(str.run(APPLY_VERIFY, { STUB_PANEL_STRING_FORM: '1' }).status).toBe(0);
    expect(str.lines('api.log')).toEqual(['add']);
  });

  it('手写的真实面板形态（对象）-> check 满足、不删重建；路径变了才重建', () => {
    // 面板返回的入站按 3.12.0 的真实结构手写（不是从我们提交的数据反推）
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    writeFileSync(join(c.stubDir, 'inbounds.json'), JSON.stringify([panelInbound()]));
    expect(c.run('step_check').status).toBe(0);
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    expect(c.lines('api.log')).toEqual(['add']); // 没有删重建

    // 路径变了 -> 字段不一致 -> 删除重建
    const changed = makeCase({ listening: true });
    expect(changed.run(APPLY_VERIFY).status).toBe(0);
    writeFileSync(
      join(changed.stubDir, 'inbounds.json'),
      JSON.stringify([panelInbound('/PATHBBBBBBBBBBBB')]),
    );
    expect(changed.run('step_check').status).toBe(1);
    expect(changed.run('step_apply').status).toBe(0);
    expect(changed.lines('api.log')).toEqual(['add', 'del 9', 'add']);
  });

  it('关键字段变了（路径 / UUID）-> 删除后重建', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    const env = { SECRET_CDN_INBOUND_JSON_B64: inboundB64('/PATHBBBBBBBBBBBB') };
    expect(c.run('step_check', env).status).toBe(1);
    expect(c.run(APPLY_VERIFY, env).status).toBe(0);
    const env2 = {
      SECRET_CDN_INBOUND_JSON_B64: inboundB64(
        '/PATHBBBBBBBBBBBB',
        PORT,
        'aaaaaaaa-2222-3333-4444-555555555555',
      ),
    };
    expect(c.run(APPLY_VERIFY, env2).status).toBe(0);
    expect(c.lines('api.log')).toEqual(['add', 'del 1', 'add', 'del 1', 'add']);
    const ss = JSON.parse(c.inbounds()[0]?.streamSettings as string);
    expect(ss.xhttpSettings.path).toBe('/PATHBBBBBBBBBBBB');
  });

  it('证书内容变了（重新申请）-> 写入新文件并重建入站（让 xray 重新加载）', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    const env = { SECRET_CDN_CERT: CERT.replace('QUFBQQ==', 'Q0NDQw==') };
    expect(c.run('step_check', env).status).toBe(1);
    expect(c.run(APPLY_VERIFY, env).status).toBe(0);
    expect(c.lines('api.log')).toEqual(['add', 'del 1', 'add']);
    expect(readFileSync(join(c.certDir, `${HOST}.crt`), 'utf8')).toContain('Q0NDQw==');
  });

  it('xray 没在监听 -> 重建', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    c.setListening(false);
    expect(c.run('step_check').status).toBe(1);
    expect(c.run('step_apply').status).toBe(0);
    expect(c.lines('api.log')).toEqual(['add', 'del 1', 'add']);
  });

  it('复用证书时把过松的权限收紧', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    chmodSync(join(c.certDir, `${HOST}.key`), 0o644);
    expect(c.run('step_check').status).toBe(1);
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    expect(perm(join(c.certDir, `${HOST}.key`), '600')).not.toBe('');
  });
});

describe.skipIf(!hasTools)('add-cdn-inbound：端口或域名变化时清理旧的', () => {
  it('端口变了：删除旧的 vps-pilot-cdn-<旧端口> 入站（不碰 Reality / hy2 入站）；check 在有旧入站时不满足', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    // 面板里还有别的 vps-pilot 入站，不能被误删
    const list = c.inbounds();
    writeFileSync(
      join(c.stubDir, 'inbounds.json'),
      JSON.stringify([
        ...list,
        { id: 7, tag: 'vps-pilot-24680', port: 24680, protocol: 'vless', enable: true },
        { id: 8, tag: 'vps-pilot-hy2-24680', port: 24680, protocol: 'hysteria', enable: true },
      ]),
    );
    writeFileSync(
      join(c.stubDir, 'ss.out'),
      'LISTEN 0 4096 0.0.0.0:8443 0.0.0.0:* users:(("xray",pid=1,fd=3))\n',
    );
    const env = {
      WITH_CDN_PORT: '8443',
      SECRET_CDN_INBOUND_JSON_B64: inboundB64('/PATHAAAAAAAAAAAA', 8443),
    };
    expect(c.run('step_check', env).status).toBe(1);
    const r = c.run(APPLY_VERIFY, env);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(
      c
        .inbounds()
        .map((i) => i.tag)
        .sort(),
    ).toEqual(['vps-pilot-24680', 'vps-pilot-cdn-8443', 'vps-pilot-hy2-24680']);
    expect(c.run('step_check', env).status).toBe(0);
  });

  it('域名变了：旧证书文件被删除，新的写好', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    const env = {
      WITH_CDN_HOSTNAME: 'img-0002.example.com',
      SECRET_CDN_INBOUND_JSON_B64: inboundB64(
        '/PATHAAAAAAAAAAAA',
        PORT,
        UUID,
        'img-0002.example.com',
      ),
    };
    expect(c.run('step_check', env).status).toBe(1);
    expect(c.run(APPLY_VERIFY, env).status).toBe(0);
    expect(existsSync(join(c.certDir, `${HOST}.crt`))).toBe(false);
    expect(existsSync(join(c.certDir, `${HOST}.key`))).toBe(false);
    expect(existsSync(join(c.certDir, 'img-0002.example.com.key'))).toBe(true);
    // 配置一致时保留（不重建）
    expect(c.lines('api.log').filter((l) => l.startsWith('add'))).toHaveLength(2);
    expect(c.run('step_check', env).status).toBe(0);
  });
});

describe.skipIf(!hasTools)('add-cdn-inbound：失败情形', () => {
  it('端口被其他 TCP 入站占用 -> E_PORT_IN_USE；纯 UDP 的 hysteria 入站同端口号不算冲突', () => {
    const other = makeCase();
    writeFileSync(
      join(other.stubDir, 'inbounds.json'),
      JSON.stringify([{ id: 1, tag: 'someone', port: PORT, protocol: 'vless', enable: true }]),
    );
    const r = other.run('step_apply');
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_PORT_IN_USE::');

    const udp = makeCase({ listening: true });
    writeFileSync(
      join(udp.stubDir, 'inbounds.json'),
      JSON.stringify([{ id: 1, tag: 'hy2', port: PORT, protocol: 'hysteria', enable: true }]),
    );
    const ok = udp.run(APPLY_VERIFY);
    expect(ok.status, `${ok.out}\n${ok.err}`).toBe(0);
  });

  it('端口被其他程序占用（不是 xray）-> E_PORT_IN_USE', () => {
    const c = makeCase();
    c.setListening(true, 'nginx');
    const r = c.run('step_apply');
    expect(r.out).toContain('::error::E_PORT_IN_USE::');
    expect(c.inbounds()).toEqual([]);
  });

  it('缺端口 / 域名 / 证书 / 入站 JSON -> 对应错误码', () => {
    expect(makeCase().run('step_apply', { WITH_CDN_PORT: '' }).out).toContain('E_CDN_PORT_MISSING');
    expect(makeCase().run('step_apply', { WITH_CDN_HOSTNAME: '' }).out).toContain(
      'E_CDN_HOSTNAME_MISSING',
    );
    expect(makeCase().run('step_apply', { SECRET_CDN_KEY: '' }).out).toContain(
      'E_CDN_CERT_MISSING',
    );
    expect(makeCase().run('step_apply', { SECRET_CDN_INBOUND_JSON_B64: '' }).out).toContain(
      'E_CDN_INBOUND_JSON',
    );
  });

  it('面板拒绝创建 -> E_XUI_ADD_INBOUND', () => {
    const r = makeCase({ listening: true }).run('step_apply', { STUB_ADD_FAIL: '1' });
    expect(r.out).toContain('::error::E_XUI_ADD_INBOUND::');
    expect(r.out).toContain('boom');
  });

  it('verify：xray 不监听 / 私钥权限不对 / 入站不存在 / 证书缺失', () => {
    const c = makeCase({ listening: false });
    expect(c.run(APPLY_VERIFY).out).toContain('::error::E_XRAY_NOT_LISTENING::');
    const d = makeCase({ listening: true });
    expect(d.run(APPLY_VERIFY).status).toBe(0);
    chmodSync(join(d.certDir, `${HOST}.key`), 0o644);
    expect(d.run('step_verify').out).toContain('::error::E_CDN_CERT_PERM::');
    chmodSync(join(d.certDir, `${HOST}.key`), 0o600);
    writeFileSync(join(d.stubDir, 'inbounds.json'), '[]');
    expect(d.run('step_verify').out).toContain('::error::E_XUI_INBOUND_MISSING::');
    expect(makeCase({ listening: true }).run('step_verify').out).toContain('::error::E_CDN_CERT::');
  });
});
