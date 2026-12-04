import { describe, expect, it } from 'vitest';
import { x25519KeyPair } from '../util/random.js';
import {
  buildXuiRealityInbound,
  mihomoProxy,
  type RealityNode,
  singBoxOutbound,
  vlessShareLink,
} from './reality.js';

const node: RealityNode = {
  name: '东京 节点',
  server: '203.0.113.10',
  port: 443,
  uuid: '11111111-2222-4333-8444-555555555555',
  sni: 'www.microsoft.com',
  publicKey: 'PUBKEY',
  shortId: 'abcd1234',
  fingerprint: 'chrome',
};

describe('X25519 密钥', () => {
  it('是 32 字节的 base64url（无填充），与 xray 格式一致', () => {
    const { privateKey, publicKey } = x25519KeyPair();
    for (const k of [privateKey, publicKey]) {
      expect(k).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(k, 'base64url')).toHaveLength(32);
    }
  });
});

describe('分享链接', () => {
  it('包含 Reality + Vision 所需参数', () => {
    const url = new URL(vlessShareLink(node));
    expect(url.protocol).toBe('vless:');
    expect(url.username).toBe(node.uuid);
    expect(url.hostname).toBe(node.server);
    expect(url.port).toBe('443');
    const q = url.searchParams;
    expect(q.get('security')).toBe('reality');
    expect(q.get('flow')).toBe('xtls-rprx-vision');
    expect(q.get('pbk')).toBe('PUBKEY');
    expect(q.get('sid')).toBe('abcd1234');
    expect(q.get('sni')).toBe('www.microsoft.com');
    expect(decodeURIComponent(url.hash.slice(1))).toBe('东京 节点');
  });

  it('IPv6 地址加方括号', () => {
    expect(vlessShareLink({ ...node, server: '2001:db8::1' })).toContain('@[2001:db8::1]:443');
  });
});

describe('Mihomo 节点', () => {
  it('字段正确', () => {
    expect(mihomoProxy(node)).toMatchObject({
      type: 'vless',
      server: node.server,
      flow: 'xtls-rprx-vision',
      servername: node.sni,
      'reality-opts': {
        'public-key': 'PUBKEY',
        'short-id': 'abcd1234',
        // 服务端（xray 26.x）只接受 X25519MLKEM768 混合握手，客户端不开这个就认证失败
        'support-x25519mlkem768': true,
      },
    });
  });
});

describe('sing-box 出站', () => {
  it('reality 字段正确', () => {
    expect(singBoxOutbound(node)).toMatchObject({
      type: 'vless',
      server_port: 443,
      tls: { server_name: node.sni, reality: { enabled: true, public_key: 'PUBKEY' } },
    });
  });
});

describe('3x-ui 入站 JSON', () => {
  it('settings / streamSettings 是 JSON 字符串，字段符合 3x-ui 格式', () => {
    const inbound = buildXuiRealityInbound({
      port: 443,
      remark: 'r',
      uuid: node.uuid,
      email: 'vps-pilot-443',
      target: node.sni,
      privateKey: 'PRIV',
      publicKey: 'PUBKEY',
      shortId: 'abcd1234',
      fingerprint: 'chrome',
    });
    expect(inbound.tag).toBe('vps-pilot-443');
    const settings = JSON.parse(inbound.settings as string);
    expect(settings.clients[0]).toMatchObject({ id: node.uuid, flow: 'xtls-rprx-vision' });
    const stream = JSON.parse(inbound.streamSettings as string);
    expect(stream.security).toBe('reality');
    expect(stream.realitySettings).toMatchObject({
      target: 'www.microsoft.com:443',
      serverNames: ['www.microsoft.com'],
      privateKey: 'PRIV',
      // 留空会让新版 Xray 把最低客户端版本抬到 26.3.27，Mihomo / sing-box 会握手失败
      minClientVer: '1.0.0',
      shortIds: ['abcd1234'],
      settings: { publicKey: 'PUBKEY', fingerprint: 'chrome' },
    });
    // routeOnly：嗅探域名只用于路由，不改写目标（fallback / BT 规则仍生效）
    expect(JSON.parse(inbound.sniffing as string)).toMatchObject({
      enabled: true,
      routeOnly: true,
    });
  });
});
