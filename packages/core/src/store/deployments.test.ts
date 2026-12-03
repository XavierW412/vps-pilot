import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LEGACY_SECURITY } from '../plan/types.js';
import { type DeploymentState, DeploymentStore, migrateState } from './deployments.js';

describe('migrateState', () => {
  it('v1 迁移：security 是老部署的实际状态（端口 22，没有改过）', () => {
    const migrated = migrateState({
      version: 1,
      hostId: 'h1',
      schemeId: 'single-3xui',
      schemeVersion: '0.1.0',
      inputs: {},
      facts: {},
      steps: {},
      secretNames: [],
      startedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    } as never);
    expect(migrated.version).toBe(2);
    expect(migrated.security.sshPort).toBe(22);
  });
});

describe('resetHostInPlans', () => {
  it('多出口：单独 reset 一台落地机时，同步清理中转机上对应该落地机的 forEach 步骤，不影响其他落地机', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vp-dep-reset-'));
    const store = new DeploymentStore(dir);
    const ok = { status: 'ok' as const, at: '2026-01-01T00:00:00Z' };
    const st: DeploymentState = {
      version: 2,
      planName: 'multi-plan',
      schemeId: 'relay-landing',
      schemeVersion: '0.6.0',
      hosts: {
        relay: 'h-relay',
        'landing:rack': 'h-rack',
        'landing:rack2': 'h-rack2',
      },
      inputs: { landingPort: '25001' },
      security: { ...LEGACY_SECURITY },
      facts: {
        relay: { public_ipv4: '10.0.0.1' },
        'landing:rack': { public_ipv4: '10.0.0.2' },
        'landing:rack2': { public_ipv4: '10.0.0.3' },
      },
      steps: {
        'relay:common/probe/system': ok,
        'landing:rack:single-3xui/install-3xui': ok,
        'landing:rack2:single-3xui/install-3xui': ok,
        'relay:landing:rack:relay-landing/relay-forward': ok,
        'relay:landing:rack:relay-landing/client-probe': ok,
        'relay:landing:rack2:relay-landing/relay-forward': ok,
        'relay:landing:rack2:relay-landing/client-probe': ok,
      },
      secretNames: [],
      startedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      completedAt: '2026-01-01T00:01:00Z',
    };
    store.save(st);

    store.resetHostInPlans('h-rack');

    const after = store.load({ planName: 'multi-plan' });
    expect(after).not.toBeNull();
    expect(after?.completedAt).toBeUndefined();
    expect(after?.facts['landing:rack']).toEqual({});
    expect(after?.facts['landing:rack2']).toEqual({ public_ipv4: '10.0.0.3' });
    // 被 reset 的落地机自身步骤与对应 forEach 步骤都被清除
    expect(after?.steps['landing:rack:single-3xui/install-3xui']).toBeUndefined();
    expect(after?.steps['relay:landing:rack:relay-landing/relay-forward']).toBeUndefined();
    expect(after?.steps['relay:landing:rack:relay-landing/client-probe']).toBeUndefined();
    // 中转机通用步骤与另一台落地机（含相似前缀 landing:rack2）的步骤均保留
    expect(after?.steps['relay:common/probe/system']?.status).toBe('ok');
    expect(after?.steps['landing:rack2:single-3xui/install-3xui']?.status).toBe('ok');
    expect(after?.steps['relay:landing:rack2:relay-landing/relay-forward']?.status).toBe('ok');
    expect(after?.steps['relay:landing:rack2:relay-landing/client-probe']?.status).toBe('ok');
  });
});
