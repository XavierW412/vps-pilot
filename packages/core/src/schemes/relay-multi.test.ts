import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { fakeCloudflare } from '../cloudflare/fake-cloudflare.js';
import { testKeygen } from '../cloudflare/test-fixtures.js';
import { registerLocalAction } from '../engine/runner.js';
import { makeHarness } from '../engine/test-helpers.js';
import { readEntriesFile } from '../export/client.js';
import { type Plan, PlanSchema } from '../plan/types.js';
import { setCdnFetch, setCdnKeygen } from './cdn.js';
import { realityNode } from './single-3xui.js';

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
    console.log('groups =', JSON.stringify(groups, null, 1));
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
});
