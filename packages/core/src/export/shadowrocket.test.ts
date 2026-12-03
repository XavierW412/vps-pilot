import { describe, expect, it } from 'vitest';
import { buildClientExits, type ExitSpec } from './client.js';
import { SHADOWROCKET_FILE, shadowrocketConfig } from './shadowrocket.js';

const exitsSpec = (withCdn: boolean): ExitSpec[] => [
  {
    id: 'main',
    name: 'tokyo',
    reality: {
      name: 'ignored',
      server: '203.0.113.9',
      port: 24000,
      uuid: '11111111-2222-4333-8444-555555555555',
      sni: 'www.microsoft.com',
      publicKey: 'PUBKEY',
      shortId: 'abcd1234',
      fingerprint: 'chrome',
    },
    cdn: withCdn
      ? {
          name: 'ignored',
          hostname: 'static-1a2b.example.com',
          port: 2053,
          uuid: '99999999-2222-4333-8444-555555555555',
          path: '/AbC123',
        }
      : undefined,
  },
];

describe('shadowrocketConfig', () => {
  it('生成包含 [General] / [Rule] / [Host] 与节点清单注释的小火箭配置', () => {
    expect(SHADOWROCKET_FILE).toBe('shadowrocket.conf');
    const conf = shadowrocketConfig(buildClientExits(exitsSpec(true)));
    expect(conf).toContain('# 由 vps-pilot 生成，适用于 Shadowrocket（小火箭）');
    expect(conf).toContain('CDN 备用入口使用 XHTTP');
    expect(conf).toContain('[tokyo] tokyo · Reality: vless://');
    expect(conf).toContain('[tokyo] tokyo · CDN 备用: vless://');
    expect(conf).toContain('[General]');
    expect(conf).toContain('ipv6 = false');
    expect(conf).toContain(
      'dns-server = https://dns.alidns.com/dns-query, https://doh.pub/dns-query',
    );
    expect(conf).toContain('[Rule]');
    expect(conf).toContain('DEST-PORT,3478,PROXY');
    expect(conf).toContain('GEOIP,CN,DIRECT');
    expect(conf).toContain('FINAL,PROXY');
    expect(conf).toContain('[Host]');
  });

  it('无 CDN 入口时不输出 XHTTP 提示；全部出口为空时抛错', () => {
    const conf = shadowrocketConfig(buildClientExits(exitsSpec(false)));
    expect(conf).not.toContain('XHTTP');
    expect(() => shadowrocketConfig([{ id: 'empty', name: 'empty', entries: [] }])).toThrow(
      'Shadowrocket',
    );
  });
});
