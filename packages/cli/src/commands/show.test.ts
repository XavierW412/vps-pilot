import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type DeploymentState,
  DeploymentStore,
  type EntriesFile,
  HostStore,
  PlanSchema,
  PlanStore,
} from '@vps-pilot/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasOutputs, printOutputs, resolveShowTarget } from './deploy.js';

const ENTRIES: EntriesFile = {
  exits: [
    {
      id: 'landing',
      name: 'tokyo',
      entries: [
        { kind: 'reality', name: 'tokyo · Reality', backup: false, shareLink: 'vless://a#r' },
        {
          kind: 'hysteria2',
          name: 'tokyo · Hysteria2',
          backup: false,
          shareLink: 'hysteria2://b#h',
        },
        { kind: 'cdn', name: 'tokyo · CDN 备用', backup: true, shareLink: 'vless://c#c' },
      ],
    },
  ],
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-show-'));
  const hosts = new HostStore(dir);
  const plans = new PlanStore(dir);
  const deployments = new DeploymentStore(dir);
  hosts.upsert({
    id: 'h1',
    address: '203.0.113.1',
    sshPort: 22,
    username: 'root',
    auth: 'password',
    createdAt: '2026-01-01T00:00:00Z',
  });
  return { dir, env: { hosts, plans, deployments }, hosts, plans, deployments };
}

function writeOutputs(dir: string, files: Record<string, string>) {
  mkdirSync(dir, { recursive: true });
  for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n), c);
}

const singlePlan = (name: string) =>
  PlanSchema.parse({
    schemaVersion: 2,
    name,
    topology: 'single',
    scheme: 'single-3xui',
    hosts: { main: 'h1' },
    systemState: { h1: 'fresh' },
    security: { sshPort: 12345 },
    inputs: {},
  });

describe('resolveShowTarget', () => {
  it('先按计划名找：单主机计划的输出目录就是“主机 + 方案”目录', () => {
    const t = setup();
    t.plans.save(singlePlan('my-plan'));
    const target = resolveShowTarget(t.env, 'my-plan', 'single-3xui');
    expect(target).toEqual({
      dir: t.deployments.outputsDir('h1', 'single-3xui'),
      via: 'plan',
    });
  });

  it('计划名优先于同名主机', () => {
    const t = setup();
    t.hosts.upsert({
      id: 'my-plan',
      address: '203.0.113.2',
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '2026-01-01T00:00:00Z',
    });
    t.plans.save(singlePlan('my-plan'));
    const target = resolveShowTarget(t.env, 'my-plan', 'single-3xui');
    expect(target.dir).toBe(t.deployments.outputsDir('h1', 'single-3xui'));
  });

  it('名字不符合计划名格式（my--vps、tokyo-）时不报错，回退到按主机名', () => {
    const t = setup();
    for (const id of ['my--vps', 'tokyo-']) {
      t.hosts.upsert({
        id,
        address: '203.0.113.3',
        sshPort: 22,
        username: 'root',
        auth: 'password',
        createdAt: '2026-01-01T00:00:00Z',
      });
      expect(resolveShowTarget(t.env, id, 'single-3xui')).toEqual({
        dir: t.deployments.outputsDir(id, 'single-3xui'),
        via: 'host',
      });
    }
    expect('hint' in resolveShowTarget(t.env, 'Tokyo', 'single-3xui')).toBe(true);
  });

  it('没有同名计划：按主机名（旧行为，--scheme 生效）', () => {
    const t = setup();
    expect(resolveShowTarget(t.env, 'h1', 'single-3xui')).toEqual({
      dir: t.deployments.outputsDir('h1', 'single-3xui'),
      via: 'host',
    });
    expect(resolveShowTarget(t.env, 'h1', 'other').dir).toBe(
      t.deployments.outputsDir('h1', 'other'),
    );
  });

  it('计划和主机都不存在：给出提示', () => {
    const t = setup();
    const target = resolveShowTarget(t.env, 'nope', 'single-3xui');
    expect(target.dir).toBeUndefined();
    expect('hint' in target && target.hint).toContain('找不到');
  });

  it('中转 + 落地的主机按主机名查：提示改用 vps-pilot show <计划>', () => {
    const t = setup();
    const state = {
      version: 2,
      planName: 'my-relay',
      schemeId: 'relay-landing',
      schemeVersion: '0',
      hosts: { relay: 'h1', landing: 'h2' },
      inputs: {},
      security: {},
      facts: {},
      steps: {},
      secretNames: [],
      startedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    } as unknown as DeploymentState;
    t.deployments.save(state);
    const target = resolveShowTarget(t.env, 'h1', 'single-3xui');
    expect('hint' in target && target.hint).toContain('vps-pilot show');
    expect('hint' in target && target.hint).toContain('my-relay');
  });
});

describe('printOutputs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  function capture() {
    const chunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: string | Uint8Array) => {
      chunks.push(String(c));
      return true;
    }) as never);
    return () => chunks.join('');
  }

  it('--json：只输出 entries.json 的内容', async () => {
    const t = setup();
    const out = join(t.dir, 'out');
    writeOutputs(out, { 'entries.json': JSON.stringify(ENTRIES) });
    const text = capture();
    await printOutputs(out, '客户端配置', { json: true });
    expect(JSON.parse(text())).toEqual(ENTRIES);
  });

  it('--no-qr：按出口分组列出链接，没有二维码', async () => {
    const t = setup();
    const out = join(t.dir, 'out');
    writeOutputs(out, {
      'entries.json': JSON.stringify(ENTRIES),
      'share-link.txt': 'vless://a#r\n',
    });
    const text = capture();
    await printOutputs(out, '客户端配置', { qr: false });
    const s = text();
    expect(s).toContain('出口：tokyo');
    expect(s).toContain('tokyo · Hysteria2');
    expect(s).toContain('备用 / 慢速');
    for (const l of ['vless://a#r', 'hysteria2://b#h', 'vless://c#c']) expect(s).toContain(l);
    expect(s).toContain('mihomo.yaml');
    expect(s).toContain('sing-box-outbounds.json');
    expect(s).not.toContain('█');
    expect(s).not.toContain('▀');
  });

  it('存在 sing-box.json 与 share-links.txt 时展示新版文件名', async () => {
    const t = setup();
    const out = join(t.dir, 'out');
    writeOutputs(out, {
      'entries.json': JSON.stringify(ENTRIES),
      'sing-box.json': '{}\n',
      'share-links.txt': 'vless://a#r\n',
    });
    const text = capture();
    await printOutputs(out, '客户端配置', { qr: false });
    const s = text();
    const flat = s.replace(/[│\s]+/g, '');
    expect(flat).toContain('sing-box完整配置');
    expect(flat).toContain('share-links.txt');
  });

  it('默认每个入口一个二维码（含入口名）', async () => {
    const t = setup();
    const out = join(t.dir, 'out');
    writeOutputs(out, { 'entries.json': JSON.stringify(ENTRIES) });
    const text = capture();
    await printOutputs(out);
    const s = text();
    // 小二维码用半块字符
    expect(s).toMatch(/[█▀▄]/);
    expect(s.match(/tokyo · (Reality|Hysteria2|CDN 备用)\n/g)).toHaveLength(3);
  });

  it('旧版输出目录（没有 entries.json）：回退到 share-link(s).txt，不报错', async () => {
    const t = setup();
    const out = join(t.dir, 'out');
    writeOutputs(out, {
      'share-link.txt': 'vless://old#x\n',
      'share-links.txt': 'vless://old#x\nvless://old2#y\n',
    });
    const text = capture();
    await printOutputs(out, '客户端配置', { qr: false });
    const s = text();
    expect(s).toContain('1. vless://old#x');
    expect(s).toContain('2. vless://old2#y');
    expect(process.exitCode).toBeUndefined();
  });

  it('旧版目录 + --json：提示重新导出，退出码 1', async () => {
    const t = setup();
    const out = join(t.dir, 'out');
    writeOutputs(out, { 'share-link.txt': 'vless://old#x\n' });
    capture();
    await printOutputs(out, '客户端配置', { json: true });
    expect(process.exitCode).toBe(1);
  });

  it('hasOutputs：entries.json、share-links.txt 或 share-link.txt 任一存在', () => {
    const t = setup();
    const a = join(t.dir, 'a');
    const b = join(t.dir, 'b');
    const c = join(t.dir, 'c');
    writeOutputs(a, { 'entries.json': '{}' });
    writeOutputs(b, { 'share-link.txt': 'x' });
    writeOutputs(c, { 'share-links.txt': 'x' });
    expect(hasOutputs(a)).toBe(true);
    expect(hasOutputs(b)).toBe(true);
    expect(hasOutputs(c)).toBe(true);
    expect(hasOutputs(join(t.dir, 'none'))).toBe(false);
  });
});
