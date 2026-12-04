import { isIP } from 'node:net';

/** 服务端证书与密钥在 VPS 上的位置（add-hysteria2 步骤使用同样的路径）。 */
export const HY2_CERT_DIR = '/etc/x-ui/vps-pilot-hy2';
export const HY2_CERT_FILE = `${HY2_CERT_DIR}/server.crt`;
export const HY2_KEY_FILE = `${HY2_CERT_DIR}/server.key`;

/** 一个 Hysteria2 节点的客户端参数。证书是自签的，客户端用指纹钉扎（不用 insecure）。 */
export interface Hysteria2Node {
  name: string;
  server: string;
  port: number;
  password: string;
  /** 证书 CN / SAN，也是客户端的 SNI（Reality 的伪装目标域名） */
  sni: string;
  /** 证书 SHA-256 指纹：十六进制，可带冒号，大小写均可 */
  pinSHA256: string;
  /** 服务端证书 PEM（公开内容；sing-box 内嵌用） */
  certPem: string;
  /** 可选：Hysteria2 UDP 端口跳跃区间（例如 "30000-30999"） */
  hopPorts?: string;
  /** 可选：端口跳跃间隔（秒，默认 30） */
  hopInterval?: number;
}

/** 指纹规范化：去冒号、小写、校验 64 位十六进制。 */
function pinHex(pin: string): string {
  const hex = pin.replaceAll(':', '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`证书指纹格式不对（需要 SHA-256）：${pin}`);
  return hex;
}

/** 冒号分隔的大写十六进制，例如 AB:CD:…（Hysteria2 URI 的 pinSHA256 写法）。 */
export function pinColonUpper(pin: string): string {
  return (pinHex(pin).toUpperCase().match(/../g) as string[]).join(':');
}

/** 3x-ui hysteria 入站 JSON（POST /panel/api/inbounds/add 的请求体）。 */
export function buildXuiHysteria2Inbound(p: {
  port: number;
  remark: string;
  password: string;
  email: string;
  /** masquerade 反代的目标域名（Reality 伪装目标） */
  target: string;
  certFile?: string;
  keyFile?: string;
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
    protocol: 'hysteria',
    tag: `vps-pilot-hy2-${p.port}`,
    settings: JSON.stringify({
      version: 2,
      clients: [
        {
          auth: p.password,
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
    }),
    streamSettings: JSON.stringify({
      network: 'hysteria',
      security: 'tls',
      externalProxy: [],
      tlsSettings: {
        serverName: '',
        alpn: ['h3'],
        certificates: [
          {
            certificateFile: p.certFile ?? HY2_CERT_FILE,
            keyFile: p.keyFile ?? HY2_KEY_FILE,
            useFile: true,
          },
        ],
      },
      hysteriaSettings: {
        version: 2,
        udpIdleTimeout: 60,
        masquerade: { type: 'proxy', url: `https://${p.target}` },
      },
    }),
    // 开启嗅探，让 xray 的 BT 屏蔽规则对本入站也生效
    sniffing: JSON.stringify({
      enabled: true,
      destOverride: ['http', 'tls', 'quic'],
      metadataOnly: false,
      // routeOnly：嗅探出的域名只用于路由，不用它改写目标地址
      routeOnly: true,
    }),
  };
}

function hostForUrl(server: string): string {
  return isIP(server) === 6 ? `[${server}]` : server;
}

/** hysteria2:// 分享链接。指纹保留冒号（官方文档写法）；insecure=0，靠 pinSHA256 校验自签证书。 */
export function hysteria2ShareLink(n: Hysteria2Node): string {
  const mport = n.hopPorts ? `&mport=${encodeURIComponent(n.hopPorts)}` : '';
  const q = `sni=${encodeURIComponent(n.sni)}&insecure=0&pinSHA256=${pinColonUpper(n.pinSHA256)}${mport}`;
  return `hysteria2://${encodeURIComponent(n.password)}@${hostForUrl(n.server)}:${n.port}/?${q}#${encodeURIComponent(n.name)}`;
}

/**
 * Mihomo 的 hysteria2 节点。
 * fingerprint：证书 SHA-256 指纹。mihomo 校验时会去掉冒号再按十六进制解码
 * （mihomo 源码 component/ca/fingerprint.go），所以这里给无冒号小写十六进制，两种写法都能用。
 */
export function mihomoHysteria2Proxy(n: Hysteria2Node): Record<string, unknown> & { name: string } {
  return {
    name: n.name,
    type: 'hysteria2',
    server: n.server,
    port: n.port,
    ...(n.hopPorts ? { ports: n.hopPorts, 'hop-interval': n.hopInterval ?? 30 } : {}),
    password: n.password,
    sni: n.sni,
    'skip-cert-verify': false,
    fingerprint: pinHex(n.pinSHA256),
    alpn: ['h3'],
  };
}

/** sing-box hysteria2 出站：内嵌服务端自签证书（只信任这一张），不关闭校验。 */
export function singBoxHysteria2Outbound(n: Hysteria2Node): Record<string, unknown> {
  return {
    type: 'hysteria2',
    tag: n.name,
    server: n.server,
    server_port: n.port,
    ...(n.hopPorts
      ? {
          server_ports: [n.hopPorts.replace('-', ':')],
          hop_interval: `${n.hopInterval ?? 30}s`,
        }
      : {}),
    password: n.password,
    tls: {
      enabled: true,
      server_name: n.sni,
      alpn: ['h3'],
      certificate: n.certPem,
    },
  };
}
