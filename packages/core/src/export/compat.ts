import { isIP } from 'node:net';
import { MIHOMO_XHTTP_MIN_VERSION } from './cdn.js';
import type { ClientExit } from './client.js';
import { MIHOMO_MLKEM_MIN_VERSION } from './reality.js';

export interface CompatRow {
  feature: string;
  mihomo: string;
  singBox: string;
  shadowrocket: string;
  v2ray: string;
}

/** 各协议特性的客户端最低版本兼容矩阵（界面与文档共用）。 */
export const CLIENT_COMPAT_MATRIX: readonly CompatRow[] = [
  {
    feature: 'Reality (X25519MLKEM768)',
    mihomo: `${MIHOMO_MLKEM_MIN_VERSION}+（Clash Verge Rev / FlClash 需更新内核）`,
    singBox: '1.12.0+（默认已开启）',
    shadowrocket: '2.2.58+（支持 ML-KEM768）',
    v2ray: 'v2rayN 7.x+ / v2rayNG 1.9.x+（Xray 25.x+）',
  },
  {
    feature: 'Hysteria2（自签证书 pinSHA256）',
    mihomo: 'v1.18.0+（fingerprint 钉扎）',
    singBox: '1.8.0+（内嵌自签证书 PEM）',
    shadowrocket: '2.2.35+（支持 pinSHA256）',
    v2ray: 'v2rayN 6.30+ / v2rayNG 1.8.10+',
  },
  {
    feature: 'CDN 备用（VLESS + XHTTP）',
    mihomo: `${MIHOMO_XHTTP_MIN_VERSION}+`,
    singBox: '不支持（导出时自动忽略）',
    shadowrocket: '2.2.58+（新版支持 XHTTP）',
    v2ray: 'v2rayN 7.x+ / v2rayNG 1.9.x+（Xray 24.11+）',
  },
];

export interface EntryFeatureFlags {
  hasReality: boolean;
  hasHysteria2: boolean;
  hasCdn: boolean;
  hasIpv6: boolean;
}

export function entryFeatureFlags(exits: ClientExit[]): EntryFeatureFlags {
  const entries = exits.flatMap((e) => e.entries);
  return {
    hasReality: entries.some((x) => x.kind === 'reality'),
    hasHysteria2: entries.some((x) => x.kind === 'hysteria2'),
    hasCdn: entries.some((x) => x.kind === 'cdn'),
    hasIpv6: entries.some((x) => isIP(String(x.mihomo?.server ?? '')) === 6),
  };
}

export type CompatTarget = 'mihomo' | 'sing-box' | 'shadowrocket' | 'readme';

/** 按实际包含的协议特性生成对应客户端的版本兼容提示行。 */
export function compatNotesFor(exits: ClientExit[], target: CompatTarget): string[] {
  const { hasReality, hasHysteria2, hasCdn, hasIpv6 } = entryFeatureFlags(exits);
  const notes: string[] = [];
  const ipv6Note = '含 IPv6 备用入口：需要客户端本地网络具备 IPv6 访问能力（出口仍固定仅 IPv4）';

  if (target === 'mihomo') {
    if (hasCdn) {
      notes.push(
        `CDN 备用入口使用 XHTTP，需要 Mihomo ${MIHOMO_XHTTP_MIN_VERSION} 或更新；不影响其他入口`,
      );
    }
    if (hasReality) {
      notes.push(
        `Reality 入口需要客户端支持 X25519MLKEM768 混合密钥交换，否则报“REALITY authentication failed”：Mihomo 需 ${MIHOMO_MLKEM_MIN_VERSION} 或更新（本文件已开启 support-x25519mlkem768；更早的 Mihomo 会忽略这个键）；sing-box 需 1.12 或更新（默认已开启）`,
      );
    }
    if (hasHysteria2) {
      notes.push('Hysteria2 入口使用自签证书 SHA-256 指纹钉扎，需 Mihomo v1.18.0 或更新');
    }
    if (hasIpv6) notes.push(ipv6Note);
    return notes;
  }

  if (target === 'sing-box') {
    if (hasReality) {
      notes.push('Reality 入口使用 X25519MLKEM768 混合密钥交换，需 sing-box 1.12.0 或更新版本');
    }
    if (hasHysteria2) {
      notes.push('Hysteria2 入口已内嵌服务端自签证书，无需关闭证书校验（需 sing-box 1.8.0+）');
    }
    if (hasCdn) {
      notes.push('CDN 备用入口使用 XHTTP，sing-box 暂不支持，本配置已自动忽略');
    }
    if (hasIpv6) notes.push(ipv6Note);
    return notes;
  }

  if (target === 'shadowrocket') {
    if (hasReality) {
      notes.push('Reality（X25519MLKEM768）建议 Shadowrocket 2.2.58 或更新版本');
    }
    if (hasHysteria2) {
      notes.push('Hysteria2（pinSHA256 自签证书钉扎）需 Shadowrocket 2.2.35 或更新版本');
    }
    if (hasCdn) {
      notes.push('CDN 备用入口使用 XHTTP，需 Shadowrocket 2.2.58 或更新版本');
    }
    if (hasIpv6) notes.push(ipv6Note);
    return notes;
  }

  // readme
  if (hasReality) {
    notes.push(
      `Reality (X25519MLKEM768)：Mihomo ${MIHOMO_MLKEM_MIN_VERSION}+ / sing-box 1.12.0+ / Shadowrocket 2.2.58+ / v2rayN 7.x+ / v2rayNG 1.9.x+`,
    );
  }
  if (hasHysteria2) {
    notes.push(
      'Hysteria2 (pinSHA256)：Mihomo v1.18.0+ / sing-box 1.8.0+ / Shadowrocket 2.2.35+ / v2rayN 6.30+ / v2rayNG 1.8.10+',
    );
  }
  if (hasCdn) {
    notes.push(
      `CDN 备用 (XHTTP)：Mihomo ${MIHOMO_XHTTP_MIN_VERSION}+ / Shadowrocket 2.2.58+ / v2rayN 7.x+ / v2rayNG 1.9.x+（sing-box 不支持）`,
    );
  }
  if (hasIpv6) notes.push(ipv6Note);
  return notes;
}
