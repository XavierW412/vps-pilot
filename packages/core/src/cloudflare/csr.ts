import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';

/**
 * 最小的 PKCS#10 证书请求（CSR）生成：ECDSA P-256 + ecdsa-with-SHA256，
 * subject 只有 CN，扩展只有 SAN（dNSName）。Node 没有内置 CSR 生成，Cloudflare Origin CA 又要 CSR，所以自己编码 DER。
 * 私钥在本机生成，不离开本机密钥库以外的地方。
 */

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
}

function oid(dotted: string): Buffer {
  const nums = dotted.split('.').map(Number);
  const bytes: number[] = [(nums[0] as number) * 40 + (nums[1] as number)];
  for (const n of nums.slice(2)) {
    const chunk: number[] = [n & 0x7f];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128))
      chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

const SEQ = 0x30;
const SET = 0x31;

function pem(label: string, der: Buffer): string {
  const b64 =
    der
      .toString('base64')
      .match(/.{1,64}/g)
      ?.join('\n') ?? '';
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

/** 校验主机名只含 DNS 允许的字符（防止拼进 DER 时出现奇怪内容）。 */
function checkHostname(h: string): void {
  if (!/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h)) throw new Error(`主机名不合法：${h}`);
}

/** 用给定私钥（PEM, PKCS#8 或 SEC1 的 P-256 私钥）生成 CSR（PEM）。 */
export function buildCsr(privateKeyPem: string, hostname: string): string {
  checkHostname(hostname);
  const publicKey = createPublicKey(privateKeyPem);
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const subject = tlv(
    SEQ,
    tlv(SET, tlv(SEQ, oid('2.5.4.3'), tlv(0x0c, Buffer.from(hostname, 'utf8')))),
  );
  // SAN 扩展：extnValue 是 OCTET STRING 包着 GeneralNames
  const san = tlv(SEQ, tlv(0x82, Buffer.from(hostname, 'ascii')));
  const extension = tlv(SEQ, oid('2.5.29.17'), tlv(0x04, san));
  const extensionRequest = tlv(SEQ, oid('1.2.840.113549.1.9.14'), tlv(SET, tlv(SEQ, extension)));
  const attributes = tlv(0xa0, extensionRequest);
  const info = tlv(SEQ, tlv(0x02, Buffer.from([0])), subject, spki, attributes);
  // Node 的 dsaEncoding: 'der' 直接给出 ECDSA-Sig-Value（SEQUENCE { r, s }），正是 CSR 签名所需
  const signature = sign('sha256', info, { key: privateKeyPem, dsaEncoding: 'der' });
  const algorithm = tlv(SEQ, oid('1.2.840.10045.4.3.2'));
  const bitString = tlv(0x03, Buffer.from([0]), signature);
  return pem('CERTIFICATE REQUEST', tlv(SEQ, info, algorithm, bitString));
}

/** 生成 ECDSA P-256 私钥（PKCS#8 PEM）和对应 CSR。 */
export function generateKeyAndCsr(hostname: string): { privateKeyPem: string; csrPem: string } {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  return { privateKeyPem, csrPem: buildCsr(privateKeyPem, hostname) };
}
