import { describe, expect, it } from 'vitest';
import { buildClientExitsFrom } from './client.js';
import { CLIENT_COMPAT_MATRIX, compatNotesFor } from './compat.js';

const realitySpec = {
  kind: 'reality' as const,
  reality: {
    name: 'r',
    server: '203.0.113.9',
    port: 24000,
    uuid: '11111111-2222-4333-8444-555555555555',
    sni: 'www.microsoft.com',
    publicKey: 'PUBKEY',
    shortId: 'abcd1234',
    fingerprint: 'chrome',
  },
};

const hy2Spec = {
  kind: 'hysteria2' as const,
  hysteria2: {
    name: 'h',
    server: '203.0.113.9',
    port: 24000,
    password: 'pw',
    sni: 'www.microsoft.com',
    pinSHA256: 'ab'.repeat(32),
    certPem: 'PEM\n',
  },
};

const cdnSpec = {
  kind: 'cdn' as const,
  cdn: {
    name: 'c',
    hostname: 'static-1a2b.example.com',
    port: 2053,
    uuid: '99999999-2222-4333-8444-555555555555',
    path: '/AbC123',
  },
};

describe('客户端版本兼容说明', () => {
  it('CLIENT_COMPAT_MATRIX 覆盖 Reality / Hysteria2 / CDN 三类特性', () => {
    expect(CLIENT_COMPAT_MATRIX.map((r) => r.feature)).toEqual([
      'Reality (X25519MLKEM768)',
      'Hysteria2（自签证书 pinSHA256）',
      'CDN 备用（VLESS + XHTTP）',
    ]);
  });

  it('仅 Reality 时只输出 X25519MLKEM768 提示，不输出 Hysteria2 / XHTTP 噪音', () => {
    const exits = buildClientExitsFrom([{ id: 'main', name: 'tokyo', entries: [realitySpec] }]);
    const mihomo = compatNotesFor(exits, 'mihomo').join('\n');
    expect(mihomo).toContain('X25519MLKEM768');
    expect(mihomo).not.toContain('Hysteria2');
    expect(mihomo).not.toContain('XHTTP');

    const sr = compatNotesFor(exits, 'shadowrocket').join('\n');
    expect(sr).toContain('2.2.58');
    expect(sr).not.toContain('Hysteria2');
  });

  it('含 Reality + Hysteria2 + CDN 时三类特性版本要求全部输出', () => {
    const exits = buildClientExitsFrom([
      { id: 'main', name: 'tokyo', entries: [realitySpec, hy2Spec, cdnSpec] },
    ]);
    for (const target of ['mihomo', 'sing-box', 'shadowrocket', 'readme'] as const) {
      const text = compatNotesFor(exits, target).join('\n');
      expect(text, target).toContain('X25519MLKEM768');
      expect(text, target).toContain('Hysteria2');
      expect(text, target).toContain('XHTTP');
    }
  });
});
