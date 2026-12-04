import { describe, expect, it } from 'vitest';
import {
  buildXuiHysteria2Inbound,
  HY2_CERT_FILE,
  HY2_KEY_FILE,
  type Hysteria2Node,
  hysteria2ShareLink,
  mihomoHysteria2Proxy,
  pinColonUpper,
  singBoxHysteria2Outbound,
} from './hysteria2.js';

const PIN_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const PIN_COLON = (PIN_HEX.toUpperCase().match(/../g) as string[]).join(':');
const PEM = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n';

const node: Hysteria2Node = {
  name: 'vps-pilot-relay-hy2',
  server: '203.0.113.7',
  port: 24001,
  password: 'pw/with space+&',
  sni: 'www.microsoft.com',
  pinSHA256: PIN_COLON,
  certPem: PEM,
};

describe('buildXuiHysteria2Inbound', () => {
  const inbound = buildXuiHysteria2Inbound({
    port: 25001,
    remark: 'r-hy2',
    password: 'secretpw',
    email: 'vps-pilot-hy2-25001',
    target: 'www.microsoft.com',
  });
  const settings = JSON.parse(inbound.settings as string);
  const stream = JSON.parse(inbound.streamSettings as string);
  const sniffing = JSON.parse(inbound.sniffing as string);

  it('协议、端口、tag；client 用 auth + email', () => {
    expect(inbound).toMatchObject({
      protocol: 'hysteria',
      port: 25001,
      tag: 'vps-pilot-hy2-25001',
      enable: true,
      remark: 'r-hy2',
    });
    expect(settings.version).toBe(2);
    expect(settings.clients).toHaveLength(1);
    expect(settings.clients[0]).toMatchObject({
      auth: 'secretpw',
      email: 'vps-pilot-hy2-25001',
      enable: true,
    });
  });

  it('传输：hysteria + tls，alpn h3，证书文件，masquerade 反代到伪装目标，不含 salamander / 带宽', () => {
    expect(stream.network).toBe('hysteria');
    expect(stream.security).toBe('tls');
    expect(stream.tlsSettings.alpn).toEqual(['h3']);
    expect(stream.tlsSettings.certificates).toEqual([
      { certificateFile: HY2_CERT_FILE, keyFile: HY2_KEY_FILE, useFile: true },
    ]);
    expect(stream.hysteriaSettings).toEqual({
      version: 2,
      udpIdleTimeout: 60,
      masquerade: { type: 'proxy', url: 'https://www.microsoft.com' },
    });
    const text = inbound.streamSettings as string;
    expect(text).not.toMatch(/salamander|obfs|finalmask|brutal/i);
    expect(HY2_CERT_FILE).toBe('/etc/x-ui/vps-pilot-hy2/server.crt');
    expect(HY2_KEY_FILE).toBe('/etc/x-ui/vps-pilot-hy2/server.key');
  });

  it('嗅探开启（http / tls / quic），域名只用于路由', () => {
    expect(sniffing).toMatchObject({
      enabled: true,
      destOverride: ['http', 'tls', 'quic'],
      routeOnly: true,
    });
  });

  it('证书路径可覆盖', () => {
    const o = buildXuiHysteria2Inbound({
      port: 1,
      remark: 'x',
      password: 'p',
      email: 'e',
      target: 't.example',
      certFile: '/a.crt',
      keyFile: '/a.key',
    });
    expect(JSON.parse(o.streamSettings as string).tlsSettings.certificates[0]).toMatchObject({
      certificateFile: '/a.crt',
      keyFile: '/a.key',
    });
  });
});

describe('pinColonUpper', () => {
  it('无冒号小写 / 冒号大写都规范成冒号分隔大写；格式不对抛错', () => {
    expect(pinColonUpper(PIN_HEX)).toBe(PIN_COLON);
    expect(pinColonUpper(PIN_COLON)).toBe(PIN_COLON);
    expect(() => pinColonUpper('abc')).toThrow(/SHA-256/);
    expect(() => pinColonUpper(`${PIN_HEX.slice(0, 63)}g`)).toThrow(/SHA-256/);
  });
});

describe('hysteria2ShareLink', () => {
  it('格式：密码 URL 编码、指纹保留冒号、insecure=0、名字编码', () => {
    const link = hysteria2ShareLink(node);
    expect(link).toBe(
      `hysteria2://pw%2Fwith%20space%2B%26@203.0.113.7:24001/?sni=www.microsoft.com&insecure=0&pinSHA256=${PIN_COLON}#vps-pilot-relay-hy2`,
    );
    // 能被标准 URL 解析器还原
    const u = new URL(link);
    expect(u.protocol).toBe('hysteria2:');
    expect(decodeURIComponent(u.username)).toBe('pw/with space+&');
    expect(u.searchParams.get('pinSHA256')).toBe(PIN_COLON);
    expect(u.searchParams.get('insecure')).toBe('0');
    expect(u.searchParams.get('sni')).toBe('www.microsoft.com');
  });

  it('IPv6 主机加方括号；域名不加；小写指纹也输出大写冒号格式', () => {
    const v6 = hysteria2ShareLink({ ...node, server: '2001:db8::1', pinSHA256: PIN_HEX });
    expect(v6).toContain('@[2001:db8::1]:24001/?');
    expect(v6).toContain(`pinSHA256=${PIN_COLON}`);
    expect(hysteria2ShareLink({ ...node, server: 'relay.example.com' })).toContain(
      '@relay.example.com:24001/?',
    );
  });
});

describe('mihomoHysteria2Proxy', () => {
  it('类型、校验证书而非跳过、指纹为无冒号小写十六进制、alpn h3', () => {
    expect(mihomoHysteria2Proxy(node)).toEqual({
      name: 'vps-pilot-relay-hy2',
      type: 'hysteria2',
      server: '203.0.113.7',
      port: 24001,
      password: 'pw/with space+&',
      sni: 'www.microsoft.com',
      'skip-cert-verify': false,
      fingerprint: PIN_HEX,
      alpn: ['h3'],
    });
  });
});

describe('singBoxHysteria2Outbound', () => {
  it('内嵌证书、不关闭校验、alpn h3', () => {
    expect(singBoxHysteria2Outbound(node)).toEqual({
      type: 'hysteria2',
      tag: 'vps-pilot-relay-hy2',
      server: '203.0.113.7',
      server_port: 24001,
      password: 'pw/with space+&',
      tls: { enabled: true, server_name: 'www.microsoft.com', alpn: ['h3'], certificate: PEM },
    });
    expect(JSON.stringify(singBoxHysteria2Outbound(node))).not.toContain('insecure');
  });

  it('开启端口跳跃时在分享链接、Mihomo、sing-box 分别输出 mport / ports / server_ports', () => {
    const hopNode: Hysteria2Node = { ...node, hopPorts: '30000-30999' };
    const link = hysteria2ShareLink(hopNode);
    expect(link).toContain('&mport=30000-30999#');

    expect(mihomoHysteria2Proxy(hopNode)).toMatchObject({
      port: 24001,
      ports: '30000-30999',
      'hop-interval': 30,
    });

    expect(singBoxHysteria2Outbound(hopNode)).toMatchObject({
      server_port: 24001,
      server_ports: ['30000:30999'],
      hop_interval: '30s',
    });
  });
});
