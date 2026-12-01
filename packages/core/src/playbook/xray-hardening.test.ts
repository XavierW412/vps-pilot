import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
    // 原有规则全部保留，顺序不变
    expect(rules.slice(0, 4)).toEqual(defaultTemplate.routing.rules);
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
    expect(direct.settings.domainStrategy).toBe('AsIs');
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
    expect(j.outbounds[0].settings.finalRules).toEqual([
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
    expect(r.stdout).toContain('ip ttl set 128');
    expect(r.stdout).toContain('ip6 hoplimit set 128');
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

  it('systemd 服务：开机加载规则文件，停止时删表', () => {
    const r = runEfp('efp__unit_content /usr/sbin/nft');
    expect(r.stdout).toContain('Type=oneshot');
    expect(r.stdout).toContain('RemainAfterExit=yes');
    expect(r.stdout).toContain('ExecStart=/usr/sbin/nft -f /etc/vps-pilot/exit-fingerprint.nft');
    expect(r.stdout).toContain('ExecStop=-/usr/sbin/nft delete table inet vps_pilot_exit');
    expect(r.stdout).toContain('WantedBy=multi-user.target');
  });
});
