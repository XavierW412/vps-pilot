import { subscriptionDeviceTokenKey } from '../secrets/keys.js';
import type { Redactor } from '../secrets/redact.js';
import type { Vault } from '../secrets/vault.js';
import { type SubscriptionDeviceRecord, SubscriptionStore } from './store.js';

/**
 * 把订阅设备的明文 Token 登记进脱敏器：裸 Token（不带 URL 的 64 位 hex）
 * 也不会进日志 / 错题本 / 上报载荷。
 * 这些 Token 只用于脱敏，绝不进入给 agent 的 revealer（isRevealable 已禁止还原）。
 */
export async function registerDeviceTokens(
  redactor: Redactor,
  vault: Pick<Vault, 'get'>,
  devices: SubscriptionDeviceRecord[],
): Promise<void> {
  for (const d of devices) {
    const token = await vault.get(subscriptionDeviceTokenKey(d.id));
    if (token) redactor.add(`subscription.${d.id}`, token);
  }
}

/**
 * 从本地的订阅配置里读取设备并登记 Token（编排器启动时调用）。
 * 没有初始化过订阅时静默跳过。
 */
export async function registerSubscriptionTokens(
  redactor: Redactor,
  vault: Pick<Vault, 'get'>,
  dataDir: string,
): Promise<void> {
  const cfg = new SubscriptionStore(dataDir).load();
  if (!cfg?.devices.length) return;
  await registerDeviceTokens(redactor, vault, cfg.devices);
}
