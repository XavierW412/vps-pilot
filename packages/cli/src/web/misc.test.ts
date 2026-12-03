import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostSecretKeys, Redactor, type ResolvedStep } from '@vps-pilot/core';
import { describe, expect, it } from 'vitest';
import { probeTarget, removeHostRecords } from '../host-flow.js';
import { clearHostDeployments, saveWizardPlan } from '../plan-flow.js';
import { browserCommand } from './open-browser.js';
import { defaultInputsOf, runEndOf } from './run-flow.js';
import { RunSession } from './runs.js';
import { defaultStaticDir } from './server.js';
import { makeTestEnv, unoPlan } from './test-helpers.js';
import { WebUi } from './web-ui.js';

describe('browserCommand', () => {
  const url = 'http://127.0.0.1:4567/auth?token=abc-DEF_123';
  it('各平台用独立参数，不拼 shell 字符串；Windows 的 start 带空标题', () => {
    expect(browserCommand(url, 'win32')).toEqual({
      cmd: 'cmd',
      args: ['/c', 'start', '', url],
    });
    expect(browserCommand(url, 'darwin')).toEqual({ cmd: 'open', args: [url] });
    expect(browserCommand(url, 'linux')).toEqual({ cmd: 'xdg-open', args: [url] });
  });

  it('拒绝不是本机界面地址的 URL（含 shell 特殊字符）', () => {
    for (const bad of [
      'http://evil.example.com/',
      'http://127.0.0.1:1/auth?token=a&calc',
      'http://127.0.0.1:1/auth?token=a"|calc',
      'file:///etc/passwd',
      'http://127.0.0.1:80@evil.com/',
    ]) {
      expect(() => browserCommand(bad, 'win32')).toThrow();
    }
  });
});

describe('defaultInputsOf', () => {
  it('取默认值；随机 / 候选端口输入不填；没有默认值的不填', () => {
    const inputs = {
      a: { type: 'boolean', title: 'a', default: 'true' },
      b: { type: 'string', title: 'b' },
      c: { type: 'port', title: 'c', random: { min: 1, max: 2 }, default: '5' },
      d: { type: 'port', title: 'd', choices: ['1'], default: '1' },
      e: { type: 'port', title: 'e', default: '443' },
    };
    expect(defaultInputsOf({ inputs } as never)).toEqual({ a: 'true', e: '443' });
  });
});

describe('runEndOf', () => {
  const base = {
    ok: false,
    state: { completedAt: undefined, schemeId: 'x', hosts: {} },
    outputsDir: '/nonexistent',
  };
  it('失败：带失败步骤 / 角色 / 提示 / 排错结果，文本脱敏，outputsReady=false', () => {
    const redactor = new Redactor();
    redactor.add('tok', 'sekret-value-1234');
    const end = runEndOf(
      {
        ...base,
        message: 'boom sekret-value-1234',
        userAction: '请处理 sekret-value-1234',
        failedRole: 'relay',
        failedStep: { key: 'tmod/x' },
        recoveries: [
          {
            role: 'relay',
            step: 'tmod/x',
            errorCode: 'E',
            verdict: 'fixed',
            summary: 's sekret-value-1234',
            inherited: true,
          },
        ],
      } as never,
      (s) => redactor.redact(s),
    );
    expect(JSON.stringify(end)).not.toContain('sekret-value-1234');
    expect(end).toMatchObject({
      t: 'run_end',
      ok: false,
      failedRole: 'relay',
      failedStep: 'tmod/x',
      outputsReady: false,
    });
    expect(end.recoveries?.[0]).toMatchObject({ verdict: 'fixed', inherited: true });
  });

  it('中止：固定文案；成功且有输出：outputsReady=true', () => {
    expect(runEndOf({ ...base, aborted: true } as never, (s) => s).message).toContain('已中止');
    const dir = mkdtempSync(join(tmpdir(), 'vp-out-'));
    writeFileSync(join(dir, 'entries.json'), '{}');
    const ok = runEndOf(
      { ok: true, state: { completedAt: 'x', schemeId: 'single-3xui' }, outputsDir: dir } as never,
      (s) => s,
    );
    expect(ok.outputsReady).toBe(true);
    const reset = runEndOf(
      { ok: true, state: { completedAt: 'x', schemeId: 'reset' }, outputsDir: dir } as never,
      (s) => s,
    );
    expect(reset.outputsReady).toBe(false);
  });
});

describe('WebUi', () => {
  const step = { key: 'a/b', title: '步骤' } as ResolvedStep;

  it('把 Ui 回调转成事件；协议行不推；绑定脱敏器后所有文本脱敏', () => {
    const s = new RunSession('r', 'plan');
    const ui = new WebUi(s);
    const redactor = new Redactor();
    redactor.add('panelPassword', 'hunter2-password');
    ui.bindRedactor(redactor);
    ui.beginRun({ roles: ['relay', 'landing'] });
    ui.stepStart(step, 0, 2, 'relay');
    ui.stepLog(step, '::fact::x=1', 'relay');
    ui.stepLog(step, '密码 hunter2-password', 'relay');
    ui.stepEnd(
      step,
      {
        status: 'failed',
        facts: {},
        warnings: ['warn hunter2-password'],
        error: { code: 'E_X', message: 'err hunter2-password' },
        log: [],
      },
      'relay',
    );
    ui.info('info hunter2-password');
    ui.warn('warn hunter2-password');
    ui.agentEvent(
      { type: 'tool_start', name: 'remote_exec', args: { command: 'echo hunter2-password' } },
      'relay',
    );
    expect(s.events.map((e) => e.t)).toEqual([
      'begin',
      'step_start',
      'step_log',
      'step_end',
      'info',
      'warn',
      'agent',
    ]);
    expect(s.events[0]).toMatchObject({ roles: ['relay', 'landing'], plan: 'plan' });
    expect(s.events[1]).toMatchObject({
      role: 'relay',
      step: 'a/b',
      title: '步骤',
      index: 0,
      total: 2,
    });
    expect(s.events[3]).toMatchObject({ status: 'failed', code: 'E_X' });
    expect(JSON.stringify(s.events)).not.toContain('hunter2-password');
    expect(JSON.stringify(s.events)).toContain('{{secret:panelPassword}}');
  });

  it('confirm / ask 经过 session，等回答', async () => {
    const s = new RunSession('r', 'p');
    const ui = new WebUi(s);
    const c = ui.confirm('确定？');
    const a = ui.ask('名字？');
    for (const e of [...s.events]) {
      if (e.t === 'confirm') s.reply(e.requestId, true);
      if (e.t === 'ask') s.reply(e.requestId, 'bob');
    }
    expect(await c).toBe(true);
    expect(await a).toBe('bob');
  });

  it('多出口 forEach 同名步骤：不同 exitRole 用独立步骤键与带出口标题，runEndOf.failedStep 口径一致', () => {
    const s = new RunSession('r', 'multi');
    const ui = new WebUi(s);
    const stepRack = {
      key: 'relay-landing/relay-forward',
      title: '配置 nftables 转发到落地机（TCP + UDP）',
      exitRole: 'landing:racknerd',
    } as ResolvedStep;
    const stepLisa = {
      key: 'relay-landing/relay-forward',
      title: '配置 nftables 转发到落地机（TCP + UDP）',
      exitRole: 'landing:lisa',
    } as ResolvedStep;
    const probeRack = {
      key: 'relay-landing/client-probe',
      title: '从本机经中转机验证连通性',
      exitRole: 'landing:racknerd',
    } as ResolvedStep;

    ui.beginRun({ roles: ['relay', 'landing:racknerd', 'landing:lisa'] });
    ui.stepStart(stepRack, 0, 3, 'relay');
    ui.stepLog(stepRack, 'forward rack', 'relay');
    ui.stepEnd(stepRack, { status: 'ok', facts: {}, warnings: ['warn rack'], log: [] }, 'relay');
    ui.stepStart(stepLisa, 1, 3, 'relay');
    ui.stepLog(stepLisa, 'forward lisa', 'relay');
    ui.stepEnd(
      stepLisa,
      {
        status: 'failed',
        facts: {},
        warnings: ['warn lisa'],
        error: { code: 'E_FWD', message: 'lisa failed' },
        log: [],
      },
      'relay',
    );
    ui.stepStart(probeRack, 2, 3, 'relay');

    const starts = s.events.filter((e) => e.t === 'step_start');
    expect(starts).toMatchObject([
      {
        role: 'relay',
        step: 'landing:racknerd:relay-landing/relay-forward',
        title: '配置 nftables 转发到落地机（TCP + UDP） · racknerd',
      },
      {
        role: 'relay',
        step: 'landing:lisa:relay-landing/relay-forward',
        title: '配置 nftables 转发到落地机（TCP + UDP） · lisa',
      },
      {
        role: 'relay',
        step: 'landing:racknerd:relay-landing/client-probe',
        title: '从本机经中转机验证连通性（racknerd）',
      },
    ]);
    const logs = s.events.filter((e) => e.t === 'step_log');
    expect(logs.map((e) => [e.step, e.line])).toEqual([
      ['landing:racknerd:relay-landing/relay-forward', 'forward rack'],
      ['landing:lisa:relay-landing/relay-forward', 'forward lisa'],
    ]);
    const ends = s.events.filter((e) => e.t === 'step_end');
    expect(ends).toMatchObject([
      {
        step: 'landing:racknerd:relay-landing/relay-forward',
        status: 'ok',
        warnings: ['warn rack'],
      },
      {
        step: 'landing:lisa:relay-landing/relay-forward',
        status: 'failed',
        code: 'E_FWD',
        warnings: ['warn lisa'],
      },
    ]);

    const end = runEndOf(
      {
        ok: false,
        failedRole: 'relay',
        failedStep: stepLisa,
        state: { schemeId: 'relay-landing', hosts: {} },
        outputsDir: '/nonexistent',
      } as never,
      (x) => x,
    );
    expect(end.failedStep).toBe('landing:lisa:relay-landing/relay-forward');
  });
});

describe('共享流程', () => {
  it('probeTarget：读取指纹 / root / 系统名并关闭连接；removeHostRecords 删记录和密钥', async () => {
    let closed = false;
    const info = await probeTarget({ host: 'h', port: 22, username: 'root' }, (async () => ({
      hostKey: 'fp1',
      closed: false,
      exec: async (c: string) => ({
        code: 0,
        stdout: c === 'id -u' ? '1000\n' : '',
        stderr: '',
      }),
      close: () => {
        closed = true;
      },
    })) as never);
    expect(info).toEqual({ hostKey: 'fp1', isRoot: false, os: '未知系统' });
    expect(closed).toBe(true);

    const env = await makeTestEnv();
    env.hosts.upsert({
      id: 'h1',
      address: 'a',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    });
    await env.vault.set(hostSecretKeys.sshPassword('h1'), 'pwpwpw');
    await env.vault.set('deploy/h1/x/y', 'zzzzzz');
    await removeHostRecords(env, 'h1');
    expect(env.hosts.get('h1')).toBeUndefined();
    expect(await env.vault.get(hostSecretKeys.sshPassword('h1'))).toBeUndefined();
    expect(await env.vault.get('deploy/h1/x/y')).toBeUndefined();
  });

  it('saveWizardPlan 不覆盖同名文件；clearHostDeployments 清除单机状态（reset 方案除外）', async () => {
    const env = await makeTestEnv();
    saveWizardPlan(env, unoPlan('p1'));
    expect(() => saveWizardPlan(env, unoPlan('p1'))).toThrow('已存在同名计划文件');
    const now = new Date().toISOString();
    const state = {
      version: 2 as const,
      planName: 'x',
      schemeId: 's1',
      schemeVersion: '1',
      hosts: { main: 'h1' },
      inputs: {},
      security: unoPlan().security,
      facts: { main: {} },
      steps: {},
      secretNames: [],
      startedAt: now,
      updatedAt: now,
    };
    env.deployments.save(state);
    expect(env.deployments.load('h1', 's1')).not.toBeNull();
    clearHostDeployments(env, 'h1', ['s1', 'reset']);
    expect(env.deployments.load('h1', 's1')).toBeNull();
    mkdirSync(join(env.dir, 'x'), { recursive: true });
  });
});

describe('defaultStaticDir', () => {
  it('优先 <上一层>/ui（编译后 dist/web → dist/ui）；不存在时回退 ../../dist/ui（tsx 跑 src/web）', () => {
    const root = mkdtempSync(join(tmpdir(), 'vp-static-'));
    // 编译后的布局
    mkdirSync(join(root, 'a', 'dist', 'web'), { recursive: true });
    mkdirSync(join(root, 'a', 'dist', 'ui'));
    expect(defaultStaticDir(join(root, 'a', 'dist', 'web'))).toBe(join(root, 'a', 'dist', 'ui'));
    // 源码布局：src/ui 不存在，回退 dist/ui
    mkdirSync(join(root, 'b', 'src', 'web'), { recursive: true });
    mkdirSync(join(root, 'b', 'dist', 'ui'), { recursive: true });
    expect(defaultStaticDir(join(root, 'b', 'src', 'web'))).toBe(join(root, 'b', 'dist', 'ui'));
    // 都不存在：返回主路径（由 server 给出友好提示）
    mkdirSync(join(root, 'c', 'src', 'web'), { recursive: true });
    expect(defaultStaticDir(join(root, 'c', 'src', 'web'))).toBe(join(root, 'c', 'src', 'ui'));
  });
});

describe('run_end 使用本次运行绑定的脱敏器', () => {
  it('WebUi.redact 用 bindRedactor 的脱敏器；runEndOf 经它脱敏 message / userAction / summary', () => {
    const ui = new WebUi(new RunSession('r', 'p'));
    const redactor = new Redactor();
    redactor.add('sshPassword', 'plain-pw-NOT-matching-any-pattern');
    ui.bindRedactor(redactor);
    expect(ui.redact('x plain-pw-NOT-matching-any-pattern')).toContain('{{secret:sshPassword}}');
    const end = runEndOf(
      {
        ok: false,
        message: 'm plain-pw-NOT-matching-any-pattern',
        userAction: 'u plain-pw-NOT-matching-any-pattern',
        recoveries: [
          { role: 'a', step: 's', verdict: 'v', summary: 'plain-pw-NOT-matching-any-pattern' },
        ],
        state: { schemeId: 'x', hosts: {} },
        outputsDir: '/nonexistent',
      } as never,
      (s) => ui.redact(s),
    );
    expect(JSON.stringify(end)).not.toContain('plain-pw-NOT-matching-any-pattern');
  });
});
