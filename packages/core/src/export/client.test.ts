import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { loadVersionsLock } from '../playbook/loader.js';
import type { CdnNode } from './cdn.js';
import {
  buildClientExits,
  buildClientExitsFrom,
  type ClientRules,
  clientRulesFromLock,
  type ExitSpec,
  entriesFileOf,
  mihomoConfigV2,
  readEntriesFile,
  relayExitName,
  safeExitName,
  singBoxOutboundsV2,
} from './client.js';
import type { Hysteria2Node } from './hysteria2.js';
import type { RealityNode } from './reality.js';

const reality = (server: string, port: number): RealityNode => ({
  name: 'ignored',
  server,
  port,
  uuid: '11111111-2222-4333-8444-555555555555',
  sni: 'www.microsoft.com',
  publicKey: 'PUBKEY',
  shortId: 'abcd1234',
  fingerprint: 'chrome',
});
const hy2 = (server: string, port: number): Hysteria2Node => ({
  name: 'ignored',
  server,
  port,
  password: 'pw',
  sni: 'www.microsoft.com',
  pinSHA256: 'ab'.repeat(32),
  certPem: 'PEM\n',
});
const cdn: CdnNode = {
  name: 'ignored',
  hostname: 'static-1a2b.example.com',
  port: 2053,
  uuid: '99999999-2222-4333-8444-555555555555',
  path: '/AbC123',
};

const rules: ClientRules = {
  repo: 'MetaCubeX/meta-rules-dat',
  commit: 'd937cf3145c4e086d941df59fe718ae4b583e2a8',
  urlTemplate: 'https://cdn.example/gh/{repo}@{commit}/{path}',
};

const single = (withCdn: boolean): ExitSpec[] => [
  {
    id: 'main',
    name: 'tokyo',
    reality: reality('203.0.113.9', 24000),
    hysteria2: hy2('203.0.113.9', 24000),
    cdn: withCdn ? cdn : undefined,
  },
];
const relay = (withCdn: boolean): ExitSpec[] => [
  {
    id: 'landing',
    name: 'tokyo',
    reality: reality('198.51.100.1', 24001),
    hysteria2: hy2('198.51.100.1', 24001),
    cdn: withCdn ? cdn : undefined,
  },
  {
    id: 'relay',
    name: relayExitName('tokyo'),
    reality: reality('198.51.100.1', 26001),
    hysteria2: hy2('198.51.100.1', 26001),
  },
];

describe('buildClientExitsFrom：多个入口的出口', () => {
  it('Hysteria2 入口的 kind 是 hysteria2（不是入口规格里的主协议）', () => {
    const [exit] = buildClientExitsFrom([
      {
        id: 'rack',
        name: 'rack',
        entries: [
          {
            kind: 'reality',
            label: '经中转',
            reality: reality('198.51.100.2', 26001),
            hysteria2: hy2('198.51.100.2', 26001),
          },
        ],
      },
    ]);
    expect(exit?.entries.map((e) => [e.kind, e.name])).toEqual([
      ['reality', 'rack · 经中转 Reality'],
      ['hysteria2', 'rack · 经中转 Hysteria2'],
    ]);
  });
});

describe('buildClientExits', () => {
  it('单机（无 CDN）：一个出口，Reality → Hysteria2，命名统一', () => {
    const [exit, ...rest] = buildClientExits(single(false));
    expect(rest).toHaveLength(0);
    expect(exit?.id).toBe('main');
    expect(exit?.name).toBe('tokyo');
    expect(exit?.entries.map((e) => [e.kind, e.name, e.backup])).toEqual([
      ['reality', 'tokyo · Reality', false],
      ['hysteria2', 'tokyo · Hysteria2', false],
    ]);
  });

  it('单机（含 CDN）：CDN 在最后且标记为备用，没有 sing-box 表示', () => {
    const exit = buildClientExits(single(true))[0];
    expect(exit?.entries.map((e) => e.kind)).toEqual(['reality', 'hysteria2', 'cdn']);
    const c = exit?.entries[2];
    expect(c).toMatchObject({ name: 'tokyo · CDN 备用', backup: true });
    expect(c?.singBox).toBeUndefined();
    expect(c?.mihomo.name).toBe('tokyo · CDN 备用');
    expect(c?.mihomo.network).toBe('xhttp');
  });

  it('中转 + 落地（含 relayOwnNode、CDN）：落地出口在前，CDN 挂在落地出口，中转自有出口在后', () => {
    const exits = buildClientExits(relay(true));
    expect(exits.map((e) => e.id)).toEqual(['landing', 'relay']);
    expect(exits.map((e) => e.name)).toEqual(['tokyo', 'tokyo-中转']);
    expect(exits[0]?.entries.map((e) => e.name)).toEqual([
      'tokyo · Reality',
      'tokyo · Hysteria2',
      'tokyo · CDN 备用',
    ]);
    expect(exits[1]?.entries.map((e) => e.name)).toEqual([
      'tokyo-中转 · Reality',
      'tokyo-中转 · Hysteria2',
    ]);
  });

  it('名字里没有 IP；分享链接的 #备注与节点名一致；多次导出结果相同', () => {
    const exits = buildClientExits(relay(true));
    for (const e of exits.flatMap((x) => x.entries)) {
      expect(e.name).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
      expect(decodeURIComponent(e.shareLink.split('#')[1] as string)).toBe(e.name);
      expect(e.shareLink.split('#')).toHaveLength(2);
    }
    expect(buildClientExits(relay(true))).toEqual(exits);
  });
});

describe('mihomoConfigV2', () => {
  const cfgOf = (specs: ExitSpec[]) => {
    const yaml = mihomoConfigV2(buildClientExits(specs), { rules });
    return {
      yaml,
      cfg: parse(yaml) as {
        proxies: Array<{ name: string }>;
        'proxy-groups': Array<{ name: string; type: string; proxies: string[] }>;
        'rule-providers': Record<string, Record<string, unknown>>;
        rules: string[];
      },
    };
  };

  it('没有 url-test / fallback / load-balance，也没有 geodata-mode / GEOSITE / GEOIP', () => {
    const { yaml } = cfgOf(relay(true));
    expect(yaml).not.toMatch(/url-test|fallback|load-balance|geodata-mode|GEOSITE|GEOIP/);
  });

  it('每个出口一个 select 组；PROXY 只列出出口（没有 DIRECT）；CDN 在出口组最后', () => {
    const { cfg } = cfgOf(relay(true));
    expect(cfg['proxy-groups'].every((g) => g.type === 'select')).toBe(true);
    expect(cfg['proxy-groups'].map((g) => g.name)).toEqual(['PROXY', 'tokyo', 'tokyo-中转']);
    expect(cfg['proxy-groups'][0]?.proxies).toEqual(['tokyo', 'tokyo-中转']);
    expect(cfg['proxy-groups'][1]?.proxies).toEqual([
      'tokyo · Reality',
      'tokyo · Hysteria2',
      'tokyo · CDN 备用',
    ]);
    expect(cfg.proxies).toHaveLength(5);
    // 每个组成员都是真实存在的节点
    const names = new Set(cfg.proxies.map((p) => p.name));
    for (const m of cfg['proxy-groups'].slice(1).flatMap((g) => g.proxies)) {
      expect(names.has(m)).toBe(true);
    }
  });

  it('rule-providers 的 URL 含固定 commit；规则顺序固定，最后 MATCH,PROXY', () => {
    const { cfg } = cfgOf(single(false));
    expect(Object.keys(cfg['rule-providers'])).toEqual([
      'private_domain',
      'private_ip',
      'overseas_domain',
      'ai_domain',
      'telegram_ip',
      'cn_domain',
      'cn_ip',
    ]);
    expect(cfg['rule-providers'].cn_domain).toEqual({
      type: 'http',
      format: 'mrs',
      behavior: 'domain',
      url: `https://cdn.example/gh/MetaCubeX/meta-rules-dat@${rules.commit}/geo/geosite/cn.mrs`,
      interval: 86400,
      path: './rules/cn_domain.mrs',
      // 规则集直连下载：节点不通时也要能拿到规则
      proxy: 'DIRECT',
    });
    expect(cfg['rule-providers'].cn_ip).toMatchObject({
      behavior: 'ipcidr',
      url: expect.stringContaining('/geo/geoip/cn.mrs'),
    });
    // 海外热门与 AI 规则集：固定 commit + 正确 behavior
    expect(cfg['rule-providers'].overseas_domain).toMatchObject({
      behavior: 'domain',
      url: expect.stringContaining('/geo/geosite/geolocation-!cn.mrs'),
    });
    expect(cfg['rule-providers'].ai_domain).toMatchObject({
      behavior: 'domain',
      url: expect.stringContaining('/geo/geosite/category-ai-!cn.mrs'),
    });
    expect(cfg['rule-providers'].telegram_ip).toMatchObject({
      behavior: 'ipcidr',
      url: expect.stringContaining('/geo/geoip/telegram.mrs'),
    });
    expect(cfg.rules).toEqual([
      'RULE-SET,private_domain,DIRECT',
      'RULE-SET,private_ip,DIRECT,no-resolve',
      'DST-PORT,3478,PROXY',
      'DST-PORT,5349,PROXY',
      'DST-PORT,19302,PROXY',
      'RULE-SET,ai_domain,PROXY',
      'RULE-SET,overseas_domain,PROXY',
      'RULE-SET,telegram_ip,PROXY,no-resolve',
      'RULE-SET,cn_domain,DIRECT',
      'RULE-SET,cn_ip,DIRECT,no-resolve',
      'MATCH,PROXY',
    ]);
  });

  it('海外 / AI 规则排在国内直连之前（国内白名单不会误伤海外站点）', () => {
    const { cfg } = cfgOf(single(false));
    const at = (rule: string) => cfg.rules.indexOf(rule);
    expect(at('RULE-SET,overseas_domain,PROXY')).toBeGreaterThan(-1);
    expect(at('RULE-SET,overseas_domain,PROXY')).toBeLessThan(at('RULE-SET,cn_domain,DIRECT'));
    expect(at('RULE-SET,ai_domain,PROXY')).toBeLessThan(at('RULE-SET,cn_domain,DIRECT'));
    expect(at('RULE-SET,telegram_ip,PROXY,no-resolve')).toBeLessThan(
      at('RULE-SET,cn_ip,DIRECT,no-resolve'),
    );
  });

  it('DNS：fake-ip；国内域名走国内 DoH，其余经所选节点用国外 DoH 解析', () => {
    const { cfg } = cfgOf(single(false)) as unknown as {
      cfg: { dns: Record<string, unknown> };
    };
    const dns = cfg.dns;
    expect(dns.enable).toBe(true);
    expect(dns['enhanced-mode']).toBe('fake-ip');
    expect(dns.ipv6).toBe(false);
    // 国外 DNS 走代理（#PROXY），不落国内 DNS
    expect(dns.nameserver).toEqual([
      'https://1.1.1.1/dns-query#PROXY',
      'https://8.8.8.8/dns-query#PROXY',
    ]);
    // 国内域名单独走国内 DoH；规则集下载域名也直连解析（节点不通时也要能下到规则）
    expect(dns['nameserver-policy']).toEqual({
      'rule-set:cn_domain': ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
      'rule-set:private_domain': ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
      'cdn.example': ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
    });
    // 节点域名用国内 DoH 直连解析（CDN 备用入口是域名）
    expect(dns['proxy-server-nameserver']).toEqual(['https://dns.alidns.com/dns-query']);
    expect(dns['default-nameserver']).toEqual(['223.5.5.5', '119.29.29.29']);
    // 直连出站用国内 DoH 解析：节点全断切直连模式时海外域名也能解析
    expect(dns['direct-nameserver']).toEqual([
      'https://dns.alidns.com/dns-query',
      'https://doh.pub/dns-query',
    ]);
    // 局域网与国内域名不用 fake-ip（拿真实 IP）
    expect(dns['fake-ip-filter']).toEqual(
      expect.arrayContaining(['rule-set:private_domain', 'rule-set:cn_domain', '+.lan']),
    );
  });

  it('规则集 URL 模板解析不出主机名时，nameserver-policy 只有两个规则集键', () => {
    const yaml = mihomoConfigV2(buildClientExits(single(false)), {
      rules: { ...rules, urlTemplate: '{path}' },
    });
    const dns = (parse(yaml) as { dns: Record<string, unknown> }).dns;
    expect(Object.keys(dns['nameserver-policy'] as object)).toEqual([
      'rule-set:cn_domain',
      'rule-set:private_domain',
    ]);
  });

  it('YAML 里没有锚点 / 别名（用户手改配置时看得懂）', () => {
    const { yaml } = cfgOf(single(true));
    expect(yaml).not.toMatch(/[&*]a\d+\b/);
  });

  it('不写 external-controller（无密码的面板接口不安全，交给客户端自己开）；不开局域网与 IPv6', () => {
    const { cfg } = cfgOf(single(false)) as unknown as { cfg: Record<string, unknown> };
    expect(cfg).not.toHaveProperty('external-controller');
    expect(cfg['allow-lan']).toBe(false);
    expect(cfg.ipv6).toBe(false);
  });

  it('开了嗅探：域名规则对直接连 IP 的流量也生效', () => {
    const { cfg } = cfgOf(single(false)) as unknown as {
      cfg: { sniffer: Record<string, unknown> };
    };
    expect(cfg.sniffer.enable).toBe(true);
    expect(cfg.sniffer['override-destination']).toBe(true);
    expect(cfg.sniffer['skip-domain']).toEqual(['Mijia Cloud', '+.push.apple.com']);
  });

  it('有 CDN 入口时头部注明 Mihomo 版本要求，没有则不写', () => {
    expect(cfgOf(single(true)).yaml).toContain('v1.19.22');
    expect(cfgOf(single(false)).yaml).not.toContain('v1.19.22');
  });

  it('头部注明 Reality 需要 X25519MLKEM768 混合密钥交换和 Mihomo 版本下限', () => {
    const yaml = cfgOf(single(false)).yaml;
    const note = yaml.split('\n').find((l) => l.includes('X25519MLKEM768'));
    expect(note).toBeDefined();
    expect(note?.startsWith('# ')).toBe(true); // 是注释行，不会破坏 YAML
    expect(note).toContain('v1.19.9'); // Mihomo 版本下限
  });
});

describe('singBoxOutboundsV2', () => {
  it('入口出站 + 出口 selector + proxy selector；无 urltest；CDN 不在其中', () => {
    const outs = singBoxOutboundsV2(buildClientExits(relay(true)));
    expect(JSON.stringify(outs)).not.toMatch(/urltest|xhttp|CDN/);
    expect(outs.map((o) => `${o.type}:${o.tag}`)).toEqual([
      'vless:tokyo · Reality',
      'hysteria2:tokyo · Hysteria2',
      'vless:tokyo-中转 · Reality',
      'hysteria2:tokyo-中转 · Hysteria2',
      'selector:tokyo',
      'selector:tokyo-中转',
      'selector:proxy',
    ]);
    expect(outs[4]).toMatchObject({
      outbounds: ['tokyo · Reality', 'tokyo · Hysteria2'],
      default: 'tokyo · Reality',
    });
    expect(outs[6]?.outbounds).toEqual(['tokyo', 'tokyo-中转']);
  });
});

describe('entries.json', () => {
  it('不含 mihomo / sing-box 字段；可读回；格式不对返回 undefined', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-entries-'));
    expect(readEntriesFile(dir)).toBeUndefined();
    const data = entriesFileOf(buildClientExits(single(true)));
    expect(JSON.stringify(data)).not.toContain('mihomo');
    writeFileSync(join(dir, 'entries.json'), JSON.stringify(data));
    expect(readEntriesFile(dir)).toEqual(data);
    writeFileSync(join(dir, 'entries.json'), '{"exits":[{"id":1}]}');
    expect(readEntriesFile(dir)).toBeUndefined();
    writeFileSync(join(dir, 'entries.json'), 'not json');
    expect(readEntriesFile(dir)).toBeUndefined();
  });
});

describe('clientRulesFromLock', () => {
  it('读取 versions.lock.yaml 里固定的 commit，并校验格式', () => {
    const r = clientRulesFromLock(loadVersionsLock());
    expect(r.repo).toBe('MetaCubeX/meta-rules-dat');
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(r.urlTemplate).toContain('testingcf.jsdelivr.net');
    expect(() => clientRulesFromLock({ components: {} })).toThrow('client-rules');
    expect(() =>
      clientRulesFromLock({
        components: { 'client-rules': { repo: 'a/b', commit: 'main', urlTemplate: 'x' } },
      }),
    ).toThrow('40 位');
  });
});

describe('safeExitName', () => {
  it('与 PROXY / DIRECT 等保留名重名时加后缀，其他名字不变', () => {
    expect(safeExitName('PROXY')).toBe('PROXY-节点');
    expect(safeExitName('direct')).toBe('direct-节点');
    expect(safeExitName('home')).toBe('home');
  });
});
