import type { ClientExit } from './client.js';

export const SHADOWROCKET_FILE = 'shadowrocket.conf';

export interface ShadowrocketOptions {
  /** 追加到文件头的注释行 */
  notes?: string[];
}

/**
 * 生成 Shadowrocket（小火箭）分流与 DNS 配置文件（`.conf`）。
 * 小火箭的 VLESS+Reality / Hysteria2 节点通过分享链接或二维码导入，
 * 本文件负责全局防泄漏设置、局域网/国内白名单与常见海外分流规则。
 */
export function shadowrocketConfig(exits: ClientExit[], opts: ShadowrocketOptions = {}): string {
  const validExits = exits.filter((e) => e.entries.length > 0);
  if (validExits.length === 0) {
    throw new Error('没有可导出到 Shadowrocket 的入口');
  }
  const hasCdn = validExits.some((e) => e.entries.some((x) => x.kind === 'cdn'));

  const headerLines = [
    '# 由 vps-pilot 生成，适用于 Shadowrocket（小火箭）',
    '# 用法：',
    '#   1. 先通过扫码或复制 share-links.txt 在小火箭里导入节点',
    '#   2. 再在「配置」页导入本文件（shadowrocket.conf）并设为当前配置',
    '#   3. 建议在「全局路由」选择「配置」，并在小火箭节点列表手动选择要用的节点（不做自动测速）',
    ...(hasCdn ? ['# CDN 备用入口使用 XHTTP，请确保小火箭已更新到支持 XHTTP 的最新版'] : []),
    ...(opts.notes ?? []).map((l) => `# ${l}`),
    '#',
    '# 对应节点分享链接清单（便于核对）：',
    ...validExits.flatMap((e) => e.entries.map((x) => `#   [${e.name}] ${x.name}: ${x.shareLink}`)),
  ];

  const body = [
    '[General]',
    'bypass-system = true',
    'skip-proxy = 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 127.0.0.1, localhost, *.local',
    'tun-excluded-routes = 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 255.255.255.255/32',
    'dns-server = https://dns.alidns.com/dns-query, https://doh.pub/dns-query',
    'fallback-dns-server = system',
    'ipv6 = false',
    'prefer-ipv6 = false',
    'private-ip-answer = true',
    '',
    '[Rule]',
    '# 局域网与私有地址直连',
    'DOMAIN-SUFFIX,local,DIRECT',
    'DOMAIN-SUFFIX,lan,DIRECT',
    'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
    '',
    '# WebRTC / STUN 端口固定走代理，防止本地 IP 泄漏',
    'DEST-PORT,3478,PROXY',
    'DEST-PORT,5349,PROXY',
    'DEST-PORT,19302,PROXY',
    '',
    '# 常见 AI / Telegram / 海外服务固定走代理（放在国内规则之前）',
    'DOMAIN-SUFFIX,openai.com,PROXY',
    'DOMAIN-SUFFIX,chatgpt.com,PROXY',
    'DOMAIN-SUFFIX,anthropic.com,PROXY',
    'DOMAIN-SUFFIX,claude.ai,PROXY',
    'DOMAIN-SUFFIX,github.com,PROXY',
    'DOMAIN-SUFFIX,google.com,PROXY',
    'DOMAIN-SUFFIX,youtube.com,PROXY',
    'DOMAIN-SUFFIX,netflix.com,PROXY',
    'DOMAIN-SUFFIX,t.me,PROXY',
    'DOMAIN-SUFFIX,telegram.org,PROXY',
    'IP-CIDR,91.108.4.0/22,PROXY,no-resolve',
    'IP-CIDR,91.108.8.0/22,PROXY,no-resolve',
    'IP-CIDR,91.108.12.0/22,PROXY,no-resolve',
    'IP-CIDR,91.108.16.0/22,PROXY,no-resolve',
    'IP-CIDR,91.108.56.0/22,PROXY,no-resolve',
    'IP-CIDR,149.154.160.0/20,PROXY,no-resolve',
    '',
    '# 国内白名单直连，其余全部走代理',
    'DOMAIN-SUFFIX,cn,DIRECT',
    'GEOIP,CN,DIRECT',
    'FINAL,PROXY',
    '',
    '[Host]',
    'localhost = 127.0.0.1',
  ];

  return `${headerLines.join('\n')}\n\n${body.join('\n')}\n`;
}
