import { cloudflareSecretKeys } from '@vps-pilot/core';
import { describe, expect, it } from 'vitest';
import { ensureCloudflareToken } from './cloudflare.js';

function fakeVault(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return {
    data,
    get: async (k: string) => data[k],
    set: async (k: string, v: string) => {
      data[k] = v;
    },
  };
}

describe('ensureCloudflareToken', () => {
  it('没有 Token 时提示所需权限、询问并保存；日志不含 Token', async () => {
    const vault = fakeVault();
    const logs: string[] = [];
    const saved = await ensureCloudflareToken(
      vault,
      async () => 'cf-secret-token-123',
      (m) => logs.push(m),
    );
    expect(saved).toBe(true);
    expect(vault.data[cloudflareSecretKeys.apiToken]).toBe('cf-secret-token-123');
    const text = logs.join('\n');
    for (const perm of [
      'Zone:Read',
      'DNS:Edit',
      'SSL and Certificates:Edit',
      'Zone Settings:Read',
    ]) {
      expect(text).toContain(perm);
    }
    expect(text).not.toContain('cf-secret-token-123');
  });

  it('已有 Token 时不再询问', async () => {
    const vault = fakeVault({ [cloudflareSecretKeys.apiToken]: 'existing' });
    let asked = false;
    const saved = await ensureCloudflareToken(
      vault,
      async () => {
        asked = true;
        return 'x';
      },
      () => {},
    );
    expect(saved).toBe(false);
    expect(asked).toBe(false);
  });
});
