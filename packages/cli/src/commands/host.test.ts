import { describe, expect, it } from 'vitest';
import { expiryLabel, fingerprintLines, parseExpiry } from './host.js';

describe('parseExpiry', () => {
  it('接受真实日期，none 清除', () => {
    expect(parseExpiry('2026-12-31')).toBe('2026-12-31');
    expect(parseExpiry(' 2028-02-29 ')).toBe('2028-02-29');
    expect(parseExpiry('none')).toBeUndefined();
    expect(parseExpiry('NONE')).toBeUndefined();
  });

  it('拒绝不存在的日期和错误格式', () => {
    expect(() => parseExpiry('2026-02-30')).toThrow('YYYY-MM-DD');
    expect(() => parseExpiry('2026/12/31')).toThrow();
    expect(() => parseExpiry('明天')).toThrow();
  });
});

describe('expiryLabel', () => {
  const now = new Date(2026, 5, 1, 12);
  it('没有到期日 → 空', () => {
    expect(expiryLabel(undefined, now)).toBe('');
  });
  it('包含日期；临近时带剩余天数；过期标明', () => {
    expect(expiryLabel('2026-12-31', now)).toContain('2026-12-31');
    expect(expiryLabel('2026-06-04', now)).toContain('剩 3 天');
    expect(expiryLabel('2026-05-30', now)).toContain('已于 2026-05-30 到期');
  });
});

describe('fingerprintLines（确认主机指纹时显示的内容）', () => {
  it('显示 OpenSSH 的 SHA256:base64 写法和十六进制', () => {
    const blob = Buffer.from('hello-host-key');
    const lines = fingerprintLines('abcdef', {
      type: 'ssh-ed25519',
      base64: blob.toString('base64'),
    });
    expect(lines[0]).toMatch(/^主机指纹：SHA256:[A-Za-z0-9+/]+$/);
    expect(lines[1]).toContain('abcdef');
    expect(lines[2]).toContain('厂商控制台');
  });

  it('没有公钥时退回十六进制指纹', () => {
    const lines = fingerprintLines('abcdef', { type: '', base64: '' });
    expect(lines[0]).toContain('abcdef');
  });
});
