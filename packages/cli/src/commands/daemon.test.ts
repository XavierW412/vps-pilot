import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock } from '@vps-pilot/core';
import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { formatReport, registerDaemonCommands } from './daemon.js';

describe('formatReport', () => {
  it('列出出口状态和每个目标', () => {
    const lines = formatReport({
      at: 'x',
      targets: [
        {
          id: 'r',
          group: 'g',
          groupName: '东京',
          kind: 'reality',
          label: 'Reality',
          host: '1.2.3.4',
          port: 443,
        },
        {
          id: 'h',
          group: 'g',
          groupName: '东京',
          kind: 'hysteria2',
          label: 'Hysteria2（UDP，本机无法检测）',
          host: '1.2.3.4',
          port: 443,
        },
      ],
      results: {
        r: { at: 'x', kind: 'ok', detail: '握手成功' },
        h: { at: 'x', kind: 'skipped', detail: 'UDP 入口无法从本机检测' },
      },
      groups: [
        {
          group: 'g',
          name: '东京',
          judgement: { status: 'ok', reason: '全部正常', targets: { r: 'ok', h: 'skipped' } },
        },
      ],
      notifications: [],
    });
    const text = lines.join('\n');
    expect(text).toContain('东京');
    expect(text).toContain('1.2.3.4:443');
    expect(text).toContain('UDP 入口无法从本机检测');
    expect(lines).toHaveLength(3);
  });
});

describe('registerDaemonCommands', () => {
  it('install 描述写“以当前用户运行”，check --notify 说明共用状态影响', () => {
    const program = new Command();
    registerDaemonCommands(program);
    const daemon = program.commands.find((c) => c.name() === 'daemon');
    const install = daemon?.commands.find((c) => c.name() === 'install');
    expect(install?.description()).toContain('以当前用户运行');
    expect(install?.description()).not.toContain('不需要管理员权限');

    const check = daemon?.commands.find((c) => c.name() === 'check');
    const notifyOpt = check?.options.find((o) => o.long === '--notify');
    expect(notifyOpt?.description).toContain('常驻进程');
  });

  // 用父进程作为“另一个存活实例”的 pid；没有独立父进程时跳过
  it.skipIf(!(process.ppid > 0 && process.ppid !== process.pid))(
    'daemon run 在锁已被存活实例持有时以退出码 0 正常返回',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'vp-cli-daemon-'));
      const prevHome = process.env.VPS_PILOT_HOME;
      const prevExit = process.exitCode;
      const lock = acquireLock(dir, { pid: process.ppid });
      try {
        process.exitCode = undefined;
        const program = new Command();
        registerDaemonCommands(program);
        await program.parseAsync(['node', 'vps-pilot', 'daemon', 'run', '--home', dir]);
        expect(process.exitCode).toBeUndefined();
      } finally {
        if ('release' in lock) lock.release();
        process.exitCode = prevExit;
        if (prevHome === undefined) delete process.env.VPS_PILOT_HOME;
        else process.env.VPS_PILOT_HOME = prevHome;
      }
    },
  );
});
