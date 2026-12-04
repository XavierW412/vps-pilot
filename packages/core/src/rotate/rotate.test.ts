import { describe, expect, it } from 'vitest';
import { loadScheme } from '../playbook/loader.js';
import {
  enabledKindsFor,
  generateSecretValues,
  parseRotateKinds,
  planRotation,
  roleOfStepKey,
  roleStepStatus,
} from './rotate.js';

const steps = {
  'main:single-3xui/add-inbound': { status: 'ok' },
  'main:single-3xui/add-hysteria2': { status: 'ok' },
  'main:single-3xui/add-cdn-inbound': { status: 'skipped' },
  'main:single-3xui/panel-lockdown': { status: 'ok' },
  'relay:single-3xui/panel-lockdown': { status: 'ok' },
  'landing:lisa:single-3xui/add-inbound': { status: 'ok' },
  'landing:lisa:single-3xui/add-hysteria2': { status: 'ok' },
  'landing:lisa:single-3xui/add-cdn-inbound': { status: 'ok' },
  'landing:lisa:single-3xui/panel-lockdown': { status: 'ok' },
};

describe('roleOfStepKey / roleStepStatus', () => {
  it('角色名带冒号时按最长的已知角色匹配', () => {
    const roles = ['relay', 'landing:lisa'];
    expect(roleOfStepKey('landing:lisa:single-3xui/add-inbound', roles)).toBe('landing:lisa');
    expect(roleOfStepKey('relay:single-3xui/panel-lockdown', roles)).toBe('relay');
    expect(roleOfStepKey('other:single-3xui/add-inbound', roles)).toBeUndefined();
  });

  it('步骤 id 精确匹配：add-inbound 不匹配 add-cdn-inbound', () => {
    const roles = ['main'];
    expect(roleStepStatus(steps, roles, 'main', 'add-inbound')).toBe('ok');
    expect(roleStepStatus(steps, roles, 'main', 'add-cdn-inbound')).toBe('skipped');
  });
});

describe('enabledKindsFor', () => {
  it('只算跑成功（ok）的凭据：skipped 的 CDN 不算启用', () => {
    expect(enabledKindsFor(steps, ['main'], 'main')).toEqual(['reality', 'hy2', 'panel']);
  });

  it('重跑后状态是 satisfied（检查通过、跳过执行）也算已启用', () => {
    expect(
      enabledKindsFor(
        { 'main:single-3xui/add-inbound': { status: 'satisfied' } },
        ['main'],
        'main',
      ),
    ).toEqual(['reality']);
  });

  it('多出口方案里每个落地机各算各的', () => {
    const roles = ['relay', 'landing:lisa'];
    expect(enabledKindsFor(steps, roles, 'landing:lisa')).toEqual([
      'reality',
      'hy2',
      'cdn',
      'panel',
    ]);
    // 中转机只有面板（没开 relayOwnNode，没有节点入站）
    expect(enabledKindsFor(steps, roles, 'relay')).toEqual(['panel']);
  });
});

describe('planRotation', () => {
  it('只轮换启用过的凭据，并带上角色、主机与步骤', () => {
    const actions = planRotation({
      roles: ['main'],
      hosts: { main: 'h1' },
      steps,
      kinds: ['reality', 'hy2', 'cdn'],
    });
    expect(actions).toEqual([
      {
        role: 'main',
        hostId: 'h1',
        kind: 'reality',
        stepId: 'add-inbound',
        secretNames: ['clientUuid', 'realityPrivateKey', 'realityShortId'],
      },
      {
        role: 'main',
        hostId: 'h1',
        kind: 'hy2',
        stepId: 'add-hysteria2',
        secretNames: ['hy2Password'],
      },
    ]);
  });

  it('指定 --only panel 时只轮换面板凭据', () => {
    const actions = planRotation({
      roles: ['main'],
      hosts: { main: 'h1' },
      steps,
      kinds: ['panel'],
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]?.stepId).toBe('panel-lockdown');
    expect(actions[0]?.secretNames).toEqual(['panelPassword']);
  });

  it('中转 + 落地：落地机与中转机自有节点各轮各的', () => {
    const roles = ['relay', 'landing:lisa'];
    const actions = planRotation({
      roles,
      hosts: { relay: 'h-relay', 'landing:lisa': 'h-lisa' },
      steps: {
        ...steps,
        'relay:single-3xui/add-inbound': { status: 'ok' },
        'relay:single-3xui/add-hysteria2': { status: 'ok' },
      },
      kinds: ['reality'],
    });
    expect(actions.map((a) => `${a.role}:${a.hostId}`)).toEqual([
      'relay:h-relay',
      'landing:lisa:h-lisa',
    ]);
  });
});

describe('generateSecretValues', () => {
  const scheme = loadScheme('single-3xui');

  it('按方案里的定义生成：UUID、hex、token，x25519 私钥连公钥一起产出', () => {
    const values = generateSecretValues(scheme.def.secrets, [
      'clientUuid',
      'realityPrivateKey',
      'realityShortId',
    ]);
    expect(values.clientUuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(values.realityShortId).toMatch(/^[0-9a-f]+$/);
    expect(values.realityPrivateKey).toBeTruthy();
    // 公钥是私钥的配对项，自动一起生成
    expect(values.realityPublicKey).toBeTruthy();
    expect(values.realityPrivateKey).not.toBe(values.realityPublicKey);
  });

  it('每次生成的值都不一样', () => {
    const a = generateSecretValues(scheme.def.secrets, ['hy2Password']);
    const b = generateSecretValues(scheme.def.secrets, ['hy2Password']);
    expect(a.hy2Password).not.toBe(b.hy2Password);
    expect(a.hy2Password).toHaveLength(32);
  });

  it('方案里没有的密钥直接报错（不静默跳过）', () => {
    expect(() => generateSecretValues(scheme.def.secrets, ['notExist'])).toThrow(/没有密钥/);
  });

  it('external 类型的密钥（证书等）不能自动轮换', () => {
    expect(() => generateSecretValues(scheme.def.secrets, ['cdnCert'])).toThrow(/不能自动轮换/);
  });
});

describe('parseRotateKinds', () => {
  it('解析逗号分隔的种类', () => {
    expect(parseRotateKinds('reality,hy2')).toEqual(['reality', 'hy2']);
    expect(parseRotateKinds(' panel ')).toEqual(['panel']);
  });

  it('未知种类报错', () => {
    expect(() => parseRotateKinds('reality,foo')).toThrow(/foo/);
    expect(() => parseRotateKinds('')).toThrow();
  });
});
