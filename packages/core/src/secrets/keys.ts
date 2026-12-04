/** 与具体主机 / 部署无关的密钥库键名。 */
export const cloudflareSecretKeys = {
  /** Cloudflare API Token（开启 CDN 备用入口时由用户在本机输入）；绝不进日志、不给模型 */
  apiToken: 'cloudflare/api-token',
  /**
   * 订阅托管专用 Token（与 CDN 分开存：订阅需要 Workers 权限，CDN 需要 SSL 权限，
   * 共用一个槽位会让其中一个功能坏掉）。
   */
  subscriptionToken: 'cloudflare/subscription-token',
};

/** 创建 Token 所需的权限（给用户看的提示）。 */
export const CLOUDFLARE_TOKEN_PERMISSIONS = [
  'Zone:Read',
  'DNS:Edit',
  'SSL and Certificates:Edit',
  'Zone Settings:Read',
];

/** 开启 Cloudflare 订阅自动托管所需的权限（给用户看的提示）。 */
export const CLOUDFLARE_SUBSCRIPTION_PERMISSIONS = [
  'Zone:Read',
  'Account → Workers Scripts:Edit',
  'Account → Workers KV Storage:Edit',
  'Zone → Workers Routes:Edit',
  'Zone → DNS:Edit',
];

/** 订阅设备明文 Token 在密钥库中的键名。 */
export const subscriptionDeviceTokenKey = (deviceId: string): string =>
  `subscription/device/${deviceId}/token`;
