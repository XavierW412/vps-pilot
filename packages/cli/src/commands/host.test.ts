import { describe, expect, it } from 'vitest';
import { expiryLabel, parseExpiry } from './host.js';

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
