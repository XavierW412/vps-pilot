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
import { buildXuiHysteria2Inbound } from '../export/hysteria2.js';

// 在本机用 bash 执行 add-hysteria2.sh：openssl / curl（面板 API）/ ss / ufw / x-ui 都换成 PATH 前置的假命令，
// 状态保存在每个用例的 STUB_DIR 里（可以在同一用例里多次运行脚本，模拟断点续跑）。
// 只用 POSIX 工具（不用 stat -c、date +%N、grep -P），macOS 的 bash 3.2 也能跑。需要 bash 和 jq；Windows 跳过。
const hasTools =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('jq', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-hy2-'));
const binDir = join(root, 'bin');
mkdirSync(binDir, { recursive: true });

function stub(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

// 假 openssl：密钥文件 "KEY <序号>"，证书文件 "CERT cn=<CN> key=<序号>"，指纹由序号推出（序号不同指纹不同）
stub(
  'openssl',
  `echo "openssl $*" >>"$STUB_DIR/openssl.log"
sub="$1"; shift
all="$*"
in=""; out=""; subj=""; key=""
while [ $# -gt 0 ]; do
  case "$1" in
    -in) in="$2"; shift ;;
    -out) out="$2"; shift ;;
    -subj) subj="$2"; shift ;;
    -key) key="$2"; shift ;;
  esac
  shift
done
case "$sub" in
  ecparam)
    n=$(cat "$STUB_DIR/keyseq" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" >"$STUB_DIR/keyseq"
    echo "KEY $n" >"$out" ;;
  req)
    id=$(awk '{print $2}' "$key")
    echo "CERT cn=\${subj#/CN=} key=$id" >"$out" ;;
  pkey)
    echo "PUB $(awk '{print $2}' "$in")" ;;
  x509)
    cn=$(sed -n 's/^CERT cn=\\([^ ]*\\) key=.*/\\1/p' "$in")
    id=$(sed -n 's/^CERT cn=.* key=//p' "$in")
    for a in $all; do
      case "$a" in
        -subject) echo "subject=CN=$cn" ;;
        -pubkey) echo "PUB $id" ;;
        -checkend) [ -e "$STUB_DIR/expired" ] && exit 1 ;;
        -fingerprint)
          fp=""; i=1
          while [ $i -le 32 ]; do fp="$fp$(printf '%02X' $((id * 7 + i)))"; [ $i -lt 32 ] && fp="$fp:"; i=$((i + 1)); done
          echo "sha256 Fingerprint=$fp" ;;
      esac
    done ;;
esac
exit 0`,
);

// 假 x-ui：只回答 -getApiToken
stub('x-ui', 'echo "apiToken: TESTTOKEN123"');

// 假 curl：模拟面板 API。记录参数（用来断言 token 不在命令行里），inbounds 保存在 $STUB_DIR/inbounds.json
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
    n=$(cat "$STUB_DIR/list.count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" >"$STUB_DIR/list.count"
    if [ "$n" = "$STUB_LIST_FAIL_AT" ]; then exit 22; fi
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

// 假 ss：直接输出 $STUB_DIR/ss.out（UDP 监听情况）
stub('ss', 'cat "$STUB_DIR/ss.out" 2>/dev/null; exit 0');

// 假 ufw：status 输出 $STUB_DIR/ufw.status；allow / delete 记日志并改 status
stub(
  'ufw',
  `echo "ufw $*" >>"$STUB_DIR/ufw.log"
case "$1" in
  status) cat "$STUB_DIR/ufw.status" 2>/dev/null ;;
  allow) echo "$2   ALLOW   Anywhere" >>"$STUB_DIR/ufw.status" ;;
  --force)
    if [ "$2" = delete ] && [ "$3" = allow ]; then
      grep -v "^$4 " "$STUB_DIR/ufw.status" >"$STUB_DIR/ufw.status.new" || true
      mv "$STUB_DIR/ufw.status.new" "$STUB_DIR/ufw.status"
    fi ;;
esac
exit 0`,
);

const UFW_ACTIVE = 'Status: active\n\nTo   Action   From\n--   ------   ----\n';
const PORT = 24680;
const TARGET = 'www.microsoft.com';

function inboundB64(password = 'pw-secret-1', port = PORT) {
  return Buffer.from(
    JSON.stringify(
      buildXuiHysteria2Inbound({
        port,
        remark: 'r-hy2',
        password,
        email: `vps-pilot-hy2-${port}`,
        target: TARGET,
      }),
    ),
  ).toString('base64');
}

/**
 * 手写的“真实面板形态”入站（照3x-ui 3.12.0 的 GET /inbounds/list 返回写）：
 * settings / streamSettings 是对象，不是我们自己提交的字符串。
 * 不从提交数据反推，避免“提交什么就回什么”的循环论证。
 */
function panelInbound(password = 'pw-secret-1', port = PORT) {
  return {
    id: 7,
    up: 0,
    down: 0,
    total: 0,
    remark: 'r-hy2',
    enable: true,
    expiryTime: 0,
    listen: '',
    port,
    protocol: 'hysteria',
    tag: `vps-pilot-hy2-${port}`,
    settings: {
      version: 2,
      clients: [
        {
          auth: password,
          email: `vps-pilot-hy2-${port}`,
          limitIp: 0,
          totalGB: 0,
          expiryTime: 0,
          enable: true,
          tgId: '',
          subId: `vps-pilot-hy2-${port}`,
          reset: 0,
        },
      ],
    },
    streamSettings: {
      network: 'hysteria',
      security: 'tls',
      externalProxy: [],
      tlsSettings: {
        serverName: '',
        alpn: ['h3'],
        certificates: [
          {
            certificateFile: '/etc/x-ui/vps-pilot-hy2/server.crt',
            keyFile: '/etc/x-ui/vps-pilot-hy2/server.key',
            useFile: true,
          },
        ],
      },
      hysteriaSettings: {
        version: 2,
        udpIdleTimeout: 60,
        masquerade: { type: 'proxy', url: `https://${TARGET}` },
      },
    },
    sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'] },
  };
}

let caseNo = 0;

/** 一个用例：独立的目录与假命令状态；run 可以多次调用（共享状态）。 */
function makeCase(opts: { ufw?: string | null; listening?: boolean } = {}) {
  const dir = join(root, `case-${caseNo++}`);
  const stubDir = join(dir, 'stub');
  mkdirSync(stubDir, { recursive: true });
  if (opts.ufw !== null) writeFileSync(join(stubDir, 'ufw.status'), opts.ufw ?? UFW_ACTIVE);
  if (opts.listening) setListening(true);
  function setListening(on: boolean, proc = 'xray-linux-amd6') {
    writeFileSync(
      join(stubDir, 'ss.out'),
      on ? `UNCONN 0 0 0.0.0.0:${PORT} 0.0.0.0:* users:(("${proc}",pid=1,fd=3))\n` : '',
    );
  }
  const hy2Dir = join(dir, 'hy2');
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
      `source '${join(pb, 'schemes', 'single-3xui', 'steps', 'add-hysteria2.sh')}'`,
      `XUI_BIN='${join(binDir, 'x-ui')}'`,
      `HY2_DIR='${hy2Dir}'`,
      'pkg_install() { echo "pkg_install $*" >>"$STUB_DIR/pkg.log"; }',
      // 等待 xray 监听：不真的睡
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
        WITH_INBOUND_PORT: String(PORT),
        IN_REALITY_TARGET: TARGET,
        SECRET_PANEL_PORT: '24999',
        SECRET_PANEL_BASE_PATH: 'basepath',
        SECRET_HY2_INBOUND_JSON_B64: inboundB64(),
        ...env,
      },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  }
  const inbounds = (): Array<Record<string, unknown>> =>
    JSON.parse(read('inbounds.json') || '[]') as Array<Record<string, unknown>>;
  const lines = (name: string) => read(name).split('\n').filter(Boolean);
  const count = (name: string, re: RegExp) => lines(name).filter((l) => re.test(l)).length;
  return { dir, stubDir, hy2Dir, run, read, lines, count, inbounds, setListening };
}

const fact = (out: string, key: string) => new RegExp(`^::fact::${key}=(.*)$`, 'm').exec(out)?.[1];
// 完整的一次部署：apply 后 xray 开始监听，再 verify
const APPLY_VERIFY = 'step_apply; step_verify';

describe.skipIf(!hasTools)('add-hysteria2：首次部署', () => {
  it('生成证书（P-256、CN / SAN = 伪装目标）、权限正确、提交入站 JSON、输出事实', () => {
    const c = makeCase({ listening: true });
    const r = c.run(APPLY_VERIFY);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);

    // 证书
    const log = c.lines('openssl.log').join('\n');
    expect(log).toContain('ecparam -genkey -name prime256v1');
    expect(log).toContain(`-subj /CN=${TARGET}`);
    expect(log).toContain(`-addext subjectAltName=DNS:${TARGET}`);
    expect(log).toContain('-days 3650');
    const crt = readFileSync(join(c.hy2Dir, 'server.crt'), 'utf8');
    expect(crt).toContain(`cn=${TARGET}`);
    expect(existsSync(join(c.hy2Dir, 'server.key'))).toBe(true);
    // 没有残留的临时文件
    expect(existsSync(join(c.hy2Dir, 'server.key.new'))).toBe(false);
    expect(existsSync(join(c.hy2Dir, 'server.crt.new'))).toBe(false);
    // 权限：目录 0700、私钥 0600（用 find -perm 判断，GNU / BSD 通用）
    const perm = (p: string, mode: string) =>
      spawnSync('find', [p, '-maxdepth', '0', '-perm', mode], { encoding: 'utf8' }).stdout.trim();
    expect(perm(c.hy2Dir, '700')).toBe(c.hy2Dir);
    expect(perm(join(c.hy2Dir, 'server.key'), '600')).toBe(join(c.hy2Dir, 'server.key'));
    // 经适配层安装 openssl
    expect(c.lines('pkg.log')).toContain('pkg_install openssl');

    // 入站 JSON 原样提交
    const inbounds = c.inbounds();
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0]).toMatchObject({
      tag: `vps-pilot-hy2-${PORT}`,
      protocol: 'hysteria',
      port: PORT,
      enable: true,
    });
    expect(c.lines('api.log')).toEqual(['add']);

    // 事实
    const pin = fact(r.out, 'hy2_pin_sha256') ?? '';
    expect(pin).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(Buffer.from(fact(r.out, 'hy2_cert_b64') ?? '', 'base64').toString('utf8')).toBe(crt);
    expect(fact(r.out, 'hy2_cert_b64')).not.toMatch(/\s/);
    expect(fact(r.out, 'hy2_sni')).toBe(TARGET);
    expect(fact(r.out, 'hy2_inbound_tag')).toBe(`vps-pilot-hy2-${PORT}`);
  });

  it('token 不出现在命令行参数里，只通过头文件传递', () => {
    const c = makeCase({ listening: true });
    const r = c.run(APPLY_VERIFY);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    const curlLog = c.read('curl.log');
    expect(curlLog).not.toContain('TESTTOKEN123');
    expect(curlLog).toMatch(/-H @/);
    expect(c.read('last-header')).toContain('Authorization: Bearer TESTTOKEN123');
  });

  it('UDP 放行：ufw 开启时先记录再放行；用户已有规则 / ufw 未开启时不动', () => {
    const c = makeCase({ listening: true });
    const r = c.run(
      'fw_allow_udp() { echo "recorded=$(cat "$HY2_FW_FILE" 2>/dev/null || true)" >>"$STUB_DIR/order.log"; ufw allow "$1/udp"; }; ' +
        APPLY_VERIFY,
    );
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(readFileSync(join(c.dir, 'state', 'fw-inbound-udp-port'), 'utf8')).toBe(`${PORT}\n`);
    expect(c.lines('order.log')).toEqual([`recorded=${PORT}`]);
    expect(c.lines('ufw.log')).toContain(`ufw allow ${PORT}/udp`);

    const had = makeCase({
      ufw: `${UFW_ACTIVE}${PORT}/udp   ALLOW   Anywhere\n`,
      listening: true,
    });
    expect(had.run(APPLY_VERIFY).status).toBe(0);
    expect(existsSync(join(had.dir, 'state', 'fw-inbound-udp-port'))).toBe(false);
    expect(had.count('ufw.log', /allow/)).toBe(0);

    const off = makeCase({ ufw: 'Status: inactive\n', listening: true });
    expect(off.run(APPLY_VERIFY).status).toBe(0);
    expect(existsSync(join(off.dir, 'state', 'fw-inbound-udp-port'))).toBe(false);
    expect(off.count('ufw.log', /allow/)).toBe(0);
  });
});

describe.skipIf(!hasTools)('add-hysteria2：check 与续跑', () => {
  it('首次 check 不满足；部署后 check 满足（跳过 apply）', () => {
    const c = makeCase({ listening: true });
    expect(c.run('step_check').status).toBe(1);
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    const r = c.run('step_check');
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
  });

  it('续跑：入站配置一致且证书没变 -> 不重新生成证书、不删除重建，指纹不变', () => {
    const c = makeCase({ listening: true });
    const first = c.run(APPLY_VERIFY);
    expect(first.status, `${first.out}\n${first.err}`).toBe(0);
    const second = c.run(APPLY_VERIFY);
    expect(second.status, `${second.out}\n${second.err}`).toBe(0);
    expect(c.count('openssl.log', /^openssl ecparam/)).toBe(1);
    expect(c.lines('api.log')).toEqual(['add']);
    expect(fact(second.out, 'hy2_pin_sha256')).toBe(fact(first.out, 'hy2_pin_sha256'));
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

  it('手写的真实面板形态（对象）-> check 满足、不删重建；auth 不同才重建', () => {
    // 面板返回的入站按 3.12.0 的真实结构手写（不是从我们提交的数据反推）
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    writeFileSync(join(c.stubDir, 'inbounds.json'), JSON.stringify([panelInbound()]));
    expect(c.run('step_check').status).toBe(0);
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    expect(c.lines('api.log')).toEqual(['add']); // 没有删重建

    // 密码变了 -> 字段不一致 -> 删除重建
    const changed = makeCase({ listening: true });
    expect(changed.run(APPLY_VERIFY).status).toBe(0);
    writeFileSync(
      join(changed.stubDir, 'inbounds.json'),
      JSON.stringify([panelInbound('pw-secret-2')]),
    );
    expect(changed.run('step_check').status).toBe(1);
    expect(changed.run('step_apply').status).toBe(0);
    expect(changed.lines('api.log')).toEqual(['add', 'del 7', 'add']);
  });

  it('续跑：入站在但 UDP 放行规则丢了 -> 只补规则，不重建入站', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    writeFileSync(join(c.stubDir, 'ufw.status'), UFW_ACTIVE);
    expect(c.run('step_check').status).toBe(1);
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    expect(c.lines('api.log')).toEqual(['add']);
    expect(c.count('ufw.log', /^ufw allow /)).toBe(2);
  });

  it('入站配置与期望不一致（密码变了）-> 删除后重建，证书仍复用', () => {
    const c = makeCase({ listening: true });
    const first = c.run(APPLY_VERIFY);
    expect(first.status).toBe(0);
    const changed = { SECRET_HY2_INBOUND_JSON_B64: inboundB64('pw-secret-2') };
    expect(c.run('step_check', changed).status).toBe(1);
    const r = c.run(APPLY_VERIFY, changed);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(c.lines('api.log')).toEqual(['add', 'del 1', 'add']);
    expect(c.count('openssl.log', /^openssl ecparam/)).toBe(1);
    expect(fact(r.out, 'hy2_pin_sha256')).toBe(fact(first.out, 'hy2_pin_sha256'));
    const settings = JSON.parse(c.inbounds()[0]?.settings as string);
    expect(settings.clients[0].auth).toBe('pw-secret-2');
  });

  it('伪装目标变了（CN 不一致）-> 重新生成证书、重建入站，指纹变化', () => {
    const c = makeCase({ listening: true });
    const first = c.run(APPLY_VERIFY);
    expect(first.status).toBe(0);
    const env = { IN_REALITY_TARGET: 'www.apple.com' };
    expect(c.run('step_check', env).status).toBe(1);
    const r = c.run(APPLY_VERIFY, env);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(c.count('openssl.log', /^openssl ecparam/)).toBe(2);
    expect(c.read('openssl.log')).toContain('-subj /CN=www.apple.com');
    expect(readFileSync(join(c.hy2Dir, 'server.crt'), 'utf8')).toContain('cn=www.apple.com');
    // 入站被删除重建（让 xray 重新加载证书）
    expect(c.lines('api.log')).toEqual(['add', 'del 1', 'add']);
    expect(fact(r.out, 'hy2_sni')).toBe('www.apple.com');
    expect(fact(r.out, 'hy2_pin_sha256')).not.toBe(fact(first.out, 'hy2_pin_sha256'));
  });

  it('证书临近过期 -> check 不满足，重新生成', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    writeFileSync(join(c.stubDir, 'expired'), '1');
    expect(c.run('step_check').status).toBe(1);
  });

  it('证书与私钥不成对 -> 重新生成', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    writeFileSync(join(c.hy2Dir, 'server.key'), 'KEY 99\n');
    chmodSync(join(c.hy2Dir, 'server.key'), 0o600);
    expect(c.run('step_check').status).toBe(1);
    const r = c.run(APPLY_VERIFY);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(c.count('openssl.log', /^openssl ecparam/)).toBe(2);
  });

  it('复用证书时把过松的权限收紧', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    chmodSync(join(c.hy2Dir, 'server.key'), 0o644);
    expect(c.run('step_check').status).toBe(1);
    const r = c.run(APPLY_VERIFY);
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(c.count('openssl.log', /^openssl ecparam/)).toBe(1);
  });
});

describe.skipIf(!hasTools)('add-hysteria2：续跑的其他情形', () => {
  it('入站配置一致但 xray 没在 UDP 监听 -> 删除重建（与 add-inbound 一致）', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    c.setListening(false);
    expect(c.run('step_check').status).toBe(1);
    const r = c.run('step_apply');
    expect(r.status, `${r.out}\n${r.err}`).toBe(0);
    expect(c.lines('api.log')).toEqual(['add', 'del 1', 'add']);
    expect(c.count('openssl.log', /^openssl ecparam/)).toBe(1);
  });

  it('读入站列表时 curl 失败（apply 里第 3 次调用）-> E_XUI_API', () => {
    const c = makeCase({ listening: true });
    const r = c.run('step_apply', { STUB_LIST_FAIL_AT: '3' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_XUI_API::');
    expect(c.inbounds()).toEqual([]);
  });
});

describe.skipIf(!hasTools)('add-hysteria2：失败情形', () => {
  it('端口被面板里的其他入站占用 -> E_PORT_IN_USE；同端口号的 Reality 入站不算冲突', () => {
    const other = makeCase();
    writeFileSync(
      join(other.stubDir, 'inbounds.json'),
      JSON.stringify([{ id: 1, tag: 'someone-else', port: PORT, enable: true }]),
    );
    const r = other.run('step_apply');
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_PORT_IN_USE::');

    const reality = makeCase({ listening: true });
    writeFileSync(
      join(reality.stubDir, 'inbounds.json'),
      JSON.stringify([{ id: 1, tag: `vps-pilot-${PORT}`, port: PORT, enable: true }]),
    );
    const ok = reality.run(APPLY_VERIFY);
    expect(ok.status, `${ok.out}\n${ok.err}`).toBe(0);
    expect(reality.inbounds().map((i) => i.tag)).toEqual([
      `vps-pilot-${PORT}`,
      `vps-pilot-hy2-${PORT}`,
    ]);
  });

  it('UDP 端口被其他程序占用 -> E_PORT_IN_USE', () => {
    const c = makeCase();
    c.setListening(true, 'nginx');
    const r = c.run('step_apply');
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_PORT_IN_USE::');
    expect(r.out).toContain('nginx');
    expect(c.inbounds()).toEqual([]);
  });

  it('缺端口 / 缺入站 JSON -> 对应错误码', () => {
    const noPort = makeCase();
    const r1 = noPort.run('step_apply', { WITH_INBOUND_PORT: '' });
    expect(r1.out).toContain('::error::E_INBOUND_PORT_MISSING::');
    const noJson = makeCase();
    const r2 = noJson.run('step_apply', { SECRET_HY2_INBOUND_JSON_B64: '' });
    expect(r2.out).toContain('::error::E_HY2_INBOUND_JSON::');
  });

  it('面板拒绝创建 -> E_XUI_ADD_INBOUND', () => {
    const c = makeCase({ listening: true });
    const r = c.run('step_apply', { STUB_ADD_FAIL: '1' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_XUI_ADD_INBOUND::');
    expect(r.out).toContain('boom');
  });

  it('verify：xray 没在 UDP 端口监听 -> E_XRAY_NOT_LISTENING', () => {
    const c = makeCase({ listening: false });
    const r = c.run(APPLY_VERIFY);
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_XRAY_NOT_LISTENING::');
  });

  it('verify：私钥权限不对 -> E_HY2_CERT_PERM；入站不存在 -> E_XUI_INBOUND_MISSING', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    chmodSync(join(c.hy2Dir, 'server.key'), 0o644);
    const bad = c.run('step_verify');
    expect(bad.status).toBe(1);
    expect(bad.out).toContain('::error::E_HY2_CERT_PERM::');
    chmodSync(join(c.hy2Dir, 'server.key'), 0o600);
    writeFileSync(join(c.stubDir, 'inbounds.json'), '[]');
    const miss = c.run('step_verify');
    expect(miss.out).toContain('::error::E_XUI_INBOUND_MISSING::');
  });

  it('verify：ufw 已开启但 UDP 没放行 -> E_FW_RULE_MISSING', () => {
    const c = makeCase({ listening: true });
    expect(c.run(APPLY_VERIFY).status).toBe(0);
    writeFileSync(join(c.stubDir, 'ufw.status'), UFW_ACTIVE);
    const r = c.run('step_verify');
    expect(r.out).toContain('::error::E_FW_RULE_MISSING::');
  });

  it('verify：证书缺失 -> E_HY2_CERT', () => {
    const c = makeCase({ listening: true });
    const r = c.run('step_verify');
    expect(r.status).toBe(1);
    expect(r.out).toContain('::error::E_HY2_CERT::');
  });
});
