/** 与具体主机 / 部署无关的密钥库键名。 */
export const cloudflareSecretKeys = {
  /** Cloudflare API Token（开启 CDN 备用入口时由用户在本机输入）；绝不进日志、不给模型 */
  apiToken: 'cloudflare/api-token',
};

/** 创建 Token 所需的权限（给用户看的提示）。 */
export const CLOUDFLARE_TOKEN_PERMISSIONS = [
  'Zone:Read',
  'DNS:Edit',
  'SSL and Certificates:Edit',
  'Zone Settings:Read',
];
