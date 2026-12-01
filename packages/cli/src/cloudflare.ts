import * as p from '@clack/prompts';
import { CLOUDFLARE_TOKEN_PERMISSIONS, cloudflareSecretKeys, type Vault } from '@vps-pilot/core';
import { askPassword } from './prompts.js';

/**
 * 开启 CDN 备用入口时需要 Cloudflare API Token：密钥库里没有就让用户在本机输入并保存。
 * Token 只存本机密钥库：不发到聊天里、不进日志（编排器会把它登记进脱敏器）。
 * 返回 true 表示这次新保存了 Token。
 */
export async function ensureCloudflareToken(
  vault: Pick<Vault, 'get' | 'set'>,
  ask: (message: string) => Promise<string> = askPassword,
  log: (message: string) => void = (m) => p.log.info(m),
): Promise<boolean> {
  if (await vault.get(cloudflareSecretKeys.apiToken)) return false;
  log(
    `开启 CDN 备用入口需要 Cloudflare API Token（只保存在本机密钥库，不要发到聊天里）。` +
      `\n创建 Token 时需要的权限：${CLOUDFLARE_TOKEN_PERMISSIONS.join('、')}`,
  );
  const token = await ask('Cloudflare API Token');
  await vault.set(cloudflareSecretKeys.apiToken, token);
  return true;
}
