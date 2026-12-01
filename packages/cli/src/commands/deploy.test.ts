import { describe, expect, it } from 'vitest';
import {
  failureSummary,
  resolveSecurity,
  securityArgs,
  securityFromOptions,
  sshLoginNotice,
} from './deploy.js';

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

describe('securityFromOptions', () => {
  it('默认是推荐配置', () => {
    expect(securityFromOptions({})).toEqual({
      sshKeyLogin: true,
      disablePassword: true,
      sshPort: 22,
      fail2ban: true,
      firewall: false,
    });
  });
  it('--keep-password：只保留密码登录', () => {
    expect(securityFromOptions({ keepPassword: true })).toMatchObject({
      sshKeyLogin: true,
      disablePassword: false,
    });
  });
  it('--no-ssh-key：不切换密钥也不关闭密码', () => {
    expect(securityFromOptions({ sshKey: false })).toMatchObject({
      sshKeyLogin: false,
      disablePassword: false,
    });
  });
});

describe('failureSummary', () => {
  it('包含原因、续跑与只重跑失败步骤的命令、日志、用户动作', () => {
    const f = failureSummary(
      {
        message: 'E_X：boom',
        userAction: '放行端口',
        playbookBug: true,
        failedStep: { key: 'common/init/x' } as never,
        logFile: '/tmp/run.log',
      },
      'vps-pilot plan run my-plan',
    );
    expect(f.error).toContain('E_X：boom');
    expect(f.warnings.join('\n')).toContain('放行端口');
    expect(f.warnings.join('\n')).toContain('剧本缺陷');
    expect(f.hint).toContain('vps-pilot plan run my-plan --resume');
    expect(f.hint).toContain('--only common/init/x');
    expect(f.hint).toContain('/tmp/run.log');
  });

  it('单角色：--only 不带角色前缀', () => {
    const f = failureSummary(
      { failedStep: { key: 'a/b' } as never, failedRole: 'main', multiRole: false },
      'vps-pilot deploy h1',
    );
    expect(f.hint).toContain('--only a/b');
    expect(f.hint).not.toContain('main:');
  });

  it('多角色：提示 --only <角色>:<步骤>', () => {
    const f = failureSummary(
      { failedStep: { key: 'a/b' } as never, failedRole: 'relay', multiRole: true },
      'vps-pilot plan run p',
    );
    expect(f.hint).toContain('--only relay:a/b');
  });
});

describe('resolveSecurity / securityArgs', () => {
  const previous = {
    security: { ...securityFromOptions({ keepPassword: true }), sshPort: 2222 },
  };
  it('续跑且没显式传参：沿用上次的安全选项', () => {
    expect(resolveSecurity({}, false, true, previous)).toEqual(previous.security);
  });
  it('续跑但显式传了参数：按命令行', () => {
    expect(resolveSecurity({ sshKey: false }, true, true, previous)).toEqual(
      securityFromOptions({ sshKey: false }),
    );
  });
  it('不是续跑 / 没有上次状态：按命令行（默认推荐配置）', () => {
    expect(resolveSecurity({}, false, false, previous)).toEqual(securityFromOptions({}));
    expect(resolveSecurity({}, false, true, null)).toEqual(securityFromOptions({}));
  });
  it('securityArgs 还原续跑命令参数', () => {
    expect(securityArgs(securityFromOptions({}))).toBe('');
    expect(securityArgs(securityFromOptions({ keepPassword: true }))).toBe(' --keep-password');
    expect(securityArgs(securityFromOptions({ sshKey: false }))).toBe(' --no-ssh-key');
  });
});
