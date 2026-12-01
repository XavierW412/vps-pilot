import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { registerLocalAction } from '../engine/runner.js';
import { makeHarness } from '../engine/test-helpers.js';
import { PlanSchema } from '../plan/types.js';
import { exportNodes, realityNode } from './single-3xui.js';

// single-3xui：参数化之后单机行为不变（端口来自 with.inboundPort，导出格式不变）。

const probes: Array<{ server: string; port: number }> = [];
registerLocalAction('client-probe', async (ctx, _step, withParams) => {
  const node = realityNode(ctx, withParams);
  probes.push({ server: node.server, port: node.port });
  return { status: 'ok', facts: {}, warnings: [], log: [] };
});

describe('single-3xui（假 SSH）', () => {
  it('入站端口通过 with.inboundPort 传给脚本和钩子；探测与导出沿用单机格式', async () => {
    const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
    h.net.rules['solo/common/probe/system'] = { out: ['::fact::os_family=apt', '::result::ok'] };
    probes.length = 0;
    const plan = PlanSchema.parse({
      schemaVersion: 2,
      name: 'solo-plan',
      topology: 'single',
      scheme: 'single-3xui',
      hosts: { main: 'solo' },
      systemState: { solo: 'fresh' },
      security: { sshKeyLogin: false, disablePassword: false, sshPort: 22 },
      inputs: { inboundPort: '24680' },
      options: { agent: false },
    });
    const res = await h.orch.run(plan);
    expect(res.ok, res.message).toBe(true);

    const add = h.net.scripts.find((s) => s.stepId === 'single-3xui/add-inbound')?.stdin ?? '';
    expect(add).toMatch(/export WITH_INBOUND_PORT=24680\n/);
    const b64 = /export SECRET_INBOUND_JSON_B64=(\S+)/.exec(add)?.[1] ?? '';
    const inbound = JSON.parse(Buffer.from(b64.replace(/'/g, ''), 'base64').toString('utf8'));
    expect(inbound).toMatchObject({ port: 24680, tag: 'vps-pilot-24680' });
    const hard = h.net.scripts.find((s) => s.stepId === 'single-3xui/xray-hardening')?.stdin ?? '';
    expect(hard).toMatch(/export WITH_INBOUND_PORT=24680\n/);
    expect(probes).toEqual([{ server: '10.0.0.9', port: 24680 }]);
    const link = readFileSync(join(res.outputsDir, 'share-link.txt'), 'utf8').trim();
    expect(link).toContain('@10.0.0.9:24680?');
    expect(link).toContain('#vps-pilot-reality');
  });

  it('realityNode：with.port / with.server 优先；没有端口信息时端口为 NaN（调用方报错）', async () => {
    const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' } });
    const ctx = {
      role: 'main',
      host: { address: '10.0.0.9' },
      state: { inputs: { remark: 'r', realityTarget: 'www.example.com', fingerprint: 'chrome' } },
      secrets: { clientUuid: 'u', realityPublicKey: 'pk', realityShortId: 'sid' },
      roleHosts: {},
    } as never;
    expect(h).toBeTruthy();
    expect(Number.isNaN(realityNode(ctx).port)).toBe(true);
    expect(realityNode(ctx, { inboundPort: '1234' }).port).toBe(1234);
    expect(
      realityNode(ctx, { inboundPort: '1234', port: '5678', server: 'relay.example' }),
    ).toMatchObject({
      port: 5678,
      server: 'relay.example',
    });
    expect(exportNodes(ctx, { inboundPort: '1234' })).toHaveLength(1);
    expect(() => exportNodes(ctx, { inboundPort: '1234', ownEnabled: 'true' })).toThrow(/ownRole/);
  });
});
