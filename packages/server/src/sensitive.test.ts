import { describe, expect, it } from 'vitest';
import { findSensitive, looksSensitive } from './sensitive.js';

describe('looksSensitive', () => {
  it('IPv4 / IPv6 / 邮箱 / 长随机串命中', () => {
    expect(looksSensitive('connect to 203.0.113.7 failed')).toBe(true);
    expect(looksSensitive('addr 2001:db8::1 down')).toBe(true);
    expect(looksSensitive('contact me a.b@example.com')).toBe(true);
    expect(looksSensitive('key=Abcdef0123456789Abcdef0123456789')).toBe(true);
  });
  it('占位符、systemd 单元、版本号、普通路径不命中', () => {
    expect(looksSensitive('connect to <ip> via <host> secret {{secret:sshPassword.relay}}')).toBe(
      false,
    );
    expect(
      looksSensitive(
        'pw={{secret:landing:rack.panelPassword}} key={{secret:landing:landing1.cdnKey}} ' +
          'long={{secret:landing:landing12345678901234567890.cdnKey}}',
      ),
    ).toBe(false);
    // 占位符被剥离后，同一文本里夹带的真实敏感信息仍会被拦下
    expect(looksSensitive('pw={{secret:landing:rack.panelPassword}} ip=203.0.113.7')).toBe(true);
    expect(looksSensitive('systemctl restart wg-quick@wg0.service')).toBe(false);
    expect(looksSensitive('pnpm 9.12.3 on x86_64-linux-gnu at 12:30:45')).toBe(false);
    expect(looksSensitive('/usr/lib/systemd/system/very-long-service-name-without-digits')).toBe(
      false,
    );
  });
});

describe('findSensitive', () => {
  it('返回字段路径且不回显内容', () => {
    const path = findSensitive({
      installId: '123e4567-e89b-12d3-a456-426614174000',
      incidents: [{ id: '2026-12-01-1a2b3c4d', symptom: 'ok' }, { symptom: 'from 198.51.100.9' }],
    });
    expect(path).toBe('incidents[1].symptom');
    expect(path).not.toContain('198');
  });
  it('installId / runId / incident id 不检查', () => {
    expect(
      findSensitive({
        installId: '123e4567-e89b-12d3-a456-426614174000',
        runs: [{ runId: 'r-0123456789abcdef0123456789abcdef' }],
        incidents: [{ id: 'abcdefghijklmnopqrstuvwx1234567' }],
      }),
    ).toBeUndefined();
  });
  it('键名带敏感内容时路径不回显键名', () => {
    const path = findSensitive({ playbooks: { '10.0.0.1': '1' } });
    expect(path).toBe('playbooks.(key)');
  });
});
