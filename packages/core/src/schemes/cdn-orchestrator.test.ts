import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { fakeCloudflare } from '../cloudflare/fake-cloudflare.js';
import { TEST_KEY_1, testKeygen } from '../cloudflare/test-fixtures.js';
import { registerLocalAction } from '../engine/runner.js';
import { makeHarness } from '../engine/test-helpers.js';
import { PlanSchema } from '../plan/types.js';
import { cloudflareSecretKeys } from '../secrets/keys.js';
import { setCdnFetch, setCdnKeygen } from './cdn.js';

// 编排器对 CDN 的特殊处理：续跑时私钥逐行脱敏、cdn-probe 失败不启动 agent。

const TOKEN = 'cf-token-SECRET-0123456789';
const noSsh = { sshKeyLogin: false, disablePassword: false, sshPort: 22, fail2ban: true };

registerLocalAction('client-probe', async () => ({
  status: 'ok',
  facts: {},
  warnings: [],
  log: [],
}));

beforeEach(() => setCdnKeygen(testKeygen));
afterEach(() => {
  setCdnFetch(undefined);
  setCdnKeygen(undefined);
});

const singlePlan = () =>
  PlanSchema.parse({
    schemaVersion: 2,
    name: 'cdn-orch',
    topology: 'single',
    scheme: 'single-3xui',
    hosts: { main: 'solo' },
    systemState: { solo: 'fresh' },
    security: noSsh,
    features: { cdn: true },
    cdn: { domain: 'example.com', subdomain: 'static-1a2b' },
    inputs: { inboundPort: '24680', cdnPort: '2053' },
    options: { agent: false },
  });

async function singleHarness(agent?: () => Promise<null>) {
  const h = await makeHarness({ root: playbooksDir(), hosts: { solo: '10.0.0.9' }, agent });
  await h.vault.set(cloudflareSecretKeys.apiToken, TOKEN);
  h.net.rules['solo/common/probe/system'] = { out: ['::fact::os_family=apt', '::result::ok'] };
  h.net.rules['solo/common/probe/network'] = {
    out: ['::fact::public_ipv4=203.0.113.7', '::result::ok'],
  };
  return h;
}

describe('续跑时的脱敏', () => {
  it('--only 续跑（cdn-prepare 没再执行，私钥是从密钥库加载的）：步骤输出里的私钥单行被脱敏', async () => {
    setCdnFetch(fakeCloudflare().f);
    const h = await singleHarness();
    const first = await h.orch.run(singlePlan());
    expect(first.ok, first.message).toBe(true);
    const keyLine = TEST_KEY_1.split('\n')[1] as string;

    // 第二次只跑 add-cdn-inbound；这一步（假）把私钥的一行打印到了输出里
    h.net.rules['solo/single-3xui/add-cdn-inbound'] = {
      out: [`debug: ${keyLine}`, '::result::ok'],
    };
    const second = await h.orch.run(singlePlan(), { only: 'add-cdn-inbound' });
    expect(second.ok, second.message).toBe(true);
    const log = readFileSync(second.logFile as string, 'utf8');
    expect(log).toContain('debug: {{secret:cdnKey.line');
    expect(log).not.toContain(keyLine);
    // 这一次密钥确实被注入到了脚本里（证明测试走到了“从密钥库加载”的路径）
    const script = h.net.scripts.filter((s) => s.stepId === 'single-3xui/add-cdn-inbound').at(-1);
    expect(script?.stdin).toContain(keyLine);
  });
});

describe('cdn-probe 失败不交给 agent', () => {
  it('E_CDN_PROBE_NET / E_CDN_PROBE_ORIGIN 是需要用户处理的错误（有提示，不启动 agent）', async () => {
    for (const [status, code] of [
      [521, 'E_CDN_PROBE_ORIGIN'],
      [0, 'E_CDN_PROBE_NET'],
    ] as const) {
      let agentCalls = 0;
      const cf = fakeCloudflare({ originStatus: status === 0 ? 404 : status });
      setCdnFetch(
        status === 0
          ? async (u, i) => {
              if (new URL(u).hostname === 'api.cloudflare.com') return cf.f(u, i);
              throw new Error('connect ETIMEDOUT');
            }
          : cf.f,
      );
      const h = await singleHarness(async () => {
        agentCalls++;
        return null;
      });
      const plan = { ...singlePlan(), options: { ...singlePlan().options, agent: true } };
      const res = await h.orch.run(plan);
      expect(res.ok).toBe(false);
      expect(res.failedStep?.key).toBe('single-3xui/cdn-probe');
      expect(res.failure?.error?.code).toBe(code);
      expect(res.userAction).toBeTruthy();
      expect(agentCalls).toBe(0);
    }
  }, 30_000);

  it('local 步骤带 with.exitRole 且不是本角色：失败时不启动 agent；没有 exitRole 的 local 步骤照常交给 agent', async () => {
    // 假 cdn-probe：失败码不在“需要用户处理”清单里，才能区分是不是 exitRole 规则拦住了 agent
    registerLocalAction('cdn-probe', async () => ({
      status: 'failed',
      facts: {},
      warnings: [],
      log: [],
      error: { code: 'E_SOMETHING_ELSE', message: 'boom' },
    }));
    try {
      setCdnFetch(fakeCloudflare().f);
      let relayAgent = 0;
      const h = await makeHarness({
        root: playbooksDir(),
        hosts: { 'h-relay': '10.0.0.1', 'h-landing': '10.0.0.2' },
        agent: async () => {
          relayAgent++;
          return null;
        },
      });
      await h.vault.set(cloudflareSecretKeys.apiToken, TOKEN);
      for (const host of ['h-relay', 'h-landing']) {
        h.net.rules[`${host}/common/probe/system`] = {
          out: ['::fact::os_family=apt', '::result::ok'],
        };
      }
      h.net.rules['h-landing/common/probe/network'] = {
        out: ['::fact::public_ipv4=203.0.113.20', '::result::ok'],
      };
      const plan = PlanSchema.parse({
        schemaVersion: 2,
        name: 'cdn-orch-relay',
        topology: 'relay',
        scheme: 'relay-landing',
        hosts: { relay: 'h-relay', landing: 'h-landing' },
        systemState: { 'h-relay': 'fresh', 'h-landing': 'fresh' },
        security: noSsh,
        features: { cdn: true },
        cdn: { domain: 'example.com', subdomain: 'img-00ff' },
        inputs: { relayPort: '24001', landingPort: '25001', cdnPort: '8443' },
        options: { agent: true },
      });
      const res = await h.orch.run(plan);
      expect(res.ok).toBe(false);
      expect(res.failedStep?.key).toBe('relay-landing/cdn-probe');
      expect(relayAgent).toBe(0);

      // 对照：single 里 cdn-probe 没有 exitRole，agent 工厂会被调用
      let singleAgent = 0;
      const s = await singleHarness(async () => {
        singleAgent++;
        return null;
      });
      const res2 = await s.orch.run({
        ...singlePlan(),
        options: { ...singlePlan().options, agent: true },
      });
      expect(res2.ok).toBe(false);
      expect(singleAgent).toBeGreaterThan(0);
    } finally {
      // 恢复真实动作：其他测试文件各自隔离，这里只防同文件后续用例
      const { cdnProbe } = await import('./cdn.js');
      registerLocalAction('cdn-probe', (ctx, _s, w) => cdnProbe(ctx, w));
    }
  }, 30_000);
});
