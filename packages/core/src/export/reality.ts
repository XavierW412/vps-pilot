import { isIP } from 'node:net';
import { stringify } from 'yaml';

/** 一个 VLESS + Reality + Vision 节点的客户端参数。 */
export interface RealityNode {
  name: string;
  server: string;
  port: number;
  uuid: string;
  sni: string;
  publicKey: string;
  shortId: string;
  fingerprint: string;
  spiderX?: string;
}

/** 3x-ui 入站 JSON（POST /panel/api/inbounds/add 的请求体）。 */
export function buildXuiRealityInbound(p: {
  port: number;
  remark: string;
  uuid: string;
  email: string;
  target: string;
  privateKey: string;
  publicKey: string;
  shortId: string;
  fingerprint: string;
}): Record<string, unknown> {
  return {
    up: 0,
    down: 0,
    total: 0,
    remark: p.remark,
    enable: true,
    expiryTime: 0,
    listen: '',
    port: p.port,
    protocol: 'vless',
    tag: `vps-pilot-${p.port}`,
    settings: JSON.stringify({
      clients: [
        {
          id: p.uuid,
          flow: 'xtls-rprx-vision',
          email: p.email,
          limitIp: 0,
          totalGB: 0,
          expiryTime: 0,
          enable: true,
          tgId: '',
          subId: p.shortId,
          reset: 0,
        },
      ],
      decryption: 'none',
      fallbacks: [],
    }),
    streamSettings: JSON.stringify({
      network: 'tcp',
      security: 'reality',
      externalProxy: [],
      realitySettings: {
        show: false,
        xver: 0,
        target: `${p.target}:443`,
        serverNames: [p.target],
        privateKey: p.privateKey,
        minClientVer: '',
        maxClientVer: '',
        maxTimediff: 0,
        shortIds: [p.shortId],
        mldsa65Seed: '',
        settings: {
          publicKey: p.publicKey,
          fingerprint: p.fingerprint,
          serverName: '',
          spiderX: '/',
          mldsa65Verify: '',
        },
      },
      tcpSettings: { acceptProxyProtocol: false, header: { type: 'none' } },
    }),
    sniffing: JSON.stringify({
      enabled: true,
      destOverride: ['http', 'tls', 'quic', 'fakedns'],
      metadataOnly: false,
      routeOnly: false,
    }),
  };
}

function hostForUrl(server: string): string {
  return isIP(server) === 6 ? `[${server}]` : server;
}

/** 通用分享链接（v2rayN / v2rayNG / Shadowrocket / NekoBox 等都能导入）。 */
export function vlessShareLink(n: RealityNode): string {
  const q = new URLSearchParams({
    encryption: 'none',
    flow: 'xtls-rprx-vision',
    security: 'reality',
    sni: n.sni,
    fp: n.fingerprint,
    pbk: n.publicKey,
    sid: n.shortId,
    spx: n.spiderX ?? '/',
    type: 'tcp',
    headerType: 'none',
  });
  return `vless://${n.uuid}@${hostForUrl(n.server)}:${n.port}?${q.toString()}#${encodeURIComponent(n.name)}`;
}

/** Mihomo（Clash Meta）的 proxies 条目。原版 Clash 不支持 Reality。 */
export function mihomoProxy(n: RealityNode): Record<string, unknown> {
  return {
    name: n.name,
    type: 'vless',
    server: n.server,
    port: n.port,
    uuid: n.uuid,
    network: 'tcp',
    tls: true,
    udp: true,
    flow: 'xtls-rprx-vision',
    servername: n.sni,
    'reality-opts': { 'public-key': n.publicKey, 'short-id': n.shortId },
    'client-fingerprint': n.fingerprint,
  };
}

/** 完整的 Mihomo 配置：一个节点 + 基础分流规则（国内直连，其余走代理）。 */
export function mihomoConfig(
  nodes: RealityNode[],
  /** 其他协议的 proxies 条目（例如 Hysteria2），排在 Reality 节点之后 */
  extraProxies: Array<Record<string, unknown> & { name: string }> = [],
  opts: {
    /** 备用 / 慢速节点（例如 CDN）：放进手动选择组，但不参与自动测速组 AUTO */
    backupProxies?: Array<Record<string, unknown> & { name: string }>;
    /** 写在文件开头的注释行（例如版本要求） */
    notes?: string[];
  } = {},
): string {
  const backup = opts.backupProxies ?? [];
  const autoNames = [...nodes.map((n) => n.name), ...extraProxies.map((x) => x.name)];
  const names = [...autoNames, ...backup.map((x) => x.name)];
  const config = {
    'mixed-port': 7890,
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'info',
    'unified-delay': true,
    'tcp-concurrent': true,
    'geodata-mode': true,
    dns: {
      enable: true,
      ipv6: false,
      'enhanced-mode': 'fake-ip',
      'fake-ip-range': '198.18.0.1/16',
      'default-nameserver': ['223.5.5.5', '119.29.29.29'],
      nameserver: ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
      'proxy-server-nameserver': ['https://dns.alidns.com/dns-query'],
    },
    proxies: [...nodes.map(mihomoProxy), ...extraProxies, ...backup],
    'proxy-groups': [
      { name: 'PROXY', type: 'select', proxies: [...names, 'DIRECT'] },
      {
        name: 'AUTO',
        type: 'url-test',
        proxies: autoNames,
        url: 'https://www.gstatic.com/generate_204',
        interval: 300,
      },
    ],
    rules: [
      'GEOSITE,private,DIRECT',
      'GEOIP,private,DIRECT,no-resolve',
      'GEOSITE,cn,DIRECT',
      'GEOIP,CN,DIRECT',
      'MATCH,PROXY',
    ],
  };
  const notes = (opts.notes ?? []).map((l) => `# ${l}\n`).join('');
  return `# 由 vps-pilot 生成。适用于 Mihomo 内核（Clash Verge Rev、FlClash、Clash Meta for Android 等）\n${notes}${stringify(config)}`;
}

/** sing-box 出站片段（只给 outbound，完整配置格式随 sing-box 版本变化较大）。 */
export function singBoxOutbound(n: RealityNode): Record<string, unknown> {
  return {
    type: 'vless',
    tag: n.name,
    server: n.server,
    server_port: n.port,
    uuid: n.uuid,
    flow: 'xtls-rprx-vision',
    tls: {
      enabled: true,
      server_name: n.sni,
      utls: { enabled: true, fingerprint: n.fingerprint },
      reality: { enabled: true, public_key: n.publicKey, short_id: n.shortId },
    },
  };
}
