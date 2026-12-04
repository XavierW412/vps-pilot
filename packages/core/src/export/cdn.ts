/** CDN 备用入口（VLESS + XHTTP + TLS，经 Cloudflare）的服务端入站与客户端导出。 */

/** Origin CA 证书在出口机上的位置（add-cdn-inbound 步骤使用同样的路径）。 */
export const CDN_CERT_DIR = '/etc/x-ui/cf-origin';
export const cdnCertFile = (hostname: string) => `${CDN_CERT_DIR}/${hostname}.crt`;
export const cdnKeyFile = (hostname: string) => `${CDN_CERT_DIR}/${hostname}.key`;

/** 备用入口的节点名后缀与备注。 */
export const CDN_NODE_SUFFIX = '-cdn';
export const CDN_NODE_NOTE = '备用 / 慢速（经 Cloudflare，只在直连入口被封时使用）';

export interface CdnNode {
  /** 基础节点名（导出时加 -cdn 后缀） */
  name: string;
  /** Cloudflare 上的域名 */
  hostname: string;
  /** 客户端连接的 Cloudflare 边缘端口（与回源端口相同） */
  port: number;
  uuid: string;
  /** XHTTP 路径（带前导 /） */
  path: string;
  /** TLS 客户端指纹（默认 chrome） */
  fingerprint?: string;
}

export const cdnNodeName = (n: Pick<CdnNode, 'name'>) => `${n.name}${CDN_NODE_SUFFIX}`;

/** 3x-ui 的 VLESS + XHTTP + TLS 入站 JSON（POST /panel/api/inbounds/add 的请求体）。 */
export function buildXuiCdnInbound(p: {
  port: number;
  remark: string;
  uuid: string;
  email: string;
  hostname: string;
  path: string;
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
    tag: `vps-pilot-cdn-${p.port}`,
    settings: JSON.stringify({
      clients: [
        {
          id: p.uuid,
          // XHTTP + TLS 不用 Vision
          flow: '',
          email: p.email,
          limitIp: 0,
          totalGB: 0,
          expiryTime: 0,
          enable: true,
          tgId: '',
          subId: p.email,
          reset: 0,
        },
      ],
      decryption: 'none',
      fallbacks: [],
    }),
    streamSettings: JSON.stringify({
      network: 'xhttp',
      security: 'tls',
      externalProxy: [],
      tlsSettings: {
        serverName: p.hostname,
        alpn: ['h2', 'http/1.1'],
        certificates: [
          {
            certificateFile: cdnCertFile(p.hostname),
            keyFile: cdnKeyFile(p.hostname),
            useFile: true,
          },
        ],
      },
      // packet-up：stream-up 需要 Cloudflare 开启 gRPC 且只能用 443；保留 scStreamUpServerSecs 的默认保活（Cloudflare 100 秒断空闲）
      xhttpSettings: { path: p.path, host: p.hostname, mode: 'packet-up' },
    }),
    sniffing: JSON.stringify({
      enabled: true,
      destOverride: ['http', 'tls', 'quic', 'fakedns'],
      metadataOnly: false,
      // routeOnly：嗅探出的域名只用于路由，不用它改写目标地址
      routeOnly: true,
    }),
  };
}

/** vless:// 分享链接（v2rayN / v2rayNG / Clash Verge Rev 等支持 xhttp 的客户端）。 */
export function vlessXhttpShareLink(n: CdnNode): string {
  const q = [
    'encryption=none',
    'security=tls',
    `sni=${encodeURIComponent(n.hostname)}`,
    'type=xhttp',
    `host=${encodeURIComponent(n.hostname)}`,
    `path=${encodeURIComponent(n.path)}`,
    'mode=packet-up',
    `alpn=${encodeURIComponent('h2,http/1.1')}`,
    `fp=${encodeURIComponent(n.fingerprint || 'chrome')}`,
  ].join('&');
  return `vless://${n.uuid}@${n.hostname}:${n.port}?${q}#${encodeURIComponent(cdnNodeName(n))}`;
}

/** Mihomo 支持 XHTTP 的最低版本（出处：mihomo adapter/outbound/vless.go、transport/xhttp/config.go）。 */
export const MIHOMO_XHTTP_MIN_VERSION = 'v1.19.22';

/**
 * Mihomo 的 CDN 节点（VLESS + XHTTP + TLS）。需要 Mihomo ≥ v1.19.22，旧版本会不认识 network: xhttp。
 * tls / servername / alpn 在节点顶层；xhttp-opts 里是 path / host / mode。
 */
export function mihomoCdnProxy(n: CdnNode): Record<string, unknown> & { name: string } {
  return {
    name: cdnNodeName(n),
    type: 'vless',
    server: n.hostname,
    port: n.port,
    uuid: n.uuid,
    network: 'xhttp',
    tls: true,
    servername: n.hostname,
    alpn: ['h2', 'http/1.1'],
    'client-fingerprint': n.fingerprint || 'chrome',
    'xhttp-opts': { path: n.path, host: n.hostname, mode: 'packet-up' },
  };
}

/**
 * 导出范围（查证：2026-12-01，见 docs 与 README）：
 * - 分享链接：v2rayN / v2rayNG / Clash Verge Rev 支持 type=xhttp 的 vless 链接。
 * - Mihomo：>= v1.19.22 支持，写进 mihomo.yaml（并注明版本要求）；
 * - sing-box（v1.14.7 / v1.15 alpha）不支持 XHTTP，不导出（NekoBox 基于 sing-box，同样不支持）。
 */
export const CDN_EXPORT_NOTE = `CDN 入口（VLESS + XHTTP）：分享链接和 Mihomo（需要 ${MIHOMO_XHTTP_MIN_VERSION} 或更新）已导出；sing-box 不支持 XHTTP，不导出。`;
