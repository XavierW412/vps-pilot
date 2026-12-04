import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playbooksDir } from '../app.js';
import { loadScheme } from './loader.js';
import { resolveTemplate } from './template.js';

/** 用真实目录拼出临时剧本根（符号链接只读部分，relay-landing 复制后启用草案）。 */
function tempRoot(): string {
  const real = playbooksDir();
  const root = mkdtempSync(join(tmpdir(), 'vp-stage-'));
  for (const n of ['common', 'lib', 'versions.lock.yaml'])
    symlinkSync(join(real, n), join(root, n));
  mkdirSync(join(root, 'schemes'));
  symlinkSync(join(real, 'schemes', 'single-3xui'), join(root, 'schemes', 'single-3xui'));
  return root;
}

/** 写一个最小方案；steps 脚本用 single-3xui 里已有的，不需要真实存在于本方案。 */
function schemeRoot(yaml: string): string {
  const root = tempRoot();
  const dir = join(root, 'schemes', 'demo');
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, 'steps', 'a.sh'), '#!/usr/bin/env bash\n');
  writeFileSync(join(dir, 'scheme.yaml'), yaml);
  return root;
}

const head = (hosts: string, secrets = '') => `id: demo
version: 0.0.1
title: t
hosts: ${hosts}
${secrets}
pipeline:
`;

describe('旧写法', () => {
  it('single-3xui 解析为一个 main stage', () => {
    const s = loadScheme('single-3xui');
    expect(s.stages).toHaveLength(1);
    expect(s.stages[0]?.id).toBe('main');
    expect(s.stages[0]?.on).toEqual(['main']);
    expect(s.stages[0]?.steps).toEqual(s.steps);
    expect(s.steps).toHaveLength(43);
  });
});

describe('relay-landing 正式方案', () => {
  const s = loadScheme('relay-landing');

  it('解析为 7 个 stage，on 正确', () => {
    expect(s.stages.map((x) => [x.id, x.on])).toEqual([
      ['prepare', ['relay', 'landing']],
      ['landing', ['landing']],
      ['relay-own', ['relay']],
      ['relay', ['relay']],
      ['lockdown', ['landing']],
      ['finish-probe', 'local'],
      ['finish', 'local'],
    ]);
    expect(s.stages[2]?.whenRaw).toBe('${features.relayOwnNode}');
    expect(s.stages[4]?.whenRaw).toBeUndefined();
    expect(s.steps).toEqual(s.stages.flatMap((x) => x.steps));
  });

  it('多出口：relay / finish-probe 阶段对每个出口各跑一次', () => {
    expect(s.stages[3]?.forEach).toBe('landing');
    expect(s.stages[5]?.forEach).toBe('landing');
    // 中转转发与探测的参数按出口取（${exit.*}）
    const fwd = s.stages[3]?.steps.find((x) => x.key === 'relay-landing/relay-forward');
    expect(fwd?.withRaw?.listenPort).toBe('${exit.relayPort}');
    expect(fwd?.withRaw?.landingAddress).toBe('${exit.address}');
    const probe = s.stages[5]?.steps.find((x) => x.key.endsWith('/client-probe'));
    expect(probe?.withRaw?.port).toBe('${exit.relayPort}');
    expect(probe?.withRaw?.exitRole).toBe('${exit.role}');
  });

  it('use 展开：key、脚本路径、with 合并、origin（落地机与中转自有节点各用自己的端口）', () => {
    const land = s.stages[1]?.steps.find((x) => x.key === 'single-3xui/add-inbound');
    expect(land).toBeDefined();
    expect(
      land?.scriptFile?.endsWith(join('schemes', 'single-3xui', 'steps', 'add-inbound.sh')),
    ).toBe(true);
    expect(land?.withRaw).toEqual({
      inboundPort: '${inputs.landingPort}',
      ipv6: '${features.ipv6}',
    });
    expect(land?.origin.id).toBe('single-3xui');
    const own = s.stages[2]?.steps.find((x) => x.key === 'single-3xui/add-inbound');
    expect(own?.withRaw).toEqual({
      inboundPort: '${inputs.relayOwnPort}',
      ipv6: '${features.ipv6}',
    });
    const hard = s.stages[1]?.steps.find((x) => x.key === 'single-3xui/xray-hardening');
    expect(hard?.withRaw).toEqual({ inboundPort: '${inputs.landingPort}' });
    const lock = s.stages[1]?.steps.find((x) => x.key === 'single-3xui/install-3xui');
    expect(lock?.withRaw.version).toBe('${lock.components.3x-ui.version}');
  });

  it('exit-fingerprint 只在落地机与（relayOwnNode 时的）中转自有节点阶段，prepare 里没有', () => {
    const keys = (i: number) => s.stages[i]?.steps.map((x) => x.key) ?? [];
    expect(keys(0)).not.toContain('common/exit-fingerprint/apply');
    expect(keys(1)[0]).toBe('common/exit-fingerprint/apply');
    expect(keys(2)[0]).toBe('common/exit-fingerprint/apply');
    expect(keys(3)).toEqual(['relay-landing/relay-forward']);
  });

  it('prepare 的模块顺序与 single-3xui 的安全模块一致，条件相同', () => {
    const single = loadScheme('single-3xui');
    const pick = (steps: Array<{ key: string; whenRaw?: string }>) =>
      steps
        .filter((x) => /^common\/(security|ssh-key|sshd-harden|ssh-port)\//.test(x.key))
        .map((x) => [x.key, x.whenRaw]);
    expect(pick(s.stages[0]?.steps ?? [])).toEqual(pick(single.steps));
  });

  it('secrets：关键密钥每个角色各一份（on 是数组）', () => {
    expect(s.def.secrets.panelPassword).toMatchObject({ on: ['relay', 'landing'] });
    expect(s.def.secrets.realityPrivateKey).toMatchObject({ on: ['relay', 'landing'] });
  });

  it('密钥 on 数组：重复或不存在的角色报错', () => {
    const base = (on: string) =>
      schemeRoot(`${head('[a, b]', `secrets:\n  k: { generate: uuid, on: ${on} }`)}  - stage: x
    on: a
    steps: [{ step: s, script: steps/a.sh, title: t }]
`);
    expect(() => loadScheme('demo', base('[a, a]'))).toThrow(/重复/);
    expect(() => loadScheme('demo', base('[a, zzz]'))).toThrow(/zzz/);
    expect(loadScheme('demo', base('[a, b]')).def.secrets.k).toMatchObject({ on: ['a', 'b'] });
  });
});

describe('stage 校验', () => {
  const simple = (extra: string) =>
    `${head('[a, b]', 'secrets:\n  k: { generate: uuid, on: a }')}${extra}`;

  it('混用旧写法与 stage 报错', () => {
    const root = schemeRoot(
      simple(`  - module: common/probe
  - stage: x
    on: a
    steps: [{ step: s, script: steps/a.sh, title: t }]
`),
    );
    expect(() => loadScheme('demo', root)).toThrow(/混用/);
  });

  it('on 引用不存在的角色报错', () => {
    const root = schemeRoot(
      simple(`  - stage: x
    on: [a, zzz]
    steps: [{ step: s, script: steps/a.sh, title: t }]
`),
    );
    expect(() => loadScheme('demo', root)).toThrow(/zzz/);
  });

  it('on: local 里放远程步骤报错', () => {
    const root = schemeRoot(
      simple(`  - stage: x
    on: local
    steps: [{ step: s, script: steps/a.sh, title: t }]
`),
    );
    expect(() => loadScheme('demo', root)).toThrow(/只能放本地步骤/);
  });

  it('多角色方案的 secret 缺 on 报错', () => {
    const root = schemeRoot(`${head('[a, b]', 'secrets:\n  k: { generate: uuid }')}  - stage: x
    on: a
    steps: [{ step: s, script: steps/a.sh, title: t }]
`);
    expect(() => loadScheme('demo', root)).toThrow(/必须写 on/);
  });

  it('secret 的 on 角色不合法报错', () => {
    const root =
      schemeRoot(`${head('[a, b]', 'secrets:\n  k: { generate: uuid, on: q }')}  - stage: x
    on: a
    steps: [{ step: s, script: steps/a.sh, title: t }]
`);
    expect(() => loadScheme('demo', root)).toThrow(/不存在的角色/);
  });

  it('use 找不到步骤报错', () => {
    const root = schemeRoot(
      simple(`  - stage: x
    on: a
    steps: [{ use: single-3xui/nope }]
`),
    );
    expect(() => loadScheme('demo', root)).toThrow(/找不到步骤/);
  });

  it('stage 必须有 modules 或 steps', () => {
    const root = schemeRoot(simple('  - stage: x\n    on: a\n'));
    expect(() => loadScheme('demo', root)).toThrow();
  });

  it('同 stage 内 key 重复报错；不同 stage 且 on 有交集报错；无交集允许', () => {
    const step = '{ step: s, script: steps/a.sh, title: t }';
    const dupInStage = schemeRoot(
      simple(`  - stage: x\n    on: a\n    steps: [${step}, ${step}]\n`),
    );
    expect(() => loadScheme('demo', dupInStage)).toThrow(/步骤重复/);

    const overlap = schemeRoot(
      simple(
        `  - stage: x\n    on: [a, b]\n    steps: [${step}]\n  - stage: y\n    on: b\n    steps: [${step}]\n`,
      ),
    );
    expect(() => loadScheme('demo', overlap)).toThrow(/同一主机/);

    const disjoint = schemeRoot(
      simple(
        `  - stage: x\n    on: a\n    steps: [${step}]\n  - stage: y\n    on: b\n    steps: [${step}]\n`,
      ),
    );
    expect(loadScheme('demo', disjoint).stages).toHaveLength(2);
  });

  it('use 的 with 本处优先、when 本处优先', () => {
    const root = schemeRoot(
      simple(`  - stage: x
    on: a
    steps:
      - use: single-3xui/add-inbound
        with: { inboundPort: "8443" }
        when: \${inputs.go}
`),
    );
    const step = loadScheme('demo', root).steps[0];
    expect(step?.withRaw.inboundPort).toBe('8443');
    expect(step?.whenRaw).toBe('${inputs.go}');
  });

  it('modules 在 steps 之前', () => {
    const root = schemeRoot(
      simple(`  - stage: x
    on: a
    steps: [{ step: s, script: steps/a.sh, title: t }]
    modules: [{ module: common/security }]
`),
    );
    const keys = loadScheme('demo', root).steps.map((s) => s.key);
    expect(keys[0]).toBe('common/security/fail2ban');
    expect(keys.at(-1)).toBe('demo/s');
  });
});

describe('角色名与 use 严格性', () => {
  const stg = '  - stage: x\n    on: a\n    steps: [{ step: s, script: steps/a.sh, title: t }]\n';
  it('角色名必须 kebab、不能是 local、不能重复', () => {
    expect(() => loadScheme('demo', schemeRoot(head('[Bad_Role]') + stg))).toThrow();
    expect(() => loadScheme('demo', schemeRoot(head('[local]') + stg))).toThrow(/保留名/);
    expect(() => loadScheme('demo', schemeRoot(head('[a, a]') + stg))).toThrow(/不能重复/);
  });

  it('on 列表不能重复', () => {
    const root = schemeRoot(
      `${head('[a, b]', 'secrets:\n  k: { generate: uuid, on: a }')}  - stage: x\n    on: [a, a]\n    steps: [{ step: s, script: steps/a.sh, title: t }]\n`,
    );
    expect(() => loadScheme('demo', root)).toThrow(/重复/);
  });

  it('use 里写 title 等多余字段报错', () => {
    const root = schemeRoot(
      `${head('[a]')}  - stage: x\n    on: a\n    steps: [{ use: single-3xui/add-inbound, risk: safe }]\n`,
    );
    expect(() => loadScheme('demo', root)).toThrow();
  });
});

describe('模板新作用域', () => {
  const ctx = {
    inputs: {},
    facts: { a: 'mine', 'x.y': 'dotted', same: 'cur' },
    lock: {},
    host: { id: 'h1', address: '1.2.3.4' },
    hosts: { landing: { address: '5.6.7.8' } },
    roleFacts: { landing: { public_ipv4: '9.9.9.9', same: 'land' } },
    security: { sshPort: '2222', sshPortChanged: 'true' },
  };

  it('host / hosts / security', () => {
    expect(resolveTemplate('${host.address}', ctx)).toBe('1.2.3.4');
    expect(resolveTemplate('${hosts.landing.address}', ctx)).toBe('5.6.7.8');
    expect(resolveTemplate('${security.sshPort}:${security.sshPortChanged}', ctx)).toBe(
      '2222:true',
    );
  });

  it('facts 角色歧义规则', () => {
    expect(resolveTemplate('${facts.landing.public_ipv4}', ctx)).toBe('9.9.9.9');
    expect(resolveTemplate('${facts.x.y}', ctx)).toBe('dotted');
    expect(resolveTemplate('${facts.a}', ctx)).toBe('mine');
  });

  it('提供 roles 时按静态角色判断', () => {
    const c = { ...ctx, roles: ['landing', 'relay'] };
    expect(resolveTemplate('${facts.landing.public_ipv4}', c)).toBe('9.9.9.9');
    expect(() => resolveTemplate('${facts.relay.public_ipv4}', c)).toThrow(
      '角色 relay 还没有事实 public_ipv4',
    );
    expect(resolveTemplate('${facts.x.y}', c)).toBe('dotted');
  });

  it('缺少上下文或值时报错', () => {
    const bare = { inputs: {}, facts: {}, lock: {} };
    expect(() => resolveTemplate('${host.address}', bare)).toThrow(/没有值/);
    expect(() => resolveTemplate('${hosts.landing.address}', bare)).toThrow(/没有值/);
    expect(() => resolveTemplate('${security.firewall}', bare)).toThrow(/没有值/);
    expect(() => resolveTemplate('${hosts.nope.address}', ctx)).toThrow(/没有值/);
    expect(() => resolveTemplate('${facts.landing.missing}', ctx)).toThrow(/没有值/);
    expect(() => resolveTemplate('${hosts.landing}', ctx)).toThrow(/没有值/);
  });
});

describe('模板：可缺省的事实（末尾 ?）', () => {
  const base = {
    inputs: {},
    facts: { mine: 'x' },
    lock: {},
    roles: ['relay', 'landing'],
    roleFacts: { relay: { a: '1' }, landing: {} },
  };

  it('事实存在时取值；缺失时取空串；不写 ? 时缺失仍然报错', () => {
    expect(resolveTemplate('${facts.relay.a?}', base)).toBe('1');
    expect(resolveTemplate('[${facts.relay.nope?}]', base)).toBe('[]');
    expect(resolveTemplate('[${facts.landing.nope?}]', base)).toBe('[]');
    expect(resolveTemplate('[${facts.nope?}]', base)).toBe('[]');
    expect(resolveTemplate('${facts.mine?}', base)).toBe('x');
    expect(() => resolveTemplate('${facts.relay.nope}', base)).toThrow(/还没有事实/);
    expect(() => resolveTemplate('${facts.nope}', base)).toThrow(/没有值/);
  });
});
