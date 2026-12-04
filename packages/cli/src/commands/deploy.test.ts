import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LEGACY_SECURITY, loadScheme } from '@vps-pilot/core';
import { describe, expect, it } from 'vitest';
import {
  allocateDeployPorts,
  failureSummary,
  parseSshPort,
  portTableLines,
  recoverySummaryLines,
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
  it('默认是推荐配置，端口随机在 10000-19999', () => {
    for (let i = 0; i < 50; i++) {
      const s = securityFromOptions({});
      expect(s).toMatchObject({
        sshKeyLogin: true,
        disablePassword: true,
        fail2ban: true,
        firewall: false,
      });
      expect(s.sshPort).toBeGreaterThanOrEqual(10000);
      expect(s.sshPort).toBeLessThanOrEqual(19999);
    }
  });
  it('--ssh-port：指定端口；22 表示不改', () => {
    expect(securityFromOptions({ sshPort: 2222 }).sshPort).toBe(2222);
    expect(securityFromOptions({ sshPort: 22 }).sshPort).toBe(22);
  });
  it('--keep-password：只保留密码登录', () => {
    expect(securityFromOptions({ keepPassword: true })).toMatchObject({
      sshKeyLogin: true,
      disablePassword: false,
    });
  });
  it('--no-ssh-key：不切换密钥也不关闭密码，端口强制 22', () => {
    expect(securityFromOptions({ sshKey: false, sshPort: 2222 })).toMatchObject({
      sshKeyLogin: false,
      disablePassword: false,
      sshPort: 22,
    });
  });
});

describe('parseSshPort', () => {
  it('合法与非法', () => {
    expect(parseSshPort('22')).toBe(22);
    expect(parseSshPort('65535')).toBe(65535);
    expect(() => parseSshPort('0')).toThrow();
    expect(() => parseSshPort('abc')).toThrow();
    expect(() => parseSshPort('70000')).toThrow();
  });
});

describe('failureSummary：reset', () => {
  it('reset 失败只提示重新运行 reset，不带 --resume / 安全参数', () => {
    const f = failureSummary(
      { message: 'x', logFile: '/l', failedStep: { key: 'a/b' } as never },
      'vps-pilot reset h1',
    );
    expect(f.hint).toContain('vps-pilot reset h1');
    expect(f.hint).not.toContain('--resume');
    expect(f.hint).not.toContain('--ssh-port');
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

  it('多出口：提示 --only <角色>:<出口>:<步骤>', () => {
    const f = failureSummary(
      {
        failedStep: { key: 'relay-landing/relay-forward', exitRole: 'landing:lisa' } as never,
        failedRole: 'relay',
        multiRole: true,
      },
      'vps-pilot plan run p',
    );
    expect(f.hint).toContain('--only relay:landing:lisa:relay-landing/relay-forward');
  });

  it('出口角色与失败角色相同时也按三段写（选择器语法固定）', () => {
    const f = failureSummary(
      {
        failedStep: { key: 'relay-landing/landing-allow-relay', exitRole: 'landing:lisa' } as never,
        failedRole: 'landing:lisa',
        multiRole: true,
      },
      'vps-pilot plan run p',
    );
    expect(f.hint).toContain('--only landing:lisa:landing:lisa:relay-landing/landing-allow-relay');
  });
});

describe('resolveSecurity / securityArgs', () => {
  const previous = {
    security: { ...securityFromOptions({ keepPassword: true }), sshPort: 12345 },
  };
  it('续跑且没显式传参：沿用上次的安全选项（含端口）', () => {
    expect(resolveSecurity({}, false, true, previous)).toEqual(previous.security);
  });
  it('续跑但显式传了别的参数：按命令行，端口仍沿用上次', () => {
    expect(resolveSecurity({ keepPassword: true }, true, true, previous).sshPort).toBe(12345);
    expect(resolveSecurity({ sshKey: false }, true, true, previous)).toMatchObject({
      sshKeyLogin: false,
      sshPort: 22,
    });
  });
  it('续跑时显式 --ssh-port 22：不改端口', () => {
    expect(resolveSecurity({ sshPort: 22 }, true, true, previous).sshPort).toBe(22);
  });
  it('重新部署（非续跑）：主机记录端口 ≠ 22 → 仍为该端口', () => {
    expect(resolveSecurity({}, false, false, null, { hostPort: 12345 }).sshPort).toBe(12345);
    expect(resolveSecurity({}, false, false, previous, { hostPort: 12345 }).sshPort).toBe(12345);
  });
  it('重新部署：没有主机端口但有上次状态 → 沿用上次的端口', () => {
    expect(resolveSecurity({}, false, false, previous, { hostPort: 22 }).sshPort).toBe(12345);
  });
  it('都没有：新部署随机端口，且避开节点端口', () => {
    const s = resolveSecurity({}, false, false, null, { hostPort: 22 });
    expect(s.sshPort).toBeGreaterThanOrEqual(10000);
    expect(s.sshPort).toBeLessThanOrEqual(19999);
    for (let i = 0; i < 50; i++) {
      expect(securityFromOptions({}, { taken: [s.sshPort] }).sshPort).not.toBe(s.sshPort);
    }
  });
  it('显式 --ssh-port 优先于主机端口和上次状态', () => {
    expect(resolveSecurity({ sshPort: 22 }, true, false, previous, { hostPort: 9 }).sshPort).toBe(
      22,
    );
  });
  it('securityArgs 还原续跑命令参数（带上次的端口）', () => {
    expect(securityArgs({ ...securityFromOptions({}), sshPort: 12345 })).toBe(' --ssh-port 12345');
    expect(securityArgs({ ...securityFromOptions({ keepPassword: true }), sshPort: 22 })).toBe(
      ' --keep-password --ssh-port 22',
    );
    expect(securityArgs(securityFromOptions({ sshKey: false }))).toBe(' --no-ssh-key');
  });
});

describe('allocateDeployPorts（deploy 快捷方式）', () => {
  const scheme = loadScheme('single-3xui');
  it('新部署：补齐随机端口，避开 SSH 端口；-i 指定的保留', () => {
    const sec = { ...LEGACY_SECURITY, sshPort: 20000 };
    const r = allocateDeployPorts(scheme, 'h1', sec, {}, undefined, () => 20000);
    expect(r.inputs.inboundPort).toBe('20001');
    expect(Object.keys(r.allocated)).toEqual(['inboundPort']);
    const given = allocateDeployPorts(scheme, 'h1', sec, { inboundPort: '443' });
    expect(given.inputs.inboundPort).toBe('443');
    expect(given.allocated).toEqual({});
  });
  it('每台主机的 SSH 端口按 sshPorts 取', () => {
    const sec = { ...LEGACY_SECURITY, sshPort: 22, sshPorts: { h1: 20000 } };
    expect(
      allocateDeployPorts(scheme, 'h1', sec, {}, undefined, () => 20000).inputs.inboundPort,
    ).toBe('20001');
  });
});

describe('allocateDeployPorts：已部署的机器重跑不换端口', () => {
  const scheme = loadScheme('single-3xui');
  it('沿用上次部署的端口；用户 -i 显式值优先；没有上次值才随机', () => {
    const sec = { ...LEGACY_SECURITY, sshPort: 12345 };
    const kept = allocateDeployPorts(scheme, 'h1', sec, {}, { inboundPort: '443' }, () => 25000);
    expect(kept.inputs.inboundPort).toBe('443');
    const explicit = allocateDeployPorts(
      scheme,
      'h1',
      sec,
      { inboundPort: '8443' },
      { inboundPort: '443' },
    );
    expect(explicit.inputs.inboundPort).toBe('8443');
    const fresh = allocateDeployPorts(scheme, 'h1', sec, {}, undefined, () => 25000);
    expect(fresh.inputs.inboundPort).toBe('25000');
  });
});

describe('resolveSecurity：旧状态续跑', () => {
  it('旧状态的 security 没有 sshPorts：规范化后补 {}', () => {
    const old = {
      sshKeyLogin: true,
      disablePassword: true,
      sshPort: 2222,
      fail2ban: true,
      firewall: false,
    };
    const sec = resolveSecurity({}, false, true, { security: old as never });
    expect(sec.sshPorts).toEqual({});
    expect(sec.sshPort).toBe(2222);
  });
});

describe('sshLoginNotice：多主机端口', () => {
  it('按主机取 sshPorts', () => {
    const n = sshLoginNotice(
      { sshKeyLogin: true, disablePassword: true, sshPort: 22, sshPorts: { h2: 3333 } },
      { id: 'h2', auth: 'vault-key', sshPort: 3333 },
    );
    expect(n).toContain('3333');
  });
});

describe('recoverySummaryLines', () => {
  it('没有排错时为空，有排错时每个角色一行', () => {
    expect(recoverySummaryLines(undefined)).toEqual([]);
    const lines = recoverySummaryLines([
      { role: 'relay', step: 'a/b', errorCode: 'E_X', verdict: 'fixed', summary: '原因' },
      { role: 'landing', step: 'a/b', errorCode: 'E_X', verdict: 'needs_user', summary: '' },
    ]);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('[relay]');
    expect(lines[1]).toContain('已修复');
    expect(lines[2]).toContain('需要用户处理');
  });
});

describe('portTableLines（show 的端口表）', () => {
  it('列出每台主机的 SSH 端口和客户端入口端口', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-show-'));
    writeFileSync(
      join(dir, 'entries.json'),
      JSON.stringify({
        exits: [
          {
            id: 'main',
            name: 'lisa',
            entries: [
              {
                kind: 'reality',
                name: 'lisa · Reality',
                backup: false,
                shareLink: 'vless://uuid@203.0.113.10:24001?type=tcp#lisa',
              },
            ],
          },
        ],
      }),
    );
    const lines = portTableLines(
      {
        hosts: {
          get: (id: string) => ({ id, address: '203.0.113.10', sshPort: 16498, username: 'root' }),
        } as never,
      },
      { planName: 'p', hosts: { main: 'lisa' }, schemeId: 'single-3xui' } as never,
      dir,
    );
    expect(lines.join('\n')).toContain('SSH 端口 16498');
    expect(lines.join('\n')).toContain('24001');
    rmSync(dir, { recursive: true, force: true });
  });
});
