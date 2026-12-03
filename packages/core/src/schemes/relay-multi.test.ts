import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { fakeCloudflare } from '../cloudflare/fake-cloudflare.js';
import { testKeygen } from '../cloudflare/test-fixtures.js';
import type { RunContext } from '../engine/context.js';
import { registerLocalAction } from '../engine/runner.js';
import { makeHarness } from '../engine/test-helpers.js';
import { readEntriesFile } from '../export/client.js';
import { type Plan, PlanSchema } from '../plan/types.js';
import { setCdnFetch, setCdnKeygen } from './cdn.js';
import { clientProbeDirect, exportMulti, multiExitSpecs, realityNode } from './single-3xui.js';

// 多出口（1 中转 + N 落地机）：角色展开、每出口的参数、导出分组。
// 用真实的 relay-landing 方案 + 假 SSH。

const HOSTS: Record<string, string> = {
  'h-relay': '10.0.0.1',
  'h-rack': '10.0.0.2',
  'h-lisa': '10.0.0.3',
};
const PORTS = { landingPort: '25001', relayOwnPort: '26001', cdnPort: '2087' };

const probes: Array<{ stepId: string; server: string; port: number; publicKey: string }> = [];
// 直连探测也用假的（不然会真的去连 10.0.0.x，测试会超时）
registerLocalAction('client-probe-direct', async () => {
  return { status: 'ok', facts: {}, warnings: [], log: [] };
});

registerLocalAction('client-probe', async (ctx, step, withParams) => {
  const node = realityNode(ctx, withParams);
  probes.push({
    stepId: step.key,
    server: node.server,
    port: node.port,
    publicKey: node.publicKey,
  });
  return { status: 'ok', facts: { client_probe: 'ok' }, warnings: [], log: [] };
});

/** 两个出口：racknerd 允许直连 + 开 CDN；lisa 只走中转。 */
function multiPlan(over: Record<string, unknown> = {}): Plan {
  return PlanSchema.parse({
    schemaVersion: 2,
    name: 'multi-plan',
    topology: 'relay',
    scheme: 'relay-landing',
    hosts: { relay: 'h-relay' },
    exits: [
      { id: 'racknerd', host: 'h-rack', relayPort: '24001', direct: 'true', cdn: 'true' },
      { id: 'lisa', host: 'h-lisa', relayPort: '24002', direct: 'false', cdn: 'false' },
    ],
    systemState: { 'h-relay': 'fresh', 'h-rack': 'fresh', 'h-lisa': 'fresh' },
    security: { sshKeyLogin: false, disablePassword: false, sshPort: 22, fail2ban: true },
    features: { cdn: true, relayOwnNode: true },
    cdn: { domain: 'example.com' },
    inputs: { ...PORTS },
    options: { agent: false },
    ...over,
  });
}

async function setup() {
  const h = await makeHarness({ root: playbooksDir(), hosts: HOSTS });
  // CDN 步骤要 Cloudflare API Token：给一个假的，并让本地动作用假接口
  const cf = fakeCloudflare();
  setCdnFetch(cf.f);
  setCdnKeygen(testKeygen);
  await h.vault.set('cloudflare/api-token', 'TEST-TOKEN');
  for (const host of Object.keys(HOSTS)) {
    h.net.rules[`${host}/common/probe/system`] = {
      out: ['::fact::os_family=apt', '::result::ok'],
      delayMs: 20,
    };
  }
  h.net.rules['h-relay/common/probe/network'] = {
    out: ['::fact::public_ipv4=10.0.0.1', '::result::ok'],
  };
  // 落地机也要有公网 IPv4（CDN 的 DNS 记录要用它）
  h.net.rules['h-rack/common/probe/network'] = {
    out: ['::fact::public_ipv4=10.0.0.2', '::result::ok'],
  };
  h.net.rules['h-lisa/common/probe/network'] = {
    out: ['::fact::public_ipv4=10.0.0.3', '::result::ok'],
  };
  h.net.rules['h-relay/relay-landing/relay-forward'] = {
    out: ['::fact::relay_egress_ip=10.0.0.77', '::result::ok'],
  };
  probes.length = 0;
  return h;
}

const scriptOf = (h: Awaited<ReturnType<typeof setup>>, host: string, stepId: string) =>
  h.net.scripts.filter((s) => s.hostId === host && s.stepId === stepId).map((s) => s.stdin);

describe('relay-landing 多出口（1 中转 + 2 落地机）', () => {
  it('中转机按出口各转发一次：端口与落地机地址各不相同', async () => {
    const h = await setup();
    const res = await h.orch.run(multiPlan());
    expect(res.ok, res.message).toBe(true);

    const fwds = scriptOf(h, 'h-relay', 'relay-landing/relay-forward');
    expect(fwds).toHaveLength(2);
    expect(fwds[0]).toMatch(/export WITH_LISTEN_PORT=24001\n/);
    expect(fwds[0]).toMatch(/export WITH_LANDING_ADDRESS=10\.0\.0\.2\n/);
    expect(fwds[0]).toMatch(/export WITH_LANDING_PORT=25001\n/);
    expect(fwds[1]).toMatch(/export WITH_LISTEN_PORT=24002\n/);
    expect(fwds[1]).toMatch(/export WITH_LANDING_ADDRESS=10\.0\.0\.3\n/);
  });

  it('落地机各自装自己的节点，密钥互不相同；只有允许直连的那个放宽来源限制', async () => {
    const h = await setup();
    const res = await h.orch.run(multiPlan());
    expect(res.ok, res.message).toBe(true);

    // 两台落地机都装了节点，端口相同（不同机器），但密钥不同
    const rackAdd = scriptOf(h, 'h-rack', 'single-3xui/add-inbound')[0] ?? '';
    const lisaAdd = scriptOf(h, 'h-lisa', 'single-3xui/add-inbound')[0] ?? '';
    expect(rackAdd).toMatch(/export WITH_INBOUND_PORT=25001\n/);
    expect(lisaAdd).toMatch(/export WITH_INBOUND_PORT=25001\n/);
    const rackUuid = await h.vault.get('deploy/h-rack/relay-landing/clientUuid');
    const lisaUuid = await h.vault.get('deploy/h-lisa/relay-landing/clientUuid');
    expect(rackUuid).toBeTruthy();
    expect(lisaUuid).toBeTruthy();
    expect(rackUuid).not.toBe(lisaUuid);
    expect(rackAdd).toContain(rackUuid as string);
    expect(lisaAdd).toContain(lisaUuid as string);

    // 放行规则：允许直连的出口不限制来源
    const rackAllow = scriptOf(h, 'h-rack', 'relay-landing/landing-allow-relay')[0] ?? '';
    const lisaAllow = scriptOf(h, 'h-lisa', 'relay-landing/landing-allow-relay')[0] ?? '';
    expect(rackAllow).toMatch(/export WITH_ALLOW_DIRECT=true\n/);
    expect(lisaAllow).toMatch(/export WITH_ALLOW_DIRECT=false\n/);
    expect(lisaAllow).toMatch(/export WITH_RELAY_ADDRESS=10\.0\.0\.1\n/);
  });

  it('探测：每个出口经中转一次（端口是各自的转发端口）', async () => {
    const h = await setup();
    await h.orch.run(multiPlan());
    const viaRelay = probes.filter((p) => p.stepId.endsWith('/client-probe'));
    expect(viaRelay.length).toBeGreaterThanOrEqual(2);
    expect(viaRelay.some((p) => p.port === 24001 && p.server === '10.0.0.1')).toBe(true);
    expect(viaRelay.some((p) => p.port === 24002 && p.server === '10.0.0.1')).toBe(true);
  });

  it('导出：只有一个出口时也按出口分组（直连 / CDN 不会被丢掉）', async () => {
    const h = await setup();
    const res = await h.orch.run(
      multiPlan({
        exits: [
          { id: 'racknerd', host: 'h-rack', relayPort: '24001', direct: 'true', cdn: 'true' },
        ],
        systemState: { 'h-relay': 'fresh', 'h-rack': 'fresh' },
      }),
    );
    expect(res.ok, res.message).toBe(true);
    const entries = readEntriesFile(res.outputsDir);
    const names = (entries?.exits ?? []).flatMap((e) => e.entries.map((x) => x.name));
    expect(names.join(' ')).toContain('直连 Reality');
    expect(names.join(' ')).toContain('CDN 备用');
    expect(names.join(' ')).toContain('经中转 Reality');
  });

  it('导出：每个出口一组，入口按 直连 / CDN / 经中转 分开', async () => {
    const h = await setup();
    const res = await h.orch.run(multiPlan());
    expect(res.ok, res.message).toBe(true);

    const entries = readEntriesFile(res.outputsDir);
    expect(entries).toBeDefined();
    const groups = (entries?.exits ?? []).map((e) => ({
      id: e.id,
      names: e.entries.map((x) => x.name),
    }));
    // racknerd：直连 + CDN + 经中转
    const rack = groups.find((g) => g.id === 'racknerd');
    expect(rack).toBeDefined();
    expect(rack?.names.join(' ')).toContain('直连 Reality');
    expect(rack?.names.join(' ')).toContain('CDN 备用');
    expect(rack?.names.join(' ')).toContain('经中转 Reality');
    // lisa：只有经中转
    const lisa = groups.find((g) => g.id === 'lisa');
    expect(lisa?.names.join(' ')).toContain('经中转 Reality');
    expect(lisa?.names.join(' ')).not.toContain('直连 Reality');
    // 中转机自己的节点单独一组
    expect(groups.some((g) => g.id === 'h-relay')).toBe(true);
  });

  it('run_start 事件包含全部落地机角色与主机；删减出口后 --resume 被拒绝并提示 --fresh', async () => {
    const h = await setup();
    const res = await h.orch.run(multiPlan());
    expect(res.ok, res.message).toBe(true);

    // 验证 run_start 事件记录了 layout.hosts（含全部落地机角色和主机）
    const eventsPath = (res.logFile as string).replace(/\.log$/, '.events.jsonl');
    const events = readFileSync(eventsPath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { type: string; host?: string; hosts?: Record<string, string> },
      );
    const startEvent = events.find((e) => e.type === 'run_start');
    expect(startEvent?.hosts).toEqual({
      relay: 'h-relay',
      'landing:racknerd': 'h-rack',
      'landing:lisa': 'h-lisa',
    });
    expect(startEvent?.host).toBe('h-relay,h-rack,h-lisa');

    // 删减一个出口后 --resume 必须拒绝并提示 --fresh
    const reduced = multiPlan({
      exits: [{ id: 'racknerd', host: 'h-rack', relayPort: '24001', direct: 'true', cdn: 'true' }],
      systemState: { 'h-relay': 'fresh', 'h-rack': 'fresh' },
    });
    await expect(h.orch.run(reduced, { resume: true })).rejects.toThrow(
      /计划里的主机变了.*landing:lisa.*--fresh/,
    );
  });

  it('--only 出口选择器：把出口名误写成角色名（relay:relay:relay-forward）必须报错，正确指定出口才命中', async () => {
    const h = await setup();
    const first = await h.orch.run(multiPlan());
    expect(first.ok, first.message).toBe(true);

    // 出口名误写成角色名 relay：不能静默命中第一个出口，应直接报错
    await expect(h.orch.run(multiPlan(), { only: 'relay:relay:relay-forward' })).rejects.toThrow(
      /没有步骤/,
    );
    // 没写出口名时歧义报错
    await expect(h.orch.run(multiPlan(), { only: 'relay:relay-forward' })).rejects.toThrow(
      /个出口上都有/,
    );
    // 正确写成 角色:出口:步骤 时只跑对应出口
    h.net.scripts.length = 0;
    const onlyLisa = await h.orch.run(multiPlan(), {
      only: 'relay:landing:lisa:relay-forward',
    });
    expect(onlyLisa.ok, onlyLisa.message).toBe(true);
    const fwds = scriptOf(h, 'h-relay', 'relay-landing/relay-forward');
    expect(fwds).toHaveLength(1);
    expect(fwds[0]).toMatch(/export WITH_LISTEN_PORT=24002\n/);
    expect(fwds[0]).toMatch(/export WITH_LANDING_ADDRESS=10\.0\.0\.3\n/);
  });

  it('client-probe-direct 失败时只产生警告，不使部署失败', async () => {
    // 找一个当前未监听的本机端口（127.0.0.1 上会立即 ECONNREFUSED）
    const closedPort = await new Promise<number>((resolve, reject) => {
      const srv = createServer();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const p = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close(() => resolve(p));
      });
    });

    const h = await makeHarness({
      root: playbooksDir(),
      hosts: { 'h-relay': '10.0.0.1', 'h-rack': '127.0.0.1' },
    });
    const cf = fakeCloudflare();
    setCdnFetch(cf.f);
    setCdnKeygen(testKeygen);
    await h.vault.set('cloudflare/api-token', 'TEST-TOKEN');
    for (const host of ['h-relay', 'h-rack']) {
      h.net.rules[`${host}/common/probe/system`] = {
        out: ['::fact::os_family=apt', '::result::ok'],
      };
    }
    h.net.rules['h-relay/common/probe/network'] = {
      out: ['::fact::public_ipv4=10.0.0.1', '::result::ok'],
    };
    h.net.rules['h-rack/common/probe/network'] = {
      out: ['::fact::public_ipv4=127.0.0.1', '::result::ok'],
    };
    h.net.rules['h-relay/relay-landing/relay-forward'] = {
      out: ['::fact::relay_egress_ip=10.0.0.77', '::result::ok'],
    };

    registerLocalAction('client-probe-direct', (ctx, step, withParams) =>
      clientProbeDirect(ctx, step, withParams),
    );
    try {
      const res = await h.orch.run(
        multiPlan({
          exits: [
            { id: 'racknerd', host: 'h-rack', relayPort: '24001', direct: 'true', cdn: 'false' },
          ],
          systemState: { 'h-relay': 'fresh', 'h-rack': 'fresh' },
          features: { cdn: false, relayOwnNode: false },
          cdn: undefined,
          inputs: { landingPort: String(closedPort) },
        }),
      );
      expect(res.ok, res.message).toBe(true);
      const eventsPath = (res.logFile as string).replace(/\.log$/, '.events.jsonl');
      const events = readFileSync(eventsPath, 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              type: string;
              step?: string;
              status?: string;
              warnings?: string[];
            },
        );
      const directStep = events.find(
        (e) => e.type === 'step_end' && e.step?.endsWith('/client-probe-direct'),
      );
      expect(directStep?.status).toBe('ok');
      expect(directStep?.warnings?.join('\n')).toContain('从本机连不通');
    } finally {
      registerLocalAction('client-probe-direct', async () => ({
        status: 'ok',
        facts: {},
        warnings: [],
        log: [],
      }));
    }
  });
});

describe('multiExitSpecs / exportMulti 边界保护', () => {
  const makeCtx = (over: Partial<RunContext> = {}): RunContext =>
    ({
      role: 'relay',
      relayRole: 'relay',
      explicitExits: true,
      outputsDir: mkdtempSync(join(tmpdir(), 'vp-multi-export-')),
      scheme: {
        def: { id: 'relay-landing', capabilities: { features: [], protocols: [] } },
        lock: {},
      },
      state: {
        inputs: { landingPort: '25001', relayOwnPort: '26001', realityTarget: 'www.microsoft.com' },
        facts: {},
      },
      roleHosts: {
        relay: { id: 'h-relay', address: '10.0.0.1' },
        'landing:rack': { id: 'h-rack', address: '10.0.0.2' },
      },
      secrets: {
        clientUuid: '11111111-1111-1111-1111-111111111111',
        realityPublicKey: 'RELAYPUB',
        realityShortId: 'abcd1234',
      },
      secretsByRole: {
        relay: {
          clientUuid: '11111111-1111-1111-1111-111111111111',
          realityPublicKey: 'RELAYPUB',
          realityShortId: 'abcd1234',
        },
        'landing:rack': {
          clientUuid: '22222222-2222-2222-2222-222222222222',
          realityPublicKey: 'RACKPUB',
          realityShortId: 'ef015678',
        },
      },
      exits: [
        {
          role: 'landing:rack',
          spec: { id: 'rack', host: 'h-rack', relayPort: '24001', direct: 'true', cdn: 'false' },
        },
      ],
      ...over,
    }) as unknown as RunContext;

  it('直连分支缺少 realityShortId 时跳过且不抛错；空出口组被跳过，全部为空时返回 E_EXPORT', async () => {
    const ctx = makeCtx({
      secretsByRole: {
        'landing:rack': {
          clientUuid: '22222222-2222-2222-2222-222222222222',
          realityPublicKey: 'RACKPUB',
          // 故意缺少 realityShortId
        },
      },
    });
    expect(multiExitSpecs(ctx, {})).toEqual([]);
    const res = await exportMulti(ctx, {});
    expect(res.status).toBe('failed');
    expect(res.error?.code).toBe('E_EXPORT');
  });

  it('ownPort 非法（NaN / 空）时不导出含 port: NaN 的中转自有节点组', () => {
    const ctx = makeCtx({
      state: {
        inputs: {
          landingPort: '25001',
          relayOwnPort: 'not-a-port',
          realityTarget: 'www.microsoft.com',
        },
        facts: {},
      } as RunContext['state'],
    });
    const specs = multiExitSpecs(ctx, { ownEnabled: 'true', ownPortInput: 'relayOwnPort' });
    expect(specs.map((s) => s.id)).toEqual(['rack']);
    for (const e of specs.flatMap((s) => s.entries)) {
      if (e.reality) expect(Number.isInteger(e.reality.port)).toBe(true);
    }
  });

  it('中转自有节点组名与出口 id 重名时自动去重兜底', () => {
    const ctx = makeCtx({
      exits: [
        {
          role: 'landing:h-relay',
          spec: {
            id: 'h-relay',
            host: 'h-rack',
            relayPort: '24001',
            direct: 'false',
            cdn: 'false',
          },
        },
      ],
      roleHosts: {
        relay: { id: 'h-relay', address: '10.0.0.1' },
        'landing:h-relay': { id: 'h-rack', address: '10.0.0.2' },
      } as unknown as RunContext['roleHosts'],
      secretsByRole: {
        relay: {
          clientUuid: '11111111-1111-1111-1111-111111111111',
          realityPublicKey: 'RELAYPUB',
          realityShortId: 'abcd1234',
        },
        'landing:h-relay': {
          clientUuid: '22222222-2222-2222-2222-222222222222',
          realityPublicKey: 'RACKPUB',
          realityShortId: 'ef015678',
        },
      },
    });
    const specs = multiExitSpecs(ctx, { ownEnabled: 'true', ownPortInput: 'relayOwnPort' });
    expect(specs).toHaveLength(2);
    expect(new Set(specs.map((s) => s.id)).size).toBe(2);
    expect(specs[0]?.id).toBe('h-relay');
    expect(specs[1]?.id).toBe('h-relay-own');
  });
});
