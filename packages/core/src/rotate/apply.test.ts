import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadScheme } from '../playbook/loader.js';
import { MemoryMasterKey, Vault } from '../secrets/vault.js';
import { deploySecretKey } from '../store/deployments.js';
import { applyRotation, type RotationRunner } from './apply.js';
import { planRotation } from './rotate.js';

const scheme = loadScheme('single-3xui');
const schemeId = scheme.def.id;

async function makeVault(): Promise<Vault> {
  const dir = mkdtempSync(join(tmpdir(), 'vp-rotate-'));
  return new Vault(join(dir, 'vault.json'), new MemoryMasterKey());
}

const steps = {
  'main:single-3xui/add-inbound': { status: 'ok' },
  'main:single-3xui/add-hysteria2': { status: 'ok' },
  'main:single-3xui/panel-lockdown': { status: 'ok' },
};

function actions(kinds: Array<'reality' | 'hy2' | 'panel'>) {
  return planRotation({
    roles: ['main'],
    hosts: { main: 'h1' },
    steps,
    kinds,
  });
}

describe('applyRotation', () => {
  it('成功：新凭据写进密钥库，旧值登记给脱敏器', async () => {
    const vault = await makeVault();
    await vault.set(deploySecretKey('h1', schemeId, 'clientUuid'), 'old-uuid');
    await vault.set(deploySecretKey('h1', schemeId, 'hy2Password'), 'old-hy2-pw');
    const ran: string[] = [];
    const runner: RotationRunner = {
      run: async (selector) => {
        ran.push(selector);
        return { ok: true };
      },
    };
    const result = await applyRotation({
      vault,
      scheme,
      actions: actions(['reality', 'hy2']),
      runner,
    });
    expect(result.ok).toBe(true);
    expect(ran).toEqual(['main:add-inbound', 'main:add-hysteria2']);
    const uuid = await vault.get(deploySecretKey('h1', schemeId, 'clientUuid'));
    expect(uuid).toBeTruthy();
    expect(uuid).not.toBe('old-uuid');
    // 旧值登记进脱敏器（日志里出现旧值时也会打码）
    expect(result.extraSecrets['old.main.clientUuid']).toBe('old-uuid');
    expect(result.extraSecrets['old.main.hy2Password']).toBe('old-hy2-pw');
  });

  it('失败：只回滚失败那一步的凭据，之前成功的保持新值', async () => {
    const vault = await makeVault();
    await vault.set(deploySecretKey('h1', schemeId, 'clientUuid'), 'old-uuid');
    await vault.set(deploySecretKey('h1', schemeId, 'hy2Password'), 'old-hy2-pw');
    const runner: RotationRunner = {
      run: async (selector) =>
        selector === 'main:add-hysteria2' ? { ok: false, message: '步骤失败' } : { ok: true },
    };
    const result = await applyRotation({
      vault,
      scheme,
      actions: actions(['reality', 'hy2']),
      runner,
    });
    expect(result.ok).toBe(false);
    expect(result.failed?.kind).toBe('hy2');
    expect(result.message).toBe('步骤失败');
    // 成功那一步：本地是新值
    expect(await vault.get(deploySecretKey('h1', schemeId, 'clientUuid'))).not.toBe('old-uuid');
    // 失败那一步：远端没换，本地回滚成旧值
    expect(await vault.get(deploySecretKey('h1', schemeId, 'hy2Password'))).toBe('old-hy2-pw');
  });

  it('失败回滚覆盖配对的公钥（不只是私钥）', async () => {
    const vault = await makeVault();
    await vault.set(deploySecretKey('h1', schemeId, 'realityPrivateKey'), 'old-priv');
    await vault.set(deploySecretKey('h1', schemeId, 'realityPublicKey'), 'old-pub');
    const runner: RotationRunner = { run: async () => ({ ok: false, message: '失败' }) };
    const result = await applyRotation({
      vault,
      scheme,
      actions: actions(['reality']),
      runner,
    });
    expect(result.ok).toBe(false);
    expect(await vault.get(deploySecretKey('h1', schemeId, 'realityPrivateKey'))).toBe('old-priv');
    expect(await vault.get(deploySecretKey('h1', schemeId, 'realityPublicKey'))).toBe('old-pub');
  });

  it('重跑后状态为 satisfied 的步骤也算已启用（可以轮换）', async () => {
    const vault = await makeVault();
    const runner: RotationRunner = { run: async () => ({ ok: true }) };
    const result = await applyRotation({
      vault,
      scheme,
      actions: planRotation({
        roles: ['main'],
        hosts: { main: 'h1' },
        steps: { 'main:single-3xui/add-inbound': { status: 'satisfied' } },
        kinds: ['reality'],
      }),
      runner,
    });
    expect(result.ok).toBe(true);
    expect(result.done).toHaveLength(1);
  });

  it('步骤参数会传给执行器（面板强制重置）', async () => {
    const vault = await makeVault();
    const seen: Array<Record<string, Record<string, string>> | undefined> = [];
    const runner: RotationRunner = {
      run: async (_selector, opts) => {
        seen.push(opts.stepParams);
        return { ok: true };
      },
    };
    await applyRotation({
      vault,
      scheme,
      actions: actions(['panel']),
      runner,
      stepParams: { 'panel-lockdown': { forceCredentialReset: 'true' } },
    });
    expect(seen[0]).toEqual({ 'panel-lockdown': { forceCredentialReset: 'true' } });
  });
});
