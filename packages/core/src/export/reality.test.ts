import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { x25519KeyPair } from '../util/random.js';
import {
  buildXuiRealityInbound,
  mihomoConfig,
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

describe('Mihomo 配置', () => {
  it('是合法 YAML，节点字段正确', () => {
    const cfg = parse(mihomoConfig([node]));
    const proxy = cfg.proxies[0];
    expect(proxy).toMatchObject({
      type: 'vless',
      server: node.server,
      flow: 'xtls-rprx-vision',
      servername: node.sni,
      'reality-opts': { 'public-key': 'PUBKEY', 'short-id': 'abcd1234' },
    });
    expect(cfg['proxy-groups'][0].proxies).toContain(node.name);
    expect(cfg.rules.at(-1)).toBe('MATCH,PROXY');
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
      shortIds: ['abcd1234'],
      settings: { publicKey: 'PUBKEY', fingerprint: 'chrome' },
    });
  });
});
