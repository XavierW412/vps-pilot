import { describe, expect, it } from 'vitest';
import { sshLoginNotice } from './deploy.js';

describe('sshLoginNotice', () => {
  it('密钥登录且关闭密码：提示已关闭和 export-key', () => {
    const n = sshLoginNotice(
      { sshKeyLogin: true, disablePassword: true, sshPort: 22 },
      { id: 'h1', auth: 'vault-key', sshPort: 22 },
    );
    expect(n).toContain('密码登录已关闭');
    expect(n).toContain('host export-key h1');
    expect(n).not.toContain('端口');
  });
  it('未关闭密码、改过端口：提示仍可用和新端口', () => {
    const n = sshLoginNotice(
      { sshKeyLogin: true, disablePassword: false, sshPort: 2222 },
      { id: 'h1', auth: 'vault-key', sshPort: 2222 },
    );
    expect(n).toContain('仍可用');
    expect(n).toContain('2222');
  });
  it('没有密钥登录：不提示', () => {
    expect(
      sshLoginNotice(
        { sshKeyLogin: false, disablePassword: false, sshPort: 22 },
        { id: 'h1', auth: 'password', sshPort: 22 },
      ),
    ).toBeUndefined();
  });
  it('原本就是非 22 端口、这次没改：不提示端口变化', () => {
    const n = sshLoginNotice(
      { sshKeyLogin: true, disablePassword: true, sshPort: 22 },
      { id: 'h1', auth: 'vault-key', sshPort: 2200 },
    );
    expect(n).not.toContain('端口已改为');
  });
});
