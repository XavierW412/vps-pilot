import { isIP } from 'node:net';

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
        // 留空时新版 Xray 默认要求客户端 >= 26.3.27，Mihomo / sing-box / 旧小火箭会握手失败
        minClientVer: '1.0.0',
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
      // routeOnly：嗅探出的域名只用于路由，不用它改写目标地址（避免影响 fallback / 出站）
      routeOnly: true,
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

/**
 * Mihomo 里 Reality 的 X25519MLKEM768 开关从 v1.19.9 开始有（更早的版本会静默忽略这个键）。
 * 服务端是新的 xray（26.x）时，客户端必须支持这个混合握手，否则连不上。
 */
export const MIHOMO_MLKEM_MIN_VERSION = 'v1.19.9';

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
    // support-x25519mlkem768：新的服务端（3x-ui 3.12.0 自带 xray 26.x）要求客户端用 X25519MLKEM768
    // 混合密钥交换，不开这个选项的客户端会报 “REALITY authentication failed”（sing-box 1.12+ 默认就是开的）。
    // 副作用：开了这个选项就只支持新的服务端，老版本 xray 的 Reality 会连不上（我们自建的都是新的）。
    'reality-opts': {
      'public-key': n.publicKey,
      'short-id': n.shortId,
      'support-x25519mlkem768': true,
    },
    'client-fingerprint': n.fingerprint,
  };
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
