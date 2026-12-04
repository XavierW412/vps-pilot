import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { composeScript } from './compose.js';
import { loadScheme } from './loader.js';
import { OutputParser } from './output.js';
import { resolveTemplate } from './template.js';
import type { ResolvedStep } from './types.js';

function bash(script: string, env: Record<string, string> = {}) {
  const r = spawnSync('bash', ['-s'], {
    input: script,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
  const parser = new OutputParser();
  parser.push(r.stdout + r.stderr);
  return { ...parser.finish(r.status), raw: r.stdout + r.stderr };
}

const baseEnv = {
  stepKey: 'test/step',
  runId: 'r1',
  mode: 'run' as const,
  inputs: {},
  facts: {},
  withParams: {},
  secrets: {},
};

/** 在临时目录里搭一个最小剧本根目录（复制真实的 lib），用来测试运行时协议。 */
function fakeRoot(stepScript: string): { root: string; step: ResolvedStep } {
  const root = mkdtempSync(join(tmpdir(), 'vp-pb-'));
  cpSync(join(playbooksDir(), 'lib'), join(root, 'lib'), { recursive: true });
  mkdirSync(join(root, 'steps'));
  const file = join(root, 'steps', 'step.sh');
  writeFileSync(file, stepScript);
  return {
    root,
    step: {
      key: 'test/step',
      title: 't',
      kind: 'remote',
      scriptFile: file,
      risk: 'safe',
      timeoutSec: 30,
      osAdapter: false,
      withRaw: {},
      origin: { id: 'test', version: '0' },
    },
  };
}

function runFake(stepScript: string, envOverrides: Partial<typeof baseEnv> = {}) {
  const { root, step } = fakeRoot(stepScript);
  const script = composeScript(step, { ...baseEnv, ...envOverrides }, undefined, root);
  return bash(script, { VP_STATE_DIR: join(root, 'state') });
}

describe('步骤运行时协议（lib/common.sh）', () => {
  it('check 不满足时执行 apply + verify，输出事实', () => {
    const r = runFake(
      `
step_check() { return 1; }
step_apply() { vp_fact greeting "hello $IN_NAME"; }
step_verify() { true; }
`,
      { inputs: { name: 'world' } },
    );
    expect(r.status).toBe('ok');
    expect(r.facts.greeting).toBe('hello world');
  });

  it('check 满足时跳过 apply', () => {
    const r = runFake(`
step_check() { return 0; }
step_apply() { vp_fact applied 1; }
step_verify() { true; }
`);
    expect(r.status).toBe('satisfied');
    expect(r.facts.applied).toBeUndefined();
  });

  it('vp_fail 输出错误码', () => {
    const r = runFake(`
step_apply() { vp_fail E_DEMO "出错了"; }
step_verify() { true; }
`);
    expect(r.status).toBe('failed');
    expect(r.error).toEqual({ code: 'E_DEMO', message: '出错了' });
  });

  it('意外的命令失败被 ERR trap 捕获为 E_UNEXPECTED', () => {
    const r = runFake(`
step_apply() { false; }
step_verify() { true; }
`);
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('E_UNEXPECTED');
  });

  it('vp_not_applicable 不算失败', () => {
    const r = runFake(`
step_apply() { vp_not_applicable "容器里不支持"; }
step_verify() { false; }
`);
    expect(r.status).toBe('not_applicable');
    expect(r.warnings).toContain('容器里不支持');
  });

  it('步骤里的子进程读不到脚本的 stdin', () => {
    const r = runFake(`
step_apply() { local got; got="$(cat)"; vp_fact stdin_len "\${#got}"; }
step_verify() { true; }
`);
    expect(r.status).toBe('ok');
    expect(r.facts.stdin_len).toBe('0');
  });

  it('密钥里的特殊字符被正确转义', () => {
    const tricky = `a'b"c$(touch /tmp/pwned)\`x\` \\n`;
    // 用 EXPECTED 环境变量传入同样的值做比较
    const { root, step } = fakeRoot(`
step_apply() { if [[ "$SECRET_PANEL_PASSWORD" == "$EXPECTED" ]]; then vp_fact same 1; fi; }
step_verify() { true; }
`);
    const script = composeScript(
      step,
      { ...baseEnv, secrets: { panelPassword: tricky } },
      undefined,
      root,
    );
    const r2 = bash(script, { VP_STATE_DIR: join(root, 'state'), EXPECTED: tricky });
    expect(r2.status).toBe('ok');
    expect(r2.facts.same).toBe('1');
  });

  it('函数最后一条是 [[ ]] && cmd 且条件不成立时，步骤会失败（编写剧本时的坑）', () => {
    const r = runFake(`
step_apply() { [[ 1 == 2 ]] && echo never; }
step_verify() { true; }
`);
    expect(r.status).toBe('failed');
  });

  it('verify 模式只执行 verify', () => {
    const r = runFake(
      `
step_apply() { vp_fact applied 1; }
step_verify() { vp_fact verified 1; }
`,
      { mode: 'verify' },
    );
    expect(r.status).toBe('ok');
    expect(r.facts).toEqual({ verified: '1' });
  });
});

describe('真实剧本', () => {
  const scheme = loadScheme('single-3xui');

  it('single-3xui 展开成预期的步骤序列', () => {
    expect(scheme.steps.map((s) => s.key)).toEqual([
      'common/probe/system',
      'common/probe/network',
      'common/probe/inventory',
      'common/baseline/snapshot',
      'common/init/apt-prepare',
      'common/init/upgrade',
      'common/init/reboot',
      'common/init/base-packages',
      'common/init/timezone',
      'common/init/time-sync',
      'common/init/swap',
      'common/init/journald',
      'common/init/auto-upgrades',
      'common/optimize/bbr',
      'common/security/fail2ban',
      'common/exit-fingerprint/apply',
      'common/ssh-key/generate',
      'common/ssh-key/install',
      'common/ssh-key/switch',
      'common/sshd-harden/disable-password',
      'common/sshd-harden/ssh-recheck',
      'common/sshd-harden/confirm',
      'common/ssh-port/add-port',
      'common/ssh-port/probe',
      'common/ssh-port/drop-old-port',
      'common/ssh-port/ssh-recheck',
      'common/ssh-port/confirm',
      'single-3xui/install-3xui',
      'single-3xui/harden-3xui-service',
      'single-3xui/panel-lockdown',
      'single-3xui/reality-target',
      'single-3xui/add-inbound',
      'single-3xui/add-hysteria2',
      'single-3xui/hy2-port-hopping',
      'single-3xui/cdn-prepare',
      'common/cdn-allow/apply',
      'single-3xui/add-cdn-inbound',
      'single-3xui/xray-hardening',
      'common/firewall/enable',
      'common/firewall/ssh-recheck',
      'common/firewall/confirm',
      'single-3xui/client-probe',
      'single-3xui/cdn-probe',
      'single-3xui/export',
    ]);
  });

  it('模板参数可以解析（包括 versions.lock）', () => {
    const ctx = {
      inputs: { inboundPort: '443', enableFirewall: 'true' },
      facts: {},
      lock: scheme.lock,
    };
    const probe = scheme.steps[0] as ResolvedStep;
    expect(resolveTemplate(probe.withRaw.supportedOs as string, ctx)).toBe(
      'ubuntu:22.04,24.04;debian:12,13',
    );
    const install = scheme.steps.find((s) => s.key === 'single-3xui/install-3xui') as ResolvedStep;
    expect(resolveTemplate(install.withRaw.version as string, ctx)).toBe('v3.12.0');
    const fw = scheme.steps.find((s) => s.key === 'common/firewall/enable') as ResolvedStep;
    expect(resolveTemplate(fw.withRaw.openTcpPorts as string, ctx)).toBe('443');
    expect(fw.withRaw.rollbackSec).toBe('300');
  });

  it('所有远程步骤拼接后都能通过 bash 语法检查', () => {
    const reset = loadScheme('reset');
    for (const step of [...scheme.steps, ...reset.steps].filter((s) => s.kind === 'remote')) {
      const script = composeScript(step, baseEnv, 'apt');
      const r = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
      expect(r.status, `${step.key}: ${r.stderr}`).toBe(0);
    }
  }, 20_000);
});

describe('剧本写法检查', () => {
  it('管道里没有会提前退出的下游（pipefail 下会因 SIGPIPE 失败，见测试记录问题 1）', () => {
    const files = readdirSync(playbooksDir(), { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.sh'),
    );
    const bad: string[] = [];
    for (const f of files) {
      readFileSync(join(playbooksDir(), f), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/^\s*#/.test(line)) return;
          if (/\|\s*(head\b|grep\s+-[a-zA-Z]*q|awk\s+'[^']*\bexit\b)/.test(line)) {
            bad.push(`${f}:${i + 1}: ${line.trim()}`);
          }
        });
    }
    expect(bad).toEqual([]);
  });

  it('管道 + 提前退出确实会在 pipefail 下失败（防止以后有人觉得这条规则多余）', () => {
    const r = runFake(`
step_apply() { local x; x="$(seq 1 200000 | awk '{print; exit}')"; vp_fact x "$x"; }
step_verify() { true; }
`);
    expect(r.status).toBe('failed');
  });
});

describe('OutputParser', () => {
  it('跨 chunk 解析协议行', () => {
    const p = new OutputParser();
    p.push('hello\n::fa');
    p.push('ct::a=1=2\n::warn::w\n::result::ok\n');
    const o = p.finish(0);
    expect(o).toMatchObject({ status: 'ok', facts: { a: '1=2' }, warnings: ['w'], log: ['hello'] });
  });

  it('超时视为失败', () => {
    const p = new OutputParser();
    p.push('::result::ok\n');
    expect(p.finish(null).status).toBe('failed');
  });
});
