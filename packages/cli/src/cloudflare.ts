import * as p from '@clack/prompts';
import {
  CLOUDFLARE_SUBSCRIPTION_PERMISSIONS,
  CLOUDFLARE_TOKEN_PERMISSIONS,
  cloudflareSecretKeys,
  type Vault,
} from '@vps-pilot/core';
import { askPassword } from './prompts.js';

export interface EnsureCloudflareTokenOptions {
  /** 这次操作为什么要 Token（给用户看的说明） */
  purpose?: string;
  /** 需要给 Token 的权限（默认是 CDN 备用入口那一套） */
  permissions?: string[];
}

/**
 * 需要 Cloudflare API Token 时：密钥库里没有就让用户在本机输入并保存。
 * Token 只存本机密钥库：不发到聊天里、不进日志（编排器会把它登记进脱敏器）。
 * 返回 true 表示这次新保存了 Token。
 */
export async function ensureCloudflareToken(
  vault: Pick<Vault, 'get' | 'set'>,
  ask: (message: string) => Promise<string> = askPassword,
  log: (message: string) => void = (m) => p.log.info(m),
  opts: EnsureCloudflareTokenOptions = {},
): Promise<boolean> {
  if (await vault.get(cloudflareSecretKeys.apiToken)) return false;
  const purpose = opts.purpose ?? '开启 CDN 备用入口';
  const permissions = opts.permissions ?? CLOUDFLARE_TOKEN_PERMISSIONS;
  log(
    `${purpose}需要 Cloudflare API Token（只保存在本机密钥库，不要发到聊天里）。` +
      `\n创建 Token 时需要的权限：${permissions.join('、')}`,
  );
  const token = await ask('Cloudflare API Token');
  await vault.set(cloudflareSecretKeys.apiToken, token);
  return true;
}

/**
 * 订阅托管专用 Token：与 CDN 备用入口的 Token 分开存（订阅需要 Workers 权限，
 * CDN 需要 SSL 权限，共用一个槽位会让其中一个功能坏掉）。
 * 密钥库里没有就问一次（只在本机输入）。
 */
export async function ensureSubscriptionToken(
  vault: Pick<Vault, 'get' | 'set'>,
  ask: (message: string) => Promise<string> = askPassword,
  log: (message: string) => void = (m) => p.log.info(m),
): Promise<boolean> {
  if (await vault.get(cloudflareSecretKeys.subscriptionToken)) return false;
  log(
    '初始化 Cloudflare 订阅托管需要订阅专用的 API Token（只保存在本机密钥库，不要发到聊天里）。' +
      `\n需要的权限：${CLOUDFLARE_SUBSCRIPTION_PERMISSIONS.join('、')}` +
      '\n它与 CDN 备用入口用的 Token 分开存，互不影响。',
  );
  const token = await ask('Cloudflare API Token');
  await vault.set(cloudflareSecretKeys.subscriptionToken, token);
  return true;
}
