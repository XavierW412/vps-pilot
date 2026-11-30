import { generateKeyPairSync, randomBytes, randomInt, randomUUID } from 'node:crypto';

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/** 只含字母数字的随机串（可安全用于 shell、URL 路径、用户名）。 */
export function randomToken(length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += ALNUM[randomInt(ALNUM.length)];
  return out;
}

export function randomHex(length: number): string {
  return randomBytes(Math.ceil(length / 2))
    .toString('hex')
    .slice(0, length);
}

export function randomPort(min: number, max: number): number {
  return randomInt(min, max + 1);
}

export function uuid(): string {
  return randomUUID();
}

/**
 * 生成 Reality 使用的 X25519 密钥对。
 * Xray 的格式是 32 字节原始密钥的 base64url（无填充），与 JWK 的 d / x 字段一致。
 */
export function x25519KeyPair(): { privateKey: string; publicKey: string } {
  const { privateKey } = generateKeyPairSync('x25519');
  const jwk = privateKey.export({ format: 'jwk' });
  if (!jwk.d || !jwk.x) throw new Error('生成 X25519 密钥失败');
  return { privateKey: jwk.d, publicKey: jwk.x };
}
