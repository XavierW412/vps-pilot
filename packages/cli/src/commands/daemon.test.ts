import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock, readDaemonConfig } from '@vps-pilot/core';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { formatReport, isTempCliPath, registerDaemonCommands } from './daemon.js';
import { registerVersionCommand } from './incidents.js';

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

  it('isTempCliPath 识别临时目录与 dlx/npx 缓存路径', () => {
    expect(isTempCliPath('/tmp/dlx-123/vps-pilot/dist/index.js')).toBe(true);
    expect(isTempCliPath('/Users/u/.npm/_npx/abc/node_modules/.bin/vps-pilot')).toBe(true);
    expect(isTempCliPath('/home/u/.local/share/pnpm/dlx/abc/index.js')).toBe(true);
    expect(isTempCliPath('C:\\Users\\u\\AppData\\Local\\Temp\\dlx\\index.js')).toBe(true);
    expect(isTempCliPath('/usr/local/lib/node_modules/vps-pilot/dist/index.js')).toBe(false);
    expect(isTempCliPath('C:\\Users\\u\\AppData\\Roaming\\npm\\vps-pilot.js')).toBe(false);
  });

  it('daemon config 支持设置/清空 referenceHosts 等参数，非法值报错，损坏 config.json 给出提示', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-cli-cfg-'));
    const prevHome = process.env.VPS_PILOT_HOME;
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.map(String).join(' '));
    });
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      logs.push(String(chunk));
      return true;
    });
    try {
      const program = new Command();
      registerDaemonCommands(program);

      await program.parseAsync([
        'node',
        'vps-pilot',
        'daemon',
        'config',
        '--home',
        dir,
        '--interval',
        '15',
        '--fail-threshold',
        '3',
        '--no-notify',
        '--reference-hosts',
        '1.1.1.1:443,[2400:3200::1]:443',
      ]);
      expect(readDaemonConfig(dir)).toEqual({
        intervalMinutes: 15,
        failThreshold: 3,
        notify: false,
        referenceHosts: ['1.1.1.1:443', '[2400:3200::1]:443'],
      });

      await expect(
        program.parseAsync([
          'node',
          'vps-pilot',
          'daemon',
          'config',
          '--home',
          dir,
          '--reference-hosts',
          'not-a-host-port',
        ]),
      ).rejects.toThrow('参照点格式无效');

      // 非法输入不得改写已有配置
      expect(readDaemonConfig(dir).referenceHosts).toEqual(['1.1.1.1:443', '[2400:3200::1]:443']);

      await program.parseAsync([
        'node',
        'vps-pilot',
        'daemon',
        'config',
        '--home',
        dir,
        '--clear-reference-hosts',
      ]);
      expect(readDaemonConfig(dir).referenceHosts).toBeUndefined();

      logs.length = 0;
      mkdirSync(join(dir, 'daemon'), { recursive: true });
      writeFileSync(join(dir, 'daemon', 'config.json'), '{bad json');
      await program.parseAsync(['node', 'vps-pilot', 'daemon', 'config', '--home', dir]);
      expect(logs.join('\n')).toContain('已损坏');
    } finally {
      logSpy.mockRestore();
      stdoutSpy.mockRestore();
      if (prevHome === undefined) delete process.env.VPS_PILOT_HOME;
      else process.env.VPS_PILOT_HOME = prevHome;
    }
  });

  it('update-check 与 version 描述准确说明缓存与 telemetry endpoint 前置条件', () => {
    const program = new Command();
    registerVersionCommand(program, async () => ({}) as never);
    const ver = program.commands.find((c) => c.name() === 'version');
    const upd = program.commands.find((c) => c.name() === 'update-check');
    expect(ver?.description()).toContain('缓存 24 小时');
    expect(ver?.description()).toContain('telemetry endpoint');
    expect(upd?.description()).toContain('缓存 24 小时');
    expect(upd?.description()).toContain('telemetry endpoint');
  });
});
