import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LEGACY_SECURITY } from '../plan/types.js';
import { type DeploymentState, DeploymentStore } from '../store/deployments.js';
import { type HostRecord, HostStore } from '../store/hosts.js';
import { collectDeployedTargets, parseShareLink, targetsFromEntries } from './targets.js';

const REALITY =
  'vless://11111111-2222-3333-4444-555555555555@203.0.113.7:23456?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.example.org&fp=chrome&pbk=PUB&sid=ab&type=tcp#n';
const HY2 =
  'hysteria2://s3cret%2Fpass@203.0.113.7:23456/?sni=www.example.org&insecure=0&pinSHA256=AA:BB#n';
const CDN =
  'vless://11111111-2222-3333-4444-555555555555@cdn.example.com:2053?encryption=none&security=tls&sni=cdn.example.com&type=xhttp&host=cdn.example.com&path=%2Fabc#n';

describe('parseShareLink', () => {
  it('vless Reality', () => {
    expect(parseShareLink(REALITY)).toEqual({
      scheme: 'vless',
      host: '203.0.113.7',
      port: 23456,
      sni: 'www.example.org',
    });
  });

  it('hysteria2：只取地址端口，不保留密码', () => {
    const r = parseShareLink(HY2);
    expect(r).toEqual({
      scheme: 'hysteria2',
      host: '203.0.113.7',
      port: 23456,
      sni: 'www.example.org',
    });
    expect(JSON.stringify(r)).not.toContain('s3cret');
  });

  it('CDN 域名与端口', () => {
    expect(parseShareLink(CDN)).toMatchObject({ host: 'cdn.example.com', port: 2053 });
  });

  it('IPv6 去掉方括号', () => {
    expect(parseShareLink('vless://u@[2001:db8::1]:443?sni=x#n')).toMatchObject({
      host: '2001:db8::1',
      port: 443,
    });
  });

  it('无效链接 → undefined', () => {
    expect(parseShareLink('not a link')).toBeUndefined();
    expect(parseShareLink('vless://u@host?sni=x')).toBeUndefined();
  });
});

describe('targetsFromEntries', () => {
  it('Reality / Hysteria2 / CDN 各一个目标，字段来自链接', () => {
    const ts = targetsFromEntries('plan1', [
      {
        id: 'main',
        name: '东京',
        entries: [
          { kind: 'reality', shareLink: REALITY },
          { kind: 'hysteria2', shareLink: HY2 },
          { kind: 'cdn', shareLink: CDN },
        ],
      },
    ]);
    expect(ts.map((t) => [t.kind, t.host, t.port, t.sni])).toEqual([
      ['reality', '203.0.113.7', 23456, 'www.example.org'],
      ['hysteria2', '203.0.113.7', 23456, 'www.example.org'],
      ['cdn', 'cdn.example.com', 2053, 'cdn.example.com'],
    ]);
    expect(new Set(ts.map((t) => t.group))).toEqual(new Set(['plan1/main']));
    expect(new Set(ts.map((t) => t.id)).size).toBe(3);
  });

  it('坏链接被跳过', () => {
    expect(
      targetsFromEntries('p', [
        { id: 'm', name: 'm', entries: [{ kind: 'reality', shareLink: 'x' }] },
      ]),
    ).toEqual([]);
  });
});

describe('collectDeployedTargets', () => {
  const host = (id: string, address: string, sshPort: number): HostRecord => ({
    id,
    address,
    sshPort,
    username: 'root',
    auth: 'password',
    createdAt: '',
  });
  const state = (planName: string, hosts: Record<string, string>): DeploymentState => ({
    version: 2,
    planName,
    schemeId: 'single-3xui',
    schemeVersion: '1',
    hosts,
    inputs: {},
    security: { ...LEGACY_SECURITY },
    facts: {},
    steps: {},
    secretNames: [],
    startedAt: '',
    updatedAt: '',
  });

  it('单机部署：entries.json + 主机 SSH 端口归入同一出口组', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-targets-'));
    const hosts = new HostStore(dir);
    hosts.upsert(host('h1', '203.0.113.7', 14022));
    const store = new DeploymentStore(dir);
    store.save(state('h1-single-3xui', { main: 'h1' }));
    const out = store.outputsDir('h1', 'single-3xui');
    mkdirSync(out, { recursive: true });
    writeFileSync(
      join(out, 'entries.json'),
      JSON.stringify({
        exits: [
          {
            id: 'main',
            name: '东京',
            entries: [
              { kind: 'reality', name: 'a', backup: false, shareLink: REALITY },
              { kind: 'cdn', name: 'b', backup: true, shareLink: CDN },
            ],
          },
        ],
      }),
    );
    const ts = collectDeployedTargets(dir, hosts);
    expect(ts.map((t) => [t.kind, t.port])).toEqual([
      ['reality', 23456],
      ['cdn', 2053],
      ['ssh', 14022],
    ]);
    expect(new Set(ts.map((t) => t.group)).size).toBe(1);
    expect(ts.find((t) => t.kind === 'ssh')?.host).toBe('203.0.113.7');
  });

  it('没有部署 / 没有 entries.json / 状态被清掉 → 空', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-targets-'));
    const hosts = new HostStore(dir);
    expect(collectDeployedTargets(dir, hosts)).toEqual([]);
    new DeploymentStore(dir).save(state('h1-single-3xui', { main: 'h1' }));
    expect(collectDeployedTargets(dir, hosts)).toEqual([]);
  });

  it('多主机计划：中转机没有自己的出口时 SSH 自成一组', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-targets-'));
    const hosts = new HostStore(dir);
    hosts.upsert(host('relay1', '198.51.100.1', 15022));
    hosts.upsert(host('land1', '203.0.113.7', 16022));
    const store = new DeploymentStore(dir);
    const st = {
      ...state('planA', { relay: 'relay1', landing: 'land1' }),
      schemeId: 'relay-landing',
    };
    store.save(st);
    const out = store.outputsDir({ planName: 'planA' });
    mkdirSync(out, { recursive: true });
    writeFileSync(
      join(out, 'entries.json'),
      JSON.stringify({
        exits: [
          {
            id: 'landing',
            name: '落地',
            entries: [{ kind: 'reality', name: 'a', backup: false, shareLink: REALITY }],
          },
        ],
      }),
    );
    const ts = collectDeployedTargets(dir, hosts);
    const ssh = ts.filter((t) => t.kind === 'ssh');
    expect(ssh.map((t) => t.group).sort()).toEqual(['planA/landing', 'ssh/relay1']);
  });

  it('多出口计划：各落地机 SSH 归入各自出口组（landing:<id>）；中转自有节点按 hostId 归组', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-targets-multi-'));
    const hosts = new HostStore(dir);
    hosts.upsert(host('h-relay', '198.51.100.1', 15022));
    hosts.upsert(host('h-rack', '203.0.113.7', 16022));
    hosts.upsert(host('h-lisa', '203.0.113.8', 17022));
    const store = new DeploymentStore(dir);
    store.save({
      ...state('multi', {
        relay: 'h-relay',
        'landing:rack': 'h-rack',
        'landing:lisa': 'h-lisa',
      }),
      schemeId: 'relay-landing',
    });
    const out = store.outputsDir({ planName: 'multi' });
    mkdirSync(out, { recursive: true });
    writeFileSync(
      join(out, 'entries.json'),
      JSON.stringify({
        exits: [
          {
            id: 'rack',
            name: 'rack',
            entries: [
              { kind: 'reality', name: 'rack · 经中转 Reality', backup: false, shareLink: REALITY },
            ],
          },
          {
            id: 'lisa',
            name: 'lisa',
            entries: [
              { kind: 'reality', name: 'lisa · 经中转 Reality', backup: false, shareLink: REALITY },
            ],
          },
          {
            id: 'h-relay',
            name: 'h-relay',
            entries: [
              {
                kind: 'reality',
                name: 'h-relay · 直连 Reality',
                backup: false,
                shareLink: REALITY,
              },
            ],
          },
        ],
      }),
    );

    const ts = collectDeployedTargets(dir, hosts);
    const ssh = ts.filter((t) => t.kind === 'ssh');
    expect(ssh.map((t) => [t.host, t.group]).sort()).toEqual([
      ['198.51.100.1', 'multi/h-relay'],
      ['203.0.113.7', 'multi/rack'],
      ['203.0.113.8', 'multi/lisa'],
    ]);
    expect(ssh.some((t) => t.group.startsWith('ssh/'))).toBe(false);

    // 未开启中转自有节点时：两台落地机归入各自出口组，中转机 SSH 归入 ssh/h-relay
    writeFileSync(
      join(out, 'entries.json'),
      JSON.stringify({
        exits: [
          {
            id: 'rack',
            name: 'rack',
            entries: [
              { kind: 'reality', name: 'rack · 经中转 Reality', backup: false, shareLink: REALITY },
            ],
          },
          {
            id: 'lisa',
            name: 'lisa',
            entries: [
              { kind: 'reality', name: 'lisa · 经中转 Reality', backup: false, shareLink: REALITY },
            ],
          },
        ],
      }),
    );
    const tsNoOwn = collectDeployedTargets(dir, hosts);
    const sshNoOwn = tsNoOwn.filter((t) => t.kind === 'ssh');
    expect(sshNoOwn.map((t) => [t.host, t.group]).sort()).toEqual([
      ['198.51.100.1', 'ssh/h-relay'],
      ['203.0.113.7', 'multi/rack'],
      ['203.0.113.8', 'multi/lisa'],
    ]);
  });
});
