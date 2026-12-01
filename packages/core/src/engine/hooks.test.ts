import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PlanSchema } from '../plan/types.js';
import { loadScheme } from '../playbook/loader.js';
import { MemoryMasterKey, Vault } from '../secrets/vault.js';
import { type RunContext, secretsOfRole } from './context.js';
import { ensureSchemeSecrets } from './orchestrator.js';
import { registerSchemeHooks } from './runner.js';
import { addScheme, baseTestRoot, makeHarness } from './test-helpers.js';

// 方案钩子：按步骤来源方案查找，并拿到步骤的 with 参数
const seen: Array<{ role: string; withParams: Record<string, string> }> = [];
const sawByRole: unknown[] = [];
registerSchemeHooks('hk-lib', {
  extraSecrets(ctx, withParams) {
    sawByRole.push(ctx.secretsByRole);
    seen.push({ role: ctx.role, withParams });
    return { fromLib: `port-${withParams.inboundPort ?? 'none'}` };
  },
});
registerSchemeHooks('hk-user', {
  extraSecrets() {
    return { fromUser: 'user-hook' };
  },
});

function hookRoot(): string {
  const root = baseTestRoot();
  addScheme(
    root,
    'hk-lib',
    `id: hk-lib
version: 0.0.1
title: 库方案
hosts: [main]
pipeline:
  - module: tmod/probe
  - step: node
    title: 节点
    script: steps/node.sh
    with:
      inboundPort: "1111"
`,
    ['node'],
  );
  addScheme(
    root,
    'hk-user',
    `id: hk-user
version: 0.0.1
title: 使用方案
hosts: [a, b]
pipeline:
  - stage: s
    on: [a, b]
    modules:
      - module: tmod/probe
    steps:
      - use: hk-lib/node
        with:
          inboundPort: "2222"
      - { step: own, title: 自己, script: steps/own.sh }
`,
    ['own'],
  );
  return root;
}

describe('方案钩子', () => {
  it('use: 的步骤用来源方案的钩子（不是当前方案的），withParams 带入端口；自己的步骤用自己的钩子', async () => {
    seen.length = 0;
    const h = await makeHarness({
      root: hookRoot(),
      hosts: { ha: '10.0.0.1', hb: '10.0.0.2' },
    });
    const plan = PlanSchema.parse({
      schemaVersion: 2,
      name: 'hk',
      topology: 'relay',
      scheme: 'hk-user',
      hosts: { a: 'ha', b: 'hb' },
      systemState: { ha: 'fresh', hb: 'fresh' },
      security: { sshKeyLogin: false, disablePassword: false, sshPort: 22 },
      options: { agent: false },
    });
    const res = await h.orch.run(plan);
    expect(res.ok, res.message).toBe(true);
    // 钩子拿到的是 use 覆盖后的 with 参数（2222），而不是库方案自己的默认（1111）
    expect(seen.map((s) => s.withParams.inboundPort)).toEqual(['2222', '2222']);
    // 传给钩子的上下文拿不到其他角色的密钥（secretsByRole 被去掉）
    expect(sawByRole.every((x) => x === undefined)).toBe(true);
    for (const host of ['ha', 'hb']) {
      const lib = h.net.scripts.find((s) => s.hostId === host && s.stepId === 'hk-lib/node');
      expect(lib?.stdin).toContain('export SECRET_FROM_LIB=port-2222');
      expect(lib?.stdin).not.toContain('SECRET_FROM_USER');
      const own = h.net.scripts.find((s) => s.hostId === host && s.stepId === 'hk-user/own');
      expect(own?.stdin).toContain('export SECRET_FROM_USER=user-hook');
      expect(own?.stdin).not.toContain('SECRET_FROM_LIB');
      // 模块步骤（来源是模块）不调用任何方案钩子
      const probe = h.net.scripts.find((s) => s.hostId === host && s.stepId === 'tmod/probe/probe');
      expect(probe?.stdin).not.toContain('SECRET_FROM_');
    }
  });
});

describe('ensureSchemeSecrets：on 是数组时每个角色各一份', () => {
  function twoRoleScheme() {
    const root = baseTestRoot();
    addScheme(
      root,
      'sec2',
      `id: sec2
version: 0.0.1
title: t
hosts: [relay, landing]
secrets:
  token: { generate: token, length: 16, on: [relay, landing] }
  id: { generate: uuid, on: [relay, landing] }
  priv: { generate: x25519, pair: pub, on: [relay, landing] }
  only: { generate: hex, length: 8, on: landing }
pipeline:
  - stage: s
    on: [relay, landing]
    modules:
      - module: tmod/probe
`,
      [],
    );
    return loadScheme('sec2', root);
  }

  it('同名不同值、各存各的主机键、重复调用保持不变', async () => {
    const vault = new Vault(
      join(mkdtempSync(join(tmpdir(), 'vp-sec-')), 'vault.json'),
      new MemoryMasterKey(),
    );
    const scheme = twoRoleScheme();
    const hosts = { relay: 'h1', landing: 'h2' };
    const a = await ensureSchemeSecrets(vault, scheme, hosts);
    expect(Object.keys(a.relay ?? {}).sort()).toEqual(['id', 'priv', 'pub', 'token']);
    expect(Object.keys(a.landing ?? {}).sort()).toEqual(['id', 'only', 'priv', 'pub', 'token']);
    for (const name of ['token', 'id', 'priv', 'pub']) {
      expect(a.relay?.[name]).toBeTruthy();
      expect(a.relay?.[name]).not.toBe(a.landing?.[name]);
    }
    const keys = await vault.list();
    for (const n of ['token', 'id', 'priv', 'pub']) {
      expect(keys).toContain(`deploy/h1/sec2/${n}`);
      expect(keys).toContain(`deploy/h2/sec2/${n}`);
    }
    expect(keys).toContain('deploy/h2/sec2/only');
    expect(keys).not.toContain('deploy/h1/sec2/only');
    // 再次调用：值不变（含 x25519 的公钥）
    const b = await ensureSchemeSecrets(vault, scheme, hosts);
    expect(b).toEqual(a);
  });
});

describe('secretsOfRole', () => {
  const ctx = {
    role: 'relay',
    secrets: { k: 'mine' },
    secretsByRole: { relay: { k: 'mine' }, landing: { k: 'theirs' } },
  } as unknown as RunContext;

  it('本角色取 ctx.secrets，其他角色取 secretsByRole；找不到时抛错而不是退回本角色', () => {
    expect(secretsOfRole(ctx, 'relay').k).toBe('mine');
    expect(secretsOfRole(ctx, 'landing').k).toBe('theirs');
    expect(() => secretsOfRole(ctx, 'nope')).toThrow(/nope/);
    expect(() =>
      secretsOfRole({ ...ctx, secretsByRole: undefined } as RunContext, 'landing'),
    ).toThrow(/landing/);
  });
});
