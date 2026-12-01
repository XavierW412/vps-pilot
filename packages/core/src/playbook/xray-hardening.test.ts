import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';

// 在本机用 bash + jq 执行 xray-hardening.sh 里的补丁函数和 exit-fingerprint 生成规则的函数。
// 需要 bash 和 jq；Windows 或没有 jq 时跳过。
const hasTools =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('jq', ['--version'], { stdio: 'ignore' }).status === 0;

const root = mkdtempSync(join(tmpdir(), 'vp-xray-'));
const binDir = join(root, 'bin');

/** 3x-ui 默认模板的最小样例（含 log、routing.rules、direct / blocked 出站）。 */
const defaultTemplate = {
  log: { access: 'none', dnsLog: false, error: '', loglevel: 'debug', maskAddress: '' },
  api: { tag: 'api', services: ['HandlerService'] },
  inbounds: [{ tag: 'api', listen: '127.0.0.1', port: 62789, protocol: 'tunnel' }],
  outbounds: [
    {
      tag: 'direct',
      protocol: 'freedom',
      settings: {
        domainStrategy: 'AsIs',
        finalRules: [{ action: 'block', ip: ['geoip:private'] }],
      },
    },
    { tag: 'blocked', protocol: 'blackhole', settings: {} },
    { tag: 'warp', protocol: 'socks', settings: { servers: [] } },
  ],
  policy: { levels: { '0': { statsUserUplink: true } } },
  routing: {
    domainStrategy: 'AsIs',
    rules: [
      { type: 'field', inboundTag: ['api'], outboundTag: 'api' },
      { type: 'field', outboundTag: 'blocked', ip: ['geoip:private'] },
      { type: 'field', outboundTag: 'blocked', protocol: ['bittorrent'] },
      { type: 'field', outboundTag: 'warp', domain: ['geosite:openai'] },
    ],
  },
  stats: {},
};

/** 一个更“光秃”的模板：没有 private / bittorrent 规则，没有 finalRules，没有 blocked 出站。 */
const bareTemplate = {
  log: { loglevel: 'info' },
  outbounds: [{ tag: 'direct', protocol: 'freedom', settings: {} }],
  routing: { rules: [] },
};

let caseNo = 0;

/** source common.sh 和 xray-hardening.sh 后执行 body。 */
function run(body: string, env: Record<string, string> = {}) {
  const dir = join(root, `case-${caseNo++}`);
  mkdirSync(dir, { recursive: true });
  const pb = playbooksDir();
  const script = [
    'set -eEu -o pipefail',
    `source '${join(pb, 'lib', 'common.sh')}'`,
    `source '${join(pb, 'schemes', 'single-3xui', 'steps', 'xray-hardening.sh')}'`,
    body,
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      VP_STATE_DIR: join(dir, 'state'),
      SECRET_PANEL_PORT: '24680',
      SECRET_PANEL_BASE_PATH: 'basepath',
      ...env,
    },
  });
  return { status: r.status, out: r.stdout, err: r.stderr, dir };
}

/** 对模板执行补丁（可重复 times 次），返回补丁后的 JSON。 */
function patch(template: unknown, st: string, times = 1) {
  const dir = join(root, `tpl-${caseNo++}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'tpl.json');
  writeFileSync(file, JSON.stringify(template));
  const body = [
    `cur='${file}'`,
    `for i in $(seq 1 ${times}); do`,
    `  jq -c --arg st '${st}' --arg ports "$XH_SMTP_PORTS" "$XH_JQ_PATCH" "$cur" >"$cur.new"`,
    '  mv "$cur.new" "$cur"',
    'done',
    'cat "$cur"',
  ].join('\n');
  const r = run(body);
  return { ...r, json: r.status === 0 ? JSON.parse(r.out) : null, file };
}

/** 对模板执行“缺失项”检查，返回缺失项列表。 */
function missing(file: string, st: string) {
  const r = run(`jq -r --arg st '${st}' --arg ports "$XH_SMTP_PORTS" "$XH_JQ_MISSING" '${file}'`);
  expect(r.status, r.err).toBe(0);
  return r.out.split('\n').filter(Boolean);
}

// biome-ignore lint/suspicious/noExplicitAny: 测试里按需访问任意 JSON 字段
type Json = Record<string, any>;

describe.skipIf(!hasTools)('xray-hardening：模板补丁', () => {
  it('默认模板补丁后含全部加固项，原有内容保留', () => {
    const r = patch(defaultTemplate, '10.0.0.5');
    expect(r.status, r.err).toBe(0);
    const j = r.json as Json;
    expect(j.log.loglevel).toBe('warning');
    expect(j.log.access).toBe('none');
    expect(j.log.dnsLog).toBe(false);

    const rules = j.routing.rules as Json[];
    // 原有规则全部保留、相对顺序不变；本工具的 smtp 规则插在 api 规则之后（不是末尾）
    expect(rules[0]).toEqual(defaultTemplate.routing.rules[0]);
    expect(rules[1]?.ruleTag).toBe('vps-pilot-smtp');
    expect(rules.filter((x) => x.ruleTag !== 'vps-pilot-smtp')).toEqual(
      defaultTemplate.routing.rules,
    );
    // 已有等价的 private / bittorrent 规则，不重复添加
    expect(rules.filter((x) => x.ip?.includes('geoip:private'))).toHaveLength(1);
    expect(rules.filter((x) => x.protocol?.includes('bittorrent'))).toHaveLength(1);
    const smtp = rules.filter((x) => x.ruleTag === 'vps-pilot-smtp');
    expect(smtp).toEqual([
      {
        type: 'field',
        ruleTag: 'vps-pilot-smtp',
        network: 'tcp',
        port: '25,465,587',
        outboundTag: 'blocked',
      },
    ]);

    const outs = j.outbounds as Json[];
    expect(outs.map((o) => o.tag)).toEqual(['direct', 'blocked', 'warp']);
    const direct = outs[0] as Json;
    expect(direct.streamSettings.sockopt.domainStrategy).toBe('UseIPv4');
    expect(direct.sendThrough).toBe('10.0.0.5');
    // 已废弃且会绕过 sockopt.UseIPv4 的 settings.domainStrategy 被删除
    expect(direct.settings).not.toHaveProperty('domainStrategy');
    expect(direct.settings.finalRules).toEqual([
      { action: 'block', ip: ['geoip:private'] },
      { action: 'block', network: 'tcp', port: '25,465,587' },
    ]);
    expect(outs[2]).toEqual(defaultTemplate.outbounds[2]);
    // 其他顶层字段不动
    expect(j.api).toEqual(defaultTemplate.api);
    expect(j.inbounds).toEqual(defaultTemplate.inbounds);
    expect(j.policy).toEqual(defaultTemplate.policy);
  });

  it('重复执行结果不变', () => {
    const once = patch(defaultTemplate, '10.0.0.5', 1);
    const thrice = patch(defaultTemplate, '10.0.0.5', 3);
    expect(thrice.json).toEqual(once.json);
    const bare1 = patch(bareTemplate, '10.0.0.5', 1);
    const bare3 = patch(bareTemplate, '10.0.0.5', 3);
    expect(bare3.json).toEqual(bare1.json);
  });

  it('光秃模板：补上 private / bittorrent / smtp 规则（带 ruleTag）和 blocked 出站', () => {
    const r = patch(bareTemplate, '10.0.0.5');
    expect(r.status, r.err).toBe(0);
    const j = r.json as Json;
    const rules = j.routing.rules as Json[];
    expect(rules.map((x) => x.ruleTag)).toEqual([
      'vps-pilot-private',
      'vps-pilot-bittorrent',
      'vps-pilot-smtp',
    ]);
    expect(rules.every((x) => x.outboundTag === 'blocked')).toBe(true);
    expect(
      (j.outbounds as Json[]).some((o) => o.tag === 'blocked' && o.protocol === 'blackhole'),
    ).toBe(true);
    // SSRF 兜底：direct 的 finalRules 最前面是 geoip:private
    expect(j.outbounds[0].settings.finalRules).toEqual([
      { action: 'block', ip: ['geoip:private'] },
      { action: 'block', network: 'tcp', port: '25,465,587' },
    ]);
  });

  it('没有 local_ipv4 时不设置 sendThrough（也不动已有的值）', () => {
    const r = patch(defaultTemplate, '');
    expect(r.status, r.err).toBe(0);
    expect((r.json as Json).outbounds[0]).not.toHaveProperty('sendThrough');
    expect(missing(r.file, '')).toEqual([]);

    const withOld = structuredClone(defaultTemplate) as Json;
    withOld.outbounds[0].sendThrough = '192.0.2.9';
    const r2 = patch(withOld, '');
    expect((r2.json as Json).outbounds[0].sendThrough).toBe('192.0.2.9');
  });

  it('缺失项检查：补丁前有缺项，补丁后为空', () => {
    const dir = join(root, `raw-${caseNo++}`);
    mkdirSync(dir, { recursive: true });
    const raw = join(dir, 'raw.json');
    writeFileSync(raw, JSON.stringify(defaultTemplate));
    const before = missing(raw, '10.0.0.5');
    expect(before.join('\n')).toContain('log.loglevel=warning');
    expect(before.join('\n')).toContain('端口 25,465,587 -> blocked');
    expect(before.join('\n')).toContain('UseIPv4');
    expect(before.join('\n')).toContain('sendThrough=10.0.0.5');
    // 默认模板里已有的不应被报缺
    expect(before.join('\n')).not.toContain('geoip:private');
    expect(before.join('\n')).not.toContain('bittorrent');

    const after = patch(defaultTemplate, '10.0.0.5');
    expect(missing(after.file, '10.0.0.5')).toEqual([]);
    // sendThrough 不一致也会被发现
    expect(missing(after.file, '10.0.0.6')).toEqual(['direct：sendThrough=10.0.0.6']);
  });

  it('没有 direct freedom 出站时补丁失败（不擅自添加）', () => {
    const r = patch({ outbounds: [{ tag: 'blocked', protocol: 'blackhole' }] }, '');
    expect(r.status).not.toBe(0);
  });
});

describe.skipIf(!hasTools)('xray-hardening：读取模板（xh__fetch）', () => {
  beforeAll(() => {
    mkdirSync(binDir, { recursive: true });
    // curl 桩：输出 STUB_RESP
    const p = join(binDir, 'curl');
    writeFileSync(p, `#!/bin/sh\nprintf '%s' "$STUB_RESP"\n`);
    chmodSync(p, 0o755);
  });

  const fetchWith = (resp: string) => {
    const dir = join(root, `fetch-${caseNo++}`);
    mkdirSync(dir, { recursive: true });
    const out = join(dir, 'tpl.json');
    const r = run(`XH_TOKEN=t; rc=0; xh__fetch '${out}' || rc=$?; echo "rc=$rc"`, {
      STUB_RESP: resp,
    });
    return { ...r, file: out };
  };

  it('obj 是 JSON 字符串、xraySetting 是对象：解析两次取出模板', () => {
    const inner = JSON.stringify({ xraySetting: defaultTemplate, inboundTags: ['x'] });
    const r = fetchWith(JSON.stringify({ success: true, msg: '', obj: inner }));
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('rc=0');
    expect(JSON.parse(readFileSync(r.file, 'utf8'))).toEqual(defaultTemplate);
  });

  it('xraySetting 是字符串（旧版本）也能解析', () => {
    const inner = JSON.stringify({ xraySetting: JSON.stringify(defaultTemplate) });
    const r = fetchWith(JSON.stringify({ success: true, obj: inner }));
    expect(r.out).toContain('rc=0');
    expect(JSON.parse(readFileSync(r.file, 'utf8'))).toEqual(defaultTemplate);
  });

  it('success 不为 true 返回 1；没有模板返回 2', () => {
    expect(fetchWith(JSON.stringify({ success: false, msg: 'no' })).out).toContain('rc=1');
    expect(fetchWith(JSON.stringify({ success: true, obj: '{}' })).out).toContain('rc=2');
  });
});

describe.skipIf(!hasTools)('exit-fingerprint：生成的规则', () => {
  const runEfp = (body: string) => {
    const pb = playbooksDir();
    const script = [
      'set -eu -o pipefail',
      `source '${join(pb, 'lib', 'common.sh')}'`,
      `source '${join(pb, 'common', 'exit-fingerprint', 'apply.sh')}'`,
      body,
    ].join('\n');
    return spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  };

  it('nftables 规则：独立表，output 链 mangle 优先级，ip ttl / ip6 hoplimit 128，可重复加载', () => {
    const r = runEfp('efp__nft_content');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('table inet vps_pilot_exit {');
    expect(r.stdout).toContain('type filter hook output priority mangle; policy accept;');
    // 只改写系统默认值（64）的 TCP / UDP 包，不能无条件改写（否则破坏 NDP / MLD）
    expect(r.stdout).toContain('meta l4proto { tcp, udp } ip ttl 64 ip ttl set 128');
    expect(r.stdout).toContain('meta l4proto { tcp, udp } ip6 hoplimit 64 ip6 hoplimit set 128');
    for (const line of r.stdout.split('\n').filter((l) => l.includes('set 128'))) {
      expect(line).toMatch(/ttl 64 |hoplimit 64 /);
    }
    // 先 add 再 delete，重复加载不会因为表已存在报错
    expect(r.stdout.indexOf('add table inet vps_pilot_exit')).toBeLessThan(
      r.stdout.indexOf('delete table inet vps_pilot_exit'),
    );
    expect(r.stdout).not.toContain('forward');
  });

  it('sysctl 内容只关闭 TCP 时间戳', () => {
    const r = runEfp('efp__sysctl_content');
    expect(r.stdout).toContain('net.ipv4.tcp_timestamps = 0');
    expect(r.stdout).not.toContain('ip_default_ttl');
  });

  it('exitHost=false 时不适用（check / apply / verify 都跳过）', () => {
    const pb = playbooksDir();
    for (const fn of ['step_check', 'step_apply', 'step_verify']) {
      const script = [
        'set -eu -o pipefail',
        `source '${join(pb, 'lib', 'common.sh')}'`,
        `source '${join(pb, 'common', 'exit-fingerprint', 'apply.sh')}'`,
        fn,
        'echo UNREACHED',
      ].join('\n');
      const r = spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, WITH_EXIT_HOST: 'false' },
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('::result::not_applicable');
      expect(r.stdout).not.toContain('UNREACHED');
    }
  });

  it('systemd 服务：开机加载规则文件，停止时删表', () => {
    const r = runEfp('efp__unit_content /usr/sbin/nft');
    expect(r.stdout).toContain('Type=oneshot');
    expect(r.stdout).toContain('RemainAfterExit=yes');
    expect(r.stdout).toContain('ExecStart=/usr/sbin/nft -f /etc/vps-pilot/exit-fingerprint.nft');
    expect(r.stdout).toContain('ExecStop=-/usr/sbin/nft delete table inet vps_pilot_exit');
    expect(r.stdout).toContain('WantedBy=multi-user.target');
  });
});

describe.skipIf(!hasTools)('xray-hardening：补丁细节', () => {
  it('光秃模板补丁后 direct finalRules 最前面是 geoip:private', () => {
    const j = patch(bareTemplate, '10.0.0.5').json as Json;
    expect(j.outbounds[0].settings.finalRules[0]).toEqual({
      action: 'block',
      ip: ['geoip:private'],
    });
  });

  it('finalRules 缺 private 兜底时检查报缺项，补丁后消失', () => {
    const t = structuredClone(defaultTemplate) as Json;
    t.outbounds[0].settings.finalRules = [];
    const dir = join(root, `fr-${caseNo++}`);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, 't.json');
    writeFileSync(f, JSON.stringify(t));
    expect(missing(f, '').join('\n')).toContain('finalRules 最前面应是 geoip:private');
    expect(missing(patch(t, '').file, '')).toEqual([]);
  });

  it('本工具的规则插在 api 规则之后，重复执行位置不变', () => {
    const t = {
      outbounds: [{ tag: 'direct', protocol: 'freedom', settings: {} }],
      routing: {
        rules: [
          { type: 'field', inboundTag: ['api'], outboundTag: 'api' },
          { type: 'field', outboundTag: 'warp', domain: ['geosite:openai'] },
        ],
      },
    };
    const once = patch(t, '', 1).json as Json;
    expect((once.routing.rules as Json[]).map((x) => x.ruleTag ?? x.outboundTag)).toEqual([
      'api',
      'vps-pilot-private',
      'vps-pilot-bittorrent',
      'vps-pilot-smtp',
      'warp',
    ]);
    expect(patch(t, '', 3).json).toEqual(once);
  });
});

describe.skipIf(!hasTools)('xray-hardening：实际生效配置检查（XH_JQ_LIVE_MISSING）', () => {
  const liveWith = (cfg: unknown, st = '10.0.0.5', raw?: string) => {
    const dir = join(root, `live-${caseNo++}`);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, 'config.json');
    writeFileSync(f, raw ?? JSON.stringify(cfg));
    const r = run(`XH_CONFIG='${f}'; xh__live_missing`, { FACT_LOCAL_IPV4: st });
    expect(r.status, r.err).toBe(0);
    return r.out.split('\n').filter(Boolean);
  };

  it('补丁后的模板作为 config.json：没有缺项', () => {
    const j = patch(defaultTemplate, '10.0.0.5').json;
    expect(liveWith(j)).toEqual([]);
  });

  it('SMTP 规则 port 必须精确等于 25,465,587', () => {
    const j = structuredClone(patch(defaultTemplate, '10.0.0.5').json) as Json;
    for (const r of j.routing.rules as Json[]) {
      if (r.ruleTag === 'vps-pilot-smtp') r.port = '25';
    }
    expect(liveWith(j).join('\n')).toContain('port 精确等于 25,465,587');
  });

  it('sendThrough 不一致、access 不是 none、缺 private finalRule 都会发现', () => {
    const j = structuredClone(patch(defaultTemplate, '10.0.0.5').json) as Json;
    j.log.access = '/var/log/x.log';
    j.outbounds[0].settings.finalRules = [{ action: 'block', network: 'tcp', port: '25,465,587' }];
    const m = liveWith(j, '10.0.0.9').join('\n');
    expect(m).toContain('log.access');
    expect(m).toContain('geoip:private');
    expect(m).toContain('sendThrough');
    // 没有本机 IPv4 时不检查 sendThrough
    expect(liveWith(j, '').join('\n')).not.toContain('sendThrough');
  });

  it('config.json 不是合法 JSON 或不存在时报缺项而不是崩溃', () => {
    expect(liveWith(null, '10.0.0.5', '{bad').join('\n')).toContain('不是合法的 JSON');
    const r = run(`XH_CONFIG='${join(root, 'nope.json')}'; xh__live_missing`);
    expect(r.out).toContain('不存在');
  });
});

describe.skipIf(!hasTools)('xray-hardening：step_apply（curl 桩）', () => {
  const patched = () => patch(defaultTemplate, '10.0.0.5').json as Json;

  /** 建一个“面板”桩：按 URL 返回响应，把 argv 和表单写到日志，检查 -H @文件 的内容。 */
  function setupStub(dir: string) {
    mkdirSync(join(dir, 'bin'), { recursive: true });
    const stub = join(dir, 'bin', 'curl');
    writeFileSync(
      stub,
      `#!/bin/bash
echo "ARGV: $*" >>"$STUB_LOG"
url="\${@: -1}"
prev=""
for a in "$@"; do
  if [[ "$prev" == "-H" && "$a" == @* ]]; then
    f="\${a#@}"
    if [[ -n "$(find "$f" -perm 600)" ]]; then echo "HDR_MODE_OK" >>"$STUB_LOG"; fi
    if grep "Bearer " "$f" >/dev/null; then echo "HDR_HAS_BEARER" >>"$STUB_LOG"; fi
    echo "$f" >>"$STUB_LOG.hdrfiles"
  fi
  if [[ "$prev" == "--data-urlencode" && "$a" == xraySetting@* ]]; then
    n=$(ls "$STUB_LOG".put.* 2>/dev/null | wc -l)
    cp "\${a#xraySetting@}" "$STUB_LOG.put.$((n + 1))"
  fi
  if [[ "$prev" == "--data-urlencode" && "$a" == outboundTestUrl=* ]]; then echo "FORM_TESTURL \${a#outboundTestUrl=}" >>"$STUB_LOG"; fi
  prev="$a"
done
case "$url" in
  */xray/update) echo "PUT" >>"$STUB_LOG"; printf '%s' "$STUB_UPDATE_RESP" ;;
  */server/restartXrayService) echo "RESTART" >>"$STUB_LOG"; printf '%s' "\${STUB_RESTART_RESP:-ok}" ;;
  */xray/) printf '%s' "$STUB_FETCH_RESP" ;;
esac
`,
    );
    chmodSync(stub, 0o755);
    // 假的 systemctl：记录参数；STUB_SYSTEMCTL_FAIL 非空时失败
    const sc = join(dir, 'bin', 'systemctl');
    writeFileSync(
      sc,
      `#!/bin/bash
echo "SYSTEMCTL $*" >>"$STUB_LOG"
if [[ -n "\${STUB_SYSTEMCTL_FAIL:-}" ]]; then exit 1; fi
exit 0
`,
    );
    chmodSync(sc, 0o755);
    // 假的 xray：STUB_XRAY_FAIL 非空时预检失败；记录是否收到 -format json 和 .json 文件
    const xbin = join(dir, 'xbin');
    mkdirSync(xbin, { recursive: true });
    const arch = { x86_64: 'amd64', aarch64: 'arm64' }[
      process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    ];
    const x = join(xbin, `xray-linux-${arch}`);
    writeFileSync(
      x,
      `#!/bin/bash
echo "XRAY $*" >>"$STUB_LOG"
case "\${@: -1}" in *.json) echo "XRAY_JSON_EXT" >>"$STUB_LOG" ;; esac
if [[ -n "\${STUB_XRAY_FAIL:-}" ]]; then echo "bad config: boom"; exit 1; fi
exit 0
`,
    );
    chmodSync(x, 0o755);
    return { bin: join(dir, 'bin'), xbin };
  }

  const fetchResp = (tpl: unknown, extra: Json = {}) =>
    JSON.stringify({
      success: true,
      obj: JSON.stringify({
        xraySetting: tpl,
        outboundTestUrl: 'https://example.test/204',
        ...extra,
      }),
    });

  function runApply(opts: {
    update?: string;
    restart?: string;
    xrayFail?: boolean;
    live?: unknown;
    listening?: boolean;
    tpl?: unknown;
    preOrig?: string;
    systemctlFail?: boolean;
  }) {
    const dir = join(root, `apply-${caseNo++}`);
    mkdirSync(dir, { recursive: true });
    const { bin, xbin } = setupStub(dir);
    const log = join(dir, 'log.txt');
    writeFileSync(log, '');
    const cfg = join(dir, 'config.json');
    if (opts.preOrig !== undefined) {
      mkdirSync(join(dir, 'state'), { recursive: true });
      writeFileSync(join(dir, 'state', 'xray-template.orig.json'), opts.preOrig);
    }
    if (opts.live !== undefined) writeFileSync(cfg, JSON.stringify(opts.live));
    const body = [
      `XH_CONFIG='${cfg}'`,
      `XH_BIN_DIR='${xbin}'`,
      'vp_wait_until() { shift 2; "$@"; }',
      `xh__token() { echo secret-token-123; }`,
      `xh__xray_listening() { ${opts.listening === false ? 'return 1' : 'return 0'}; }`,
      'step_apply',
      'echo APPLY_DONE',
    ].join('\n');
    const r = run(body, {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      STUB_LOG: log,
      STUB_FETCH_RESP: fetchResp(opts.tpl ?? defaultTemplate),
      STUB_UPDATE_RESP: opts.update ?? '{"success":true}',
      STUB_RESTART_RESP: opts.restart ?? '{"success":true}',
      VP_STATE_DIR: join(dir, 'state'),
      ...(opts.systemctlFail ? { STUB_SYSTEMCTL_FAIL: '1' } : {}),
      ...(opts.xrayFail ? { STUB_XRAY_FAIL: '1' } : {}),
      FACT_LOCAL_IPV4: '10.0.0.5',
      IN_INBOUND_PORT: '24443',
    });
    const text = readFileSync(log, 'utf8');
    const hdrs = (() => {
      try {
        return readFileSync(`${log}.hdrfiles`, 'utf8').split('\n').filter(Boolean);
      } catch {
        return [];
      }
    })();
    return { ...r, log: text, hdrs, dir, logPath: log };
  }

  const errorOf = (out: string) => /::error::([A-Z0-9_]+)::/.exec(out)?.[1];

  it('成功路径：预检 → 备份 → 写回（含 xraySetting 和 outboundTestUrl）→ 重启', () => {
    const r = runApply({ live: patched() });
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.out).toContain('APPLY_DONE');
    const lines = r.log.split('\n');
    const idx = (k: string) => lines.findIndex((l) => l.startsWith(k));
    expect(idx('XRAY run -test -format json -c')).toBeGreaterThanOrEqual(0);
    expect(idx('PUT')).toBeGreaterThan(idx('XRAY'));
    expect(idx('RESTART')).toBeGreaterThan(idx('PUT'));
    expect(r.log).toContain('XRAY_JSON_EXT');
    expect(r.log).toContain('FORM_TESTURL https://example.test/204');
    expect(r.log).toContain('--data-urlencode xraySetting@');
    // 备份的是原模板，权限 0600
    const orig = join(r.dir, 'state', 'xray-template.orig.json');
    expect(JSON.parse(readFileSync(orig, 'utf8'))).toEqual(defaultTemplate);
    expect(statSync(orig).mode & 0o777).toBe(0o600);
    // prev：本次运行前的模板，0600
    const prev = join(r.dir, 'state', 'xray-template.prev.json');
    expect(JSON.parse(readFileSync(prev, 'utf8'))).toEqual(defaultTemplate);
    expect(statSync(prev).mode & 0o777).toBe(0o600);
  });

  it('备份已存在时不覆盖', () => {
    const r = runApply({ live: patched(), preOrig: '{"keep":true}' });
    expect(r.status, r.out + r.err).toBe(0);
    expect(readFileSync(join(r.dir, 'state', 'xray-template.orig.json'), 'utf8')).toBe(
      '{"keep":true}',
    );
  });

  it('curl 参数里不出现 token；请求头文件是 0600、含 Bearer、用完删除', () => {
    const r = runApply({ live: patched() });
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.log).not.toContain('secret-token-123');
    expect(r.out).not.toContain('secret-token-123');
    expect(r.log).toContain('HDR_MODE_OK');
    expect(r.log).toContain('HDR_HAS_BEARER');
    expect(r.hdrs.length).toBeGreaterThan(0);
    for (const f of r.hdrs) expect(existsSync(f)).toBe(false);
  });

  it('预检失败：报 E_XRAY_TEMPLATE，不写回', () => {
    const r = runApply({ xrayFail: true, live: patched() });
    expect(r.status).not.toBe(0);
    expect(errorOf(r.out)).toBe('E_XRAY_TEMPLATE');
    expect(r.log).not.toContain('PUT');
    expect(r.log).not.toContain('RESTART');
  });

  it('success:false：报 E_XUI_API，并清理临时文件', () => {
    const r = runApply({ update: '{"success":false,"msg":"bad template"}', live: patched() });
    expect(r.status).not.toBe(0);
    expect(errorOf(r.out)).toBe('E_XUI_API');
    expect(r.out).toContain('bad template');
    expect(r.log).not.toContain('RESTART');
  });

  it('面板 API 重启失败：退回 systemctl restart x-ui，成功则继续', () => {
    const r = runApply({ restart: '{"success":false,"msg":"nope"}', live: patched() });
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.log).toContain('SYSTEMCTL restart x-ui');
    expect(r.log.split('\n').filter((l) => l === 'PUT')).toHaveLength(1);
  });

  it('API 和 systemctl 重启都失败：回滚到 prev 模板并报错', () => {
    const r = runApply({
      restart: '{"success":false,"msg":"nope"}',
      systemctlFail: true,
      live: patched(),
    });
    expect(r.status).not.toBe(0);
    expect(errorOf(r.out)).toBe('E_XRAY_HARDENING_ROLLED_BACK');
    expect(r.log.split('\n').filter((l) => l === 'PUT')).toHaveLength(2);
    const puts = readdirSync(r.dir)
      .filter((f) => f.startsWith('log.txt.put.'))
      .sort();
    expect(JSON.parse(readFileSync(join(r.dir, puts[1] as string), 'utf8'))).toEqual(
      defaultTemplate,
    );
  });

  it('已有 orig 且本次模板不同：回滚写回的是本次运行前的模板，不是 orig', () => {
    const r = runApply({ live: defaultTemplate, preOrig: '{"first":true}', tpl: bareTemplate });
    expect(errorOf(r.out)).toBe('E_XRAY_HARDENING_ROLLED_BACK');
    const puts = readdirSync(r.dir)
      .filter((f) => f.startsWith('log.txt.put.'))
      .sort();
    expect(puts).toHaveLength(2);
    expect(JSON.parse(readFileSync(join(r.dir, puts[1] as string), 'utf8'))).toEqual(bareTemplate);
    // orig 保持最初状态
    expect(readFileSync(join(r.dir, 'state', 'xray-template.orig.json'), 'utf8')).toBe(
      '{"first":true}',
    );
  });

  it('config.json 没有生效：写回原模板并重启，报 E_XRAY_HARDENING_ROLLED_BACK', () => {
    const r = runApply({ live: defaultTemplate });
    expect(r.status).not.toBe(0);
    expect(errorOf(r.out)).toBe('E_XRAY_HARDENING_ROLLED_BACK');
    // 两次写回、两次重启；第二次写回的是原模板
    expect(r.log.split('\n').filter((l) => l === 'PUT')).toHaveLength(2);
    expect(r.log.split('\n').filter((l) => l === 'RESTART')).toHaveLength(2);
    const puts = readdirSync(r.dir)
      .filter((f) => f.startsWith('log.txt.put.'))
      .sort();
    expect(puts).toHaveLength(2);
    expect(JSON.parse(readFileSync(join(r.dir, puts[1] as string), 'utf8'))).toEqual(
      defaultTemplate,
    );
  });

  it('xray 不监听节点端口：同样回滚', () => {
    const r = runApply({ live: patched(), listening: false });
    expect(errorOf(r.out)).toBe('E_XRAY_HARDENING_ROLLED_BACK');
    expect(r.log.split('\n').filter((l) => l === 'PUT')).toHaveLength(2);
  });

  it('没有本机 IPv4（local / public 都空）：失败并说明', () => {
    const dir = join(root, `apply-noip-${caseNo++}`);
    mkdirSync(dir, { recursive: true });
    const r = run(['xh__token() { echo t; }', 'FACT_LOCAL_IPV4=""', 'step_apply'].join('\n'), {
      FACT_PUBLIC_IPV4: '',
    });
    expect(errorOf(r.out), r.out + r.err).toBe('E_NO_LOCAL_IPV4');
  });
});

describe.skipIf(!hasTools)('xray-hardening：XH_JQ_LIVE_MISSING 正反例', () => {
  it('正例（补丁后）为空、反例（默认模板）有缺项', () => {
    const run1 = (tpl: unknown) => {
      const dir = join(root, `jl-${caseNo++}`);
      mkdirSync(dir, { recursive: true });
      const f = join(dir, 'c.json');
      writeFileSync(f, JSON.stringify(tpl));
      const r = run(
        `jq -r --arg st 10.0.0.5 --arg ports "$XH_SMTP_PORTS" "$XH_JQ_LIVE_MISSING" '${f}'`,
      );
      return r.out.split('\n').filter(Boolean);
    };
    expect(run1(patch(defaultTemplate, '10.0.0.5').json)).toEqual([]);
    expect(run1(defaultTemplate).length).toBeGreaterThan(0);
  });
});
