import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  buildXuiCdnInbound,
  CDN_CERT_DIR,
  type CdnNode,
  mihomoCdnProxy,
  vlessXhttpShareLink,
} from './cdn.js';
import { mihomoConfig, type RealityNode } from './reality.js';

const node: CdnNode = {
  name: 'my-node',
  hostname: 'static-1a2b.example.com',
  port: 2053,
  uuid: '11111111-2222-3333-4444-555555555555',
  path: '/AbC123xyz456QWER',
};

describe('CDN 导出', () => {
  it('分享链接：xhttp / tls / packet-up / 路径编码 / 节点名 -cdn', () => {
    const link = vlessXhttpShareLink(node);
    expect(link).toBe(
      'vless://11111111-2222-3333-4444-555555555555@static-1a2b.example.com:2053' +
        '?encryption=none&security=tls&sni=static-1a2b.example.com&type=xhttp' +
        '&host=static-1a2b.example.com&path=%2FAbC123xyz456QWER&mode=packet-up&alpn=h2%2Chttp%2F1.1#my-node-cdn',
    );
  });

  it('入站 JSON：tag、xhttp、packet-up、证书文件路径、独立 UUID、不用 Vision', () => {
    const ib = buildXuiCdnInbound({
      port: 2053,
      remark: 'r-cdn',
      uuid: node.uuid,
      email: 'vps-pilot-cdn-2053',
      hostname: node.hostname,
      path: node.path,
    });
    expect(ib).toMatchObject({
      protocol: 'vless',
      port: 2053,
      tag: 'vps-pilot-cdn-2053',
      enable: true,
    });
    const ss = JSON.parse(ib.streamSettings as string);
    expect(ss.network).toBe('xhttp');
    expect(ss.security).toBe('tls');
    expect(ss.xhttpSettings).toEqual({ path: node.path, host: node.hostname, mode: 'packet-up' });
    expect(ss.tlsSettings.alpn).toEqual(['h2', 'http/1.1']);
    expect(ss.tlsSettings.certificates[0]).toEqual({
      certificateFile: `${CDN_CERT_DIR}/${node.hostname}.crt`,
      keyFile: `${CDN_CERT_DIR}/${node.hostname}.key`,
      useFile: true,
    });
    const st = JSON.parse(ib.settings as string);
    expect(st.clients[0]).toMatchObject({ id: node.uuid, flow: '' });
    // 证书与私钥内容不在入站 JSON 里（只引用文件）
    expect(JSON.stringify(ib)).not.toContain('PRIVATE KEY');
  });

  it('Mihomo 节点：network xhttp + xhttp-opts，tls / servername / alpn 在顶层', () => {
    expect(mihomoCdnProxy(node)).toEqual({
      name: 'my-node-cdn',
      type: 'vless',
      server: 'static-1a2b.example.com',
      port: 2053,
      uuid: node.uuid,
      network: 'xhttp',
      tls: true,
      servername: 'static-1a2b.example.com',
      alpn: ['h2', 'http/1.1'],
      'xhttp-opts': {
        path: '/AbC123xyz456QWER',
        host: 'static-1a2b.example.com',
        mode: 'packet-up',
      },
    });
  });

  it('mihomoConfig：备用节点在 PROXY 选择组里、不在 AUTO 测速组里；注释写明版本要求', () => {
    const reality: RealityNode = {
      name: 'my-node',
      server: '1.2.3.4',
      port: 443,
      uuid: node.uuid,
      sni: 'www.example.com',
      publicKey: 'pk',
      shortId: 'sid',
      fingerprint: 'chrome',
    };
    const yaml = mihomoConfig([reality], [], {
      backupProxies: [mihomoCdnProxy(node)],
      notes: ['需要 Mihomo v1.19.22 或更新'],
    });
    expect(yaml).toContain('# 需要 Mihomo v1.19.22 或更新');
    const cfg = parse(yaml) as {
      proxies: Array<{ name: string }>;
      'proxy-groups': Array<{ name: string; proxies: string[] }>;
    };
    expect(cfg.proxies.map((p) => p.name)).toEqual(['my-node', 'my-node-cdn']);
    expect(cfg['proxy-groups'].find((g) => g.name === 'PROXY')?.proxies).toContain('my-node-cdn');
    expect(cfg['proxy-groups'].find((g) => g.name === 'AUTO')?.proxies).toEqual(['my-node']);
    // 不传备用节点时与以前一致
    expect((parse(mihomoConfig([reality])) as { proxies: unknown[] }).proxies).toHaveLength(1);
  });
});
