import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SubscriptionStore } from '@vps-pilot/core';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../env.js';
import { registerSubCommands, subscriptionDeviceLines, subscriptionStatusText } from './sub.js';

function fakeEnv(dir: string): Env {
  return {
    dir,
    vault: {
      // 订阅 Token 槽位里放一个假 Token（命令不会真的去调 Cloudflare）
      get: async () => 'test-token',
      set: async () => {},
      delete: async () => {},
    },
  } as unknown as Env;
}

/** 造一份已初始化的订阅配置（本地元数据）。 */
function seedSubscription(dir: string, devices: Array<{ id: string; name: string }>): void {
  new SubscriptionStore(dir).save({
    version: 1,
    domain: 'example.com',
    hostname: 'sub-a1b2c3d4.example.com',
    zoneId: 'zone1',
    accountId: 'acc1',
    kvNamespaceId: 'kv1',
    workerName: 'vps-pilot-sub',
    createdAt: '2026-12-03T10:00:00.000Z',
    published: {
      planA: { updatedAt: '2026-12-03T10:00:00.000Z', entryCount: 3 },
      planB: { updatedAt: '2026-12-03T10:00:00.000Z', entryCount: 3 },
    },
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name,
      target: 'planA',
      tokenHash: 'a'.repeat(64),
      createdAt: '2026-12-03T10:00:00.000Z',
    })),
  });
}

describe('subscriptionStatusText', () => {
  it('没初始化时提示先初始化', () => {
    const text = subscriptionStatusText({ initialized: false, published: {}, devices: [] });
    expect(text).toContain('还没有初始化');
  });

  it('已初始化：显示域名、Worker、已发布配置与设备数', () => {
    const text = subscriptionStatusText({
      initialized: true,
      config: {
        version: 1,
        domain: 'example.com',
        hostname: 'sub-a1b2c3d4.example.com',
        zoneId: 'z1',
        accountId: 'a1',
        kvNamespaceId: 'kv1',
        workerName: 'vps-pilot-sub',
        createdAt: '2026-12-03T10:00:00.000Z',
        published: {},
        devices: [],
      },
      published: {
        myplan: { updatedAt: '2026-12-03T11:00:00.000Z', entryCount: 9, expireUnix: 1798000000 },
      },
      devices: [],
    });
    expect(text).toContain('sub-a1b2c3d4.example.com');
    expect(text).toContain('myplan');
    expect(text).toContain('9 条入口');
    expect(text).toContain('设备：0 台');
  });
});

describe('subscriptionDeviceLines', () => {
  const device = {
    device: {
      id: 'iphone',
      name: 'iphone',
      target: 'myplan',
      tokenHash: 'a'.repeat(64),
      createdAt: '2026-12-03T10:00:00.000Z',
    },
    url: 'https://sub.example.com/<已隐藏>',
  };

  it('默认隐藏链接，显示目标与创建时间', () => {
    const lines = subscriptionDeviceLines([device]);
    expect(lines[0]).toContain('iphone');
    expect(lines[0]).toContain('myplan');
    expect(lines[0]).toContain('2026-12-03');
    expect(lines[0]).toContain('<已隐藏>');
  });

  it('有访问记录时显示最近拉取时间与国家；多国时给出泄露告警', () => {
    const lines = subscriptionDeviceLines([
      {
        ...device,
        lastPullAt: '2026-12-03T12:00:00.000Z',
        countries: ['CN', 'US'],
        leakWarning: '疑似泄露',
      },
    ]);
    expect(lines[0]).toContain('2026-12-03 12:00');
    expect(lines[0]).toContain('CN、US');
    expect(lines[0]).toContain('疑似泄露');
  });
});

describe('registerSubCommands', () => {
  it('注册 init / push / add / list / revoke / rotate / status', () => {
    const program = new Command();
    registerSubCommands(program, async () => fakeEnv(mkdtempSync(join(tmpdir(), 'vp-sub-'))));
    const sub = program.commands.find((c) => c.name() === 'sub');
    expect(sub).toBeDefined();
    const names = (sub?.commands ?? []).map((c) => c.name());
    expect(names).toEqual(
      expect.arrayContaining([
        'init',
        'token',
        'push',
        'add',
        'list',
        'revoke',
        'rotate',
        'status',
      ]),
    );
  });

  it('没初始化订阅时 sub add 直接报错（不会静默生成链接）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-sub-'));
    const program = new Command();
    program.exitOverride();
    registerSubCommands(program, async () => fakeEnv(dir));
    await expect(program.parseAsync(['sub', 'add', 'iphone'], { from: 'user' })).rejects.toThrow(
      /订阅托管/,
    );
  });

  it('设备重名时报错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-sub-'));
    seedSubscription(dir, [{ id: 'iphone', name: 'iphone' }]);
    const program = new Command();
    program.exitOverride();
    registerSubCommands(program, async () => fakeEnv(dir));
    await expect(program.parseAsync(['sub', 'add', 'iPhone'], { from: 'user' })).rejects.toThrow(
      /已存在/,
    );
  });

  it('多个可发布目标且没指定 --plan 时报错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-sub-'));
    seedSubscription(dir, []);
    const program = new Command();
    program.exitOverride();
    registerSubCommands(program, async () => fakeEnv(dir));
    await expect(program.parseAsync(['sub', 'add', 'iphone'], { from: 'user' })).rejects.toThrow(
      /多个可用目标/,
    );
  });

  it('sub status --logs（未传 --show-url）也能输出设备日志与泄露警告且隐藏完整链接', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-sub-logs-'));
    seedSubscription(dir, [{ id: 'iphone', name: 'iphone' }]);
    const logs: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      logs.push(String(chunk));
      return true;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          { at: new Date().toISOString(), country: 'CN', uaKind: 'mihomo' },
          { at: new Date().toISOString(), country: 'US', uaKind: 'mihomo' },
        ]),
        { status: 200 },
      ),
    );
    try {
      const program = new Command();
      program.exitOverride();
      registerSubCommands(program, async () => fakeEnv(dir));
      await program.parseAsync(['sub', 'status', '--logs'], { from: 'user' });
      const text = logs.join('\n');
      expect(text).toContain('iphone');
      expect(text).toContain('CN、US');
      expect(text).toContain('疑似泄露');
      expect(text).toContain('<已隐藏>');
      expect(text).not.toContain('订阅链接等于钥匙');
    } finally {
      fetchSpy.mockRestore();
      writeSpy.mockRestore();
    }
  });
});
