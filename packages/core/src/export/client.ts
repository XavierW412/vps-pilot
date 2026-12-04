/**
 * 客户端导出 v2：出口 → 入口，全部手动选择（D37 / D41）。
 * 每个出口一个 select 组，成员是该出口的入口（Reality → Hysteria2 → CDN，固定顺序）；
 * 不生成任何 url-test / fallback / load-balance。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { type CdnNode, mihomoCdnProxy, vlessXhttpShareLink } from './cdn.js';
import { compatNotesFor } from './compat.js';
import {
  type Hysteria2Node,
  hysteria2ShareLink,
  mihomoHysteria2Proxy,
  singBoxHysteria2Outbound,
} from './hysteria2.js';
import { mihomoProxy, type RealityNode, singBoxOutbound, vlessShareLink } from './reality.js';

export type EntryKind = 'reality' | 'hysteria2' | 'cdn';

export interface ClientEntry {
  kind: EntryKind;
  /** 客户端里显示的节点名（也是分享链接的 #备注） */
  name: string;
  /** 备用 / 慢速入口（CDN） */
  backup: boolean;
  shareLink: string;
  mihomo: Record<string, unknown> & { name: string };
  /** CDN（XHTTP）没有 sing-box 表示 */
  singBox?: Record<string, unknown>;
}

export interface ClientExit {
  /** 角色名：main（单机）/ landing（落地）/ relay（中转自有节点） */
  id: string;
  /** 出口组名 */
  name: string;
  entries: ClientEntry[];
}

/** 一个出口里的一个入口（客户端里的一条节点）。 */
export interface ClientEntrySpec {
  kind: EntryKind;
  /** 入口标签后缀（默认用 kind 的中文名；例如“经中转 Reality”“直连 Hysteria2”） */
  label?: string;
  /** 是否为备用入口（CDN 或 IPv6） */
  backup?: boolean;
  reality?: RealityNode;
  hysteria2?: Hysteria2Node;
  cdn?: CdnNode;
}

/** 一个出口（客户端里的一个选择组）的原始参数。 */
export interface ClientExitSpec {
  id: string;
  name: string;
  entries: ClientEntrySpec[];
}

/**
 * 一个出口的原始节点参数（老结构：主入口 + 可选 Hysteria2 / CDN）。
 * 节点自带的 name 会被忽略，统一按出口名重新命名。
 */
export interface ExitSpec {
  id: string;
  name: string;
  reality: RealityNode;
  hysteria2?: Hysteria2Node;
  ipv6?: {
    reality: RealityNode;
    hysteria2?: Hysteria2Node;
  };
  cdn?: CdnNode;
}

export const ENTRY_LABELS: Record<EntryKind, string> = {
  reality: 'Reality',
  hysteria2: 'Hysteria2',
  cdn: 'CDN 备用',
};

/** 入口名：`<出口名> · Reality` 等。名字里不含 IP，同一份计划多次导出保持不变。 */
export const entryName = (exitName: string, kind: EntryKind) =>
  `${exitName} · ${ENTRY_LABELS[kind]}`;

/** 中转自有节点的出口名：`<基础名>-中转`。 */
export const relayExitName = (baseName: string) => `${baseName}-中转`;

function withFragment(link: string, name: string): string {
  const i = link.indexOf('#');
  return `${i < 0 ? link : link.slice(0, i)}#${encodeURIComponent(name)}`;
}

/** 按用途手动分流的选择组（默认跟随 PROXY，不做自动测速）。 */
export const PURPOSE_GROUPS = ['AI', '流媒体', 'Telegram'] as const;

/** Mihomo 内置策略名、本工具的 PROXY / 用途组和 sing-box 的 proxy selector：出口组不能与它们重名 */
const RESERVED_GROUP_NAMES = new Set([
  'proxy',
  'direct',
  'reject',
  'reject-drop',
  'pass',
  'global',
  'compatible',
  'ai',
  '流媒体',
  'telegram',
]);

/** 出口组名与保留名冲突（不区分大小写）时加后缀“-节点”。 */
export function safeExitName(name: string): string {
  return RESERVED_GROUP_NAMES.has(name.trim().toLowerCase()) ? `${name}-节点` : name;
}

/** 入口名：`<出口名> · <标签>`。名字里不含 IP，同一份计划多次导出保持不变。 */
export const entryLabel = (kind: EntryKind, label?: string): string => label ?? ENTRY_LABELS[kind];

/** 出口 + 入口 → 客户端里的节点名。 */
export const entryNameOf = (exitName: string, kind: EntryKind, label?: string): string =>
  `${exitName} · ${entryLabel(kind, label)}`;

/**
 * 把出口定义变成客户端里的出口组（每组若干入口）。
 * 一个出口可以有多个入口：直连、经中转、CDN 备用……
 */
export function buildClientExitsFrom(input: ClientExitSpec[]): ClientExit[] {
  return input.map((spec) => {
    const name = safeExitName(spec.name);
    const entries: ClientEntry[] = [];
    for (const e of spec.entries) {
      if (e.reality) {
        const n = entryNameOf(name, 'reality', e.label ? `${e.label} Reality` : undefined);
        const reality = { ...e.reality, name: n };
        entries.push({
          kind: e.kind,
          name: n,
          backup: Boolean(e.backup),
          shareLink: vlessShareLink(reality),
          mihomo: mihomoProxy(reality) as ClientEntry['mihomo'],
          singBox: singBoxOutbound(reality),
        });
      }
      if (e.hysteria2) {
        const n = entryNameOf(name, 'hysteria2', e.label ? `${e.label} Hysteria2` : undefined);
        const hy2 = { ...e.hysteria2, name: n };
        entries.push({
          kind: 'hysteria2',
          name: n,
          backup: Boolean(e.backup),
          shareLink: hysteria2ShareLink(hy2),
          mihomo: mihomoHysteria2Proxy(hy2),
          singBox: singBoxHysteria2Outbound(hy2),
        });
      }
      if (e.cdn) {
        const n = entryNameOf(name, 'cdn', e.label);
        entries.push({
          kind: 'cdn',
          name: n,
          backup: true,
          shareLink: withFragment(vlessXhttpShareLink(e.cdn), n),
          mihomo: { ...mihomoCdnProxy(e.cdn), name: n },
        });
      }
    }
    return { id: spec.id, name, entries };
  });
}

/** 老结构（一个出口 = 主入口 + 可选 Hysteria2 / CDN）→ 新结构。 */
export function buildClientExits(input: ExitSpec[]): ClientExit[] {
  return buildClientExitsFrom(
    input.map((s) => ({
      id: s.id,
      name: s.name,
      entries: [
        { kind: 'reality' as const, reality: s.reality, hysteria2: s.hysteria2 },
        ...(s.ipv6
          ? [
              {
                kind: 'reality' as const,
                label: 'IPv6',
                backup: true,
                reality: s.ipv6.reality,
                hysteria2: s.ipv6.hysteria2,
              },
            ]
          : []),
        ...(s.cdn ? [{ kind: 'cdn' as const, cdn: s.cdn }] : []),
      ],
    })),
  );
}

/** 客户端规则集（MetaCubeX/meta-rules-dat，固定 commit），取自 playbooks/versions.lock.yaml。 */
export interface ClientRules {
  repo: string;
  commit: string;
  /** sing-box `.srs` 规则集位于 sing 分支，需单独锁定 commit */
  singCommit?: string;
  urlTemplate: string;
}

export const CLIENT_RULES_COMPONENT = 'client-rules';
export const SING_BOX_MIN_VERSION = '1.12.0';
export const SING_RULES_DEFAULT_COMMIT = 'd37014342223f40c896edf6e3ed68604925fa16d';

export function clientRulesFromLock(lock: {
  components: Record<string, Record<string, string>>;
}): ClientRules {
  const c = lock.components[CLIENT_RULES_COMPONENT];
  if (!c?.repo || !c.commit || !c.singCommit || !c.urlTemplate) {
    throw new Error(
      `versions.lock.yaml 缺少 components.${CLIENT_RULES_COMPONENT}（repo / commit / singCommit / urlTemplate）`,
    );
  }
  if (!/^[0-9a-f]{40}$/.test(c.commit) || !/^[0-9a-f]{40}$/.test(c.singCommit)) {
    throw new Error(`${CLIENT_RULES_COMPONENT}.commit / singCommit 必须是 40 位 commit sha`);
  }
  return {
    repo: c.repo,
    commit: c.commit,
    singCommit: c.singCommit,
    urlTemplate: c.urlTemplate,
  };
}

function ruleUrl(rules: ClientRules, path: string): string {
  return rules.urlTemplate
    .replaceAll('{repo}', rules.repo)
    .replaceAll('{commit}', rules.commit)
    .replaceAll('{path}', path);
}

function singRuleUrl(rules: ClientRules, path: string): string {
  return rules.urlTemplate
    .replaceAll('{repo}', rules.repo)
    .replaceAll('{commit}', rules.singCommit ?? SING_RULES_DEFAULT_COMMIT)
    .replaceAll('{path}', path);
}

/**
 * 客户端规则集（全部来自同一固定 commit）：[名称, behavior, 仓库内路径]。
 * - private_* / cn_*：局域网与国内直连
 * - overseas_domain：geolocation-!cn（MetaCubeX 的“非中国域名”全集，约 2.7 万条，覆盖全部热门海外站点）
 * - ai_domain：category-ai-!cn（AI 服务，含 claude.ai / openai.com / copilot 等）
 * - telegram_ip：Telegram 的机房 IP 段（Telegram 客户端直接连 IP，不带域名）
 */
const RULE_SETS: Array<[string, 'domain' | 'ipcidr', string]> = [
  ['private_domain', 'domain', 'geo/geosite/private.mrs'],
  ['private_ip', 'ipcidr', 'geo/geoip/private.mrs'],
  ['overseas_domain', 'domain', 'geo/geosite/geolocation-!cn.mrs'],
  ['ai_domain', 'domain', 'geo/geosite/category-ai-!cn.mrs'],
  ['streaming_domain', 'domain', 'geo/geosite/category-entertainment.mrs'],
  ['telegram_domain', 'domain', 'geo/geosite/telegram.mrs'],
  ['telegram_ip', 'ipcidr', 'geo/geoip/telegram.mrs'],
  ['cn_domain', 'domain', 'geo/geosite/cn.mrs'],
  ['cn_ip', 'ipcidr', 'geo/geoip/cn.mrs'],
];

const ADS_RULE_SET: [string, 'domain', string] = [
  'ads_domain',
  'domain',
  'geo/geosite/category-ads-all.mrs',
];

/** 规则集里被当成“国内”的两个（供 DNS nameserver-policy 用）。 */
const DOMESTIC_RULE_SETS = ['cn_domain', 'private_domain'] as const;

/** 国内 DoH（直连解析）。 */
const DOMESTIC_DOH = ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'];

/**
 * DNS nameserver-policy：
 * - 国内域名（规则集）→ 国内 DoH 直连解析（就近 CDN，也不把国内查询暴露给境外）
 * - 规则集下载域名 → 国内 DoH 直连解析（节点不通时也要能下到规则，否则整个分流失效）
 *
 * 注意：Mihomo 的 nameserver-policy 键只认 `rule-set:<名字>` 与纯域名两种，
 * 写成 `domain:<域名>` 会被当成字面域名而永不匹配（已用 mihomo v1.19.34 实测）。
 */
function domesticDnsPolicy(rules: ClientRules): Record<string, string[]> {
  const policy: Record<string, string[]> = Object.fromEntries(
    DOMESTIC_RULE_SETS.map((name) => [`rule-set:${name}`, DOMESTIC_DOH]),
  );
  const host = ruleHost(rules);
  if (host) policy[host] = DOMESTIC_DOH;
  return policy;
}

/** 规则集 URL 模板里的主机名（如 testingcf.jsdelivr.net）；取不到时返回空。 */
function ruleHost(rules: ClientRules): string {
  try {
    return new URL(rules.urlTemplate.replaceAll(/\{[^}]+\}/g, 'x')).hostname;
  } catch {
    return '';
  }
}

export interface MihomoOptions {
  rules: ClientRules;
  /** 可选：启用广告拦截规则集（category-ads-all），默认关闭 */
  blockAds?: boolean;
  /** 追加到文件头的注释行 */
  notes?: string[];
}

/**
 * 完整的 Mihomo 配置（模板 v3）：
 * - 每个出口一个 select 组，PROXY 手动选出口（组内没有 DIRECT：节点全断时海外站点直接打不开，不会退回本地 IP）
 * - 分流：局域网与国内直连，其余全部走代理；海外域名规则集放在国内规则之前（热门海外站点一律走代理）
 * - DNS：fake-ip；国内域名用国内 DoH 解析；其余域名经所选节点用 Cloudflare / Google DoH 解析（不落国内 DNS）
 */
export function mihomoConfigV2(exits: ClientExit[], opts: MihomoOptions): string {
  const validExits = exits.filter((e) => e.entries.length > 0);
  if (validExits.length === 0) {
    throw new Error('没有可导出到 Mihomo 的入口');
  }
  const config = {
    'mixed-port': 7890,
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'info',
    'unified-delay': true,
    'tcp-concurrent': true,
    'keep-alive-interval': 30,
    ipv6: false,
    // 不写 external-controller：无密码的面板接口会被本机其他程序（甚至网页）调用；
    // 图形客户端（Verge / FlClash）会自己开带密钥的接口
    profile: {
      'store-selected': true,
      'store-fake-ip': true,
    },
    dns: {
      enable: true,
      ipv6: false,
      'enhanced-mode': 'fake-ip',
      'fake-ip-range': '198.18.0.1/16',
      'use-hosts': true,
      'use-system-hosts': true,
      // 本地网络 / 系统探测 / NTP 等不走 fake-ip，避免内网与连通性检测异常
      'fake-ip-filter': [
        // 局域网与国内域名直接拿真实 IP（国内 App、游戏、P2P 兼容性更好；仍由国内 DoH 解析）
        'rule-set:private_domain',
        'rule-set:cn_domain',
        '+.lan',
        '+.local',
        '+.localhost',
        '+.home.arpa',
        '+.msftconnecttest.com',
        '+.msftncsi.com',
        'time.*.com',
        'ntp.*.com',
        '+.pool.ntp.org',
        '+.stun.*.*',
        '+.stun.*.*.*',
        // QQ / TIM 快捷登录、Xbox 联机
        'localhost.ptlogin2.qq.com',
        'localhost.sec.qq.com',
        '+.xboxlive.com',
      ],
      // DNS 查询本身也遵守分流规则（节点域名 / 规则集下载等在国内解析，其余走代理），避免本地 DNS 抢答
      'respect-rules': true,
      // 只用来解析下面这些 DoH 服务器自身的域名
      'default-nameserver': ['223.5.5.5', '119.29.29.29'],
      // 解析代理节点自身的域名（CDN 备用入口用域名）
      'proxy-server-nameserver': ['https://dns.alidns.com/dns-query'],
      // 国内域名用国内 DoH 直连解析（就近 CDN，也避免把国内查询暴露给境外）
      'nameserver-policy': domesticDnsPolicy(opts.rules),
      // 其余域名经所选节点解析（#PROXY = 用 PROXY 组当前选中的出口发 DNS 请求，避免污染与泄露）
      nameserver: ['https://1.1.1.1/dns-query#PROXY', 'https://8.8.8.8/dns-query#PROXY'],
      // 直连出站自己解析域名时用国内 DoH：节点全断后切「直连」模式，海外域名也能解析
      // （直连流量本来就经过本地网络，不算新增泄漏；规则模式下走 DIRECT 的只有国内 / 局域网域名）
      'direct-nameserver': DOMESTIC_DOH,
    },
    // 嗅探：让域名规则对“直接连 IP”的流量也生效
    sniffer: {
      enable: true,
      'force-dns-mapping': true,
      'parse-pure-ip': true,
      'override-destination': true,
      // 苹果推送、米家等长连接不改写目标（改写后容易断线）
      'skip-domain': ['Mijia Cloud', '+.push.apple.com'],
      sniff: {
        HTTP: { ports: [80, '8080-8880'] },
        TLS: { ports: [443, 8443] },
        QUIC: { ports: [443, 8443] },
      },
    },
    proxies: validExits.flatMap((e) => e.entries.map((x) => x.mihomo)),
    'proxy-groups': [
      { name: 'PROXY', type: 'select', proxies: validExits.map((e) => e.name) },
      ...PURPOSE_GROUPS.map((name) => ({
        name,
        type: 'select',
        proxies: ['PROXY', ...validExits.map((e) => e.name)],
      })),
      ...validExits.map((e) => ({
        name: e.name,
        type: 'select',
        proxies: e.entries.map((x) => x.name),
      })),
    ],
    'rule-providers': Object.fromEntries(
      [...RULE_SETS, ...(opts.blockAds ? [ADS_RULE_SET] : [])].map(([name, behavior, path]) => [
        name,
        {
          type: 'http',
          format: 'mrs',
          behavior,
          url: ruleUrl(opts.rules, path),
          interval: 86400,
          path: `./rules/${name}.mrs`,
          // 规则集直连下载：节点不通时也要能拿到规则（国内可访问 jsDelivr 镜像）
          proxy: 'DIRECT',
        },
      ]),
    ),
    rules: [
      'RULE-SET,private_domain,DIRECT',
      'RULE-SET,private_ip,DIRECT,no-resolve',
      ...(opts.blockAds ? ['RULE-SET,ads_domain,REJECT'] : []),
      // WebRTC / STUN 端口固定走代理，避免把本地 IP 泄露给通话服务器
      'DST-PORT,3478,PROXY',
      'DST-PORT,5349,PROXY',
      'DST-PORT,19302,PROXY',
      // 按用途分流（默认跟随 PROXY，可单独指定出口；放在海外全集与国内规则之前）
      'RULE-SET,ai_domain,AI',
      'RULE-SET,streaming_domain,流媒体',
      'RULE-SET,telegram_domain,Telegram',
      'RULE-SET,telegram_ip,Telegram,no-resolve',
      // 热门海外站点固定走代理（放在国内规则之前）
      'RULE-SET,overseas_domain,PROXY',
      // 国内白名单直连
      'RULE-SET,cn_domain,DIRECT',
      'RULE-SET,cn_ip,DIRECT,no-resolve',
      'MATCH,PROXY',
    ],
  };
  const notes = [
    ...compatNotesFor(validExits, 'mihomo'),
    '分流：国内域名 / IP 直连，其余全部走代理；AI / 流媒体 / Telegram 可单独选出口（默认跟随 PROXY）',
    'DNS：fake-ip；国内域名用国内 DoH 解析，其余域名经所选节点用 Cloudflare / Google DoH 解析（查询不落国内 DNS）',
    'PROXY 组内没有 DIRECT：节点全断时海外站点直接打不开，不会退回本地 IP；需要临时全直连请在客户端切“直连”模式（此时 DNS 走国内 DoH）',
    '客户端设置（Clash Verge Rev）：「DNS 覆写」关、「IPv6」关、「局域网连接」关；要防 WebRTC / DNS 泄漏请开 TUN 模式（严格路由开）。详见 docs/guides/client-setup.md',
    ...(opts.notes ?? []),
  ]
    .map((l) => `# ${l}\n`)
    .join('');
  return `# 由 vps-pilot 生成。适用于 Mihomo 内核（Clash Verge Rev、FlClash、Clash Meta for Android 等）\n# 节点全部手动选择：PROXY → 出口组 → 入口（不做自动测速 / 切换）\n${notes}${stringify(config, { aliasDuplicateObjects: false })}`;
}

export interface SingBoxOptions {
  rules: ClientRules;
  /** 可选：启用广告拦截规则集（category-ads-all），默认关闭 */
  blockAds?: boolean;
  /** 追加到文件头的注释行 */
  notes?: string[];
}

/**
 * 完整的 sing-box 配置（要求 sing-box >= 1.12.0）：
 * - 类型化 DNS + fakeip，国内域名直连解析，其余经 PROXY 走远程 DoH（防泄漏）
 * - mixed + tun（strict_route）入站，兼容桌面端与移动端
 * - 每个可用出口一个 selector，PROXY 手动选出口（不含 direct）
 * - CDN（XHTTP）sing-box 不支持，自动忽略；若某个出口没有可用入口则跳过该出口
 */
export function singBoxConfigV2(exits: ClientExit[], opts: SingBoxOptions): string {
  const validExits = exits
    .map((e) => ({ ...e, entries: e.entries.filter((x) => x.singBox) }))
    .filter((e) => e.entries.length > 0);
  if (validExits.length === 0) {
    throw new Error('没有可导出到 sing-box 的入口');
  }
  const entryOutbounds = validExits.flatMap((e) =>
    e.entries.map((x) => x.singBox as Record<string, unknown>),
  );
  const exitSelectors = validExits.map((e) => ({
    type: 'selector',
    tag: e.name,
    outbounds: e.entries.map((x) => x.name),
    default: e.entries[0]?.name,
  }));
  const exitNames = validExits.map((e) => e.name);
  const host = ruleHost(opts.rules);

  const singRuleSets: Array<[string, string]> = [
    ...RULE_SETS,
    ...(opts.blockAds ? [ADS_RULE_SET] : []),
  ].map(([name, , path]) => [name, path.replace(/\.mrs$/, '.srs')]);

  const config = {
    log: {
      level: 'info',
      timestamp: true,
    },
    dns: {
      servers: [
        { tag: 'dns_bootstrap', type: 'udp', server: '223.5.5.5' },
        {
          tag: 'dns_direct',
          type: 'https',
          server: 'dns.alidns.com',
          path: '/dns-query',
          domain_resolver: 'dns_bootstrap',
        },
        {
          tag: 'dns_proxy',
          type: 'https',
          server: '1.1.1.1',
          path: '/dns-query',
          detour: 'PROXY',
        },
        {
          tag: 'dns_fakeip',
          type: 'fakeip',
          inet4_range: '198.18.0.0/15',
        },
      ],
      rules: [
        ...(host ? [{ domain: [host], server: 'dns_direct' }] : []),
        {
          domain_suffix: [
            'lan',
            'local',
            'localhost',
            'home.arpa',
            'msftconnecttest.com',
            'msftncsi.com',
            'pool.ntp.org',
            'xboxlive.com',
          ],
          domain_regex: ['^time\\.[^.]+\\.com$', '^ntp\\.[^.]+\\.com$'],
          server: 'dns_direct',
        },
        { rule_set: [...DOMESTIC_RULE_SETS], server: 'dns_direct' },
        { query_type: ['A', 'AAAA'], server: 'dns_fakeip' },
      ],
      final: 'dns_proxy',
      strategy: 'ipv4_only',
    },
    inbounds: [
      {
        type: 'mixed',
        tag: 'mixed-in',
        listen: '127.0.0.1',
        listen_port: 7890,
      },
      {
        type: 'tun',
        tag: 'tun-in',
        address: ['172.19.0.1/30', 'fdfe:dcba:9876::1/126'],
        auto_route: true,
        strict_route: true,
        stack: 'mixed',
      },
    ],
    outbounds: [
      ...entryOutbounds,
      ...exitSelectors,
      {
        type: 'selector',
        tag: 'PROXY',
        outbounds: exitNames,
        default: exitNames[0],
      },
      ...PURPOSE_GROUPS.map((tag) => ({
        type: 'selector',
        tag,
        outbounds: ['PROXY', ...exitNames],
        default: 'PROXY',
      })),
      { type: 'direct', tag: 'direct' },
    ],
    route: {
      rules: [
        { action: 'sniff' },
        { protocol: 'dns', action: 'hijack-dns' },
        { ip_is_private: true, outbound: 'direct' },
        { ip_version: 6, action: 'reject' },
        { rule_set: ['private_domain', 'private_ip'], outbound: 'direct' },
        ...(opts.blockAds ? [{ rule_set: ['ads_domain'], action: 'reject' }] : []),
        { port: [3478, 5349, 19302], outbound: 'PROXY' },
        { rule_set: ['ai_domain'], outbound: 'AI' },
        { rule_set: ['streaming_domain'], outbound: '流媒体' },
        { rule_set: ['telegram_domain', 'telegram_ip'], outbound: 'Telegram' },
        { rule_set: ['overseas_domain'], outbound: 'PROXY' },
        { rule_set: ['cn_domain', 'cn_ip'], outbound: 'direct' },
      ],
      rule_set: singRuleSets.map(([tag, path]) => ({
        tag,
        type: 'remote',
        format: 'binary',
        url: singRuleUrl(opts.rules, path),
        download_detour: 'direct',
        update_interval: '24h',
      })),
      final: 'PROXY',
      auto_detect_interface: true,
      default_domain_resolver: 'dns_direct',
    },
    experimental: {
      cache_file: {
        enabled: true,
        store_fakeip: true,
      },
    },
  };

  const notes = [
    `要求 sing-box ${SING_BOX_MIN_VERSION} 或更新版本（支持类型化 DNS 与 route action）`,
    ...compatNotesFor(exits, 'sing-box'),
    '节点全部手动选择：PROXY → 出口组 → 入口（不做自动测速 / 切换）',
    '分流：国内域名 / IP 直连，其余全部走代理；AI / 流媒体 / Telegram 可单独选出口（默认跟随 PROXY）；WebRTC / STUN 端口固定走代理防泄漏',
    ...(opts.notes ?? []),
  ]
    .map((l) => `// ${l}\n`)
    .join('');

  return `// 由 vps-pilot 生成，适用于 sing-box ${SING_BOX_MIN_VERSION}+\n${notes}${JSON.stringify(config, null, 2)}\n`;
}

/**
 * sing-box 出站片段数组：所有入口的出站 + 每个有效出口一个 selector + 一个 proxy selector。
 * CDN（XHTTP）sing-box 不支持，不在其中；没有 sing-box 入口的出口自动跳过（不生成空 selector）。
 */
export function singBoxOutboundsV2(exits: ClientExit[]): Record<string, unknown>[] {
  const validExits = exits
    .map((e) => ({ name: e.name, members: e.entries.filter((x) => x.singBox) }))
    .filter((e) => e.members.length > 0);
  if (validExits.length === 0) return [];
  const out: Record<string, unknown>[] = [];
  const selectors: Record<string, unknown>[] = [];
  for (const e of validExits) {
    for (const x of e.members) out.push(x.singBox as Record<string, unknown>);
    selectors.push({
      type: 'selector',
      tag: e.name,
      outbounds: e.members.map((x) => x.name),
      default: e.members[0]?.name,
    });
  }
  return [
    ...out,
    ...selectors,
    { type: 'selector', tag: 'proxy', outbounds: validExits.map((e) => e.name) },
  ];
}

/**
 * 输出目录 README：说明每个文件给哪个客户端用、推荐哪个、包含哪些出口和入口。
 */
export function renderOutputsReadme(exits: ClientExit[], files: string[]): string {
  const fileSet = new Set(files);
  const lines: string[] = [
    '# 客户端配置说明',
    '',
    '本目录由 `vps-pilot` 自动生成，所有文件均可直接用于对应客户端。',
    '',
    '## 文件清单',
    '',
  ];
  if (fileSet.has('mihomo.yaml')) {
    lines.push(
      '- `mihomo.yaml`：**Clash Verge Rev / FlClash / Mihomo Party（推荐桌面端）** 完整配置，直接导入即可使用（含分流与 DNS 防泄漏）。',
    );
  }
  if (fileSet.has('sing-box.json')) {
    lines.push(
      `- \`sing-box.json\`：**sing-box（${SING_BOX_MIN_VERSION}+，SFI / SFA / SFM 等官方客户端）** 完整配置，直接导入即可（不含 CDN XHTTP 入口）。`,
    );
  }
  if (fileSet.has('shadowrocket.conf')) {
    lines.push(
      '- `shadowrocket.conf`：**Shadowrocket（小火箭）** 分流与 DNS 配置；先导入 `share-links.txt` 中的节点，再在「配置」页导入本文件。',
    );
  }
  if (fileSet.has('share-links.txt')) {
    lines.push(
      '- `share-links.txt`：**v2rayN / v2rayNG / Shadowrocket / NekoBox** 分享链接列表（每行一条），复制整行或扫码导入。',
    );
  }
  if (fileSet.has(ENTRIES_FILE)) {
    lines.push('- `entries.json`：工具内部结构化入口清单（供 `vps-pilot show` 与本地界面使用）。');
  }
  lines.push('- `README.md`：本说明文档。', '', '## 出口与入口', '');
  for (const e of exits) {
    if (e.entries.length === 0) continue;
    lines.push(`### ${e.name}`);
    for (const x of e.entries) {
      const tag = x.backup
        ? x.kind === 'cdn'
          ? '（备用 / 慢速，sing-box 不支持）'
          : '（IPv6 备用入口）'
        : '';
      lines.push(`- ${x.name}${tag}`);
    }
    lines.push('');
  }
  const compat = compatNotesFor(exits, 'readme');
  if (compat.length > 0) {
    lines.push('## 客户端最低版本要求', '');
    for (const c of compat) lines.push(`- ${c}`);
    lines.push('');
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

export const ENTRIES_FILE = 'entries.json';

export interface EntriesFile {
  exits: Array<{
    id: string;
    name: string;
    entries: Array<Pick<ClientEntry, 'kind' | 'name' | 'backup' | 'shareLink'>>;
  }>;
}

/** entries.json 的内容（不含 mihomo / sing-box 字段）。 */
export function entriesFileOf(exits: ClientExit[]): EntriesFile {
  return {
    exits: exits.map((e) => ({
      id: e.id,
      name: e.name,
      entries: e.entries.map(({ kind, name, backup, shareLink }) => ({
        kind,
        name,
        backup,
        shareLink,
      })),
    })),
  };
}

/** 读取输出目录里的 entries.json；不存在或格式不对返回 undefined（旧版输出目录）。 */
export function readEntriesFile(outputsDir: string): EntriesFile | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(outputsDir, ENTRIES_FILE), 'utf8'));
  } catch {
    return undefined;
  }
  const exits = (raw as EntriesFile | undefined)?.exits;
  if (!Array.isArray(exits)) return undefined;
  const ok = exits.every(
    (e) =>
      typeof e?.id === 'string' &&
      typeof e.name === 'string' &&
      Array.isArray(e.entries) &&
      e.entries.every(
        (x) =>
          typeof x?.name === 'string' &&
          typeof x.shareLink === 'string' &&
          typeof x.kind === 'string',
      ),
  );
  return ok ? (raw as EntriesFile) : undefined;
}
