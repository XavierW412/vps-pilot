import { describe, expect, it } from 'vitest';
import { migrateState } from './deployments.js';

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
