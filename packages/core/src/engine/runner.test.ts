import { describe, expect, it } from 'vitest';
import type { ResolvedStep } from '../playbook/types.js';
import type { RunContext } from './context.js';
import { resolveWith } from './runner.js';

describe('runner.resolveWith 模板上下文', () => {
  it('roles 取自 roleHosts：多出口展开角色 landing:<id> 的 ${facts.landing:<id>.x} 能正确识别', () => {
    const ctx = {
      role: 'relay',
      host: { id: 'h-relay', address: '10.0.0.1', sshPort: 22, username: 'root' },
      roleHosts: {
        relay: { id: 'h-relay', address: '10.0.0.1', sshPort: 22, username: 'root' },
        'landing:rack': { id: 'h-rack', address: '10.0.0.2', sshPort: 22, username: 'root' },
      },
      scheme: {
        def: { id: 'relay-landing', hosts: ['relay', 'landing'] },
        lock: {},
      },
      state: {
        inputs: {},
        facts: {
          relay: { public_ipv4: '10.0.0.1' },
          'landing:rack': { public_ipv4: '203.0.113.20', cdn_hostname: 'cdn.example.com' },
        },
      },
      facts: { public_ipv4: '10.0.0.1' },
      security: {},
      features: {},
    } as unknown as RunContext;

    const step = {
      key: 'relay-landing/test',
      withRaw: {
        rackIp: '${facts.landing:rack.public_ipv4}',
        rackCdn: '${facts.landing:rack.cdn_hostname}',
        rackMissing: '${facts.landing:rack.not_set?}',
      },
    } as unknown as ResolvedStep;

    expect(resolveWith(ctx, step)).toEqual({
      rackIp: '203.0.113.20',
      rackCdn: 'cdn.example.com',
      rackMissing: '',
    });
  });
});
