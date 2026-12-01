import { generateKeyAndCsr } from './csr.js';

/** 生成私钥 + CSR（测试可注入固定数据）。 */
export type KeyGen = (hostname: string) => { privateKeyPem: string; csrPem: string };

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Cloudflare API 错误（message 已是中文，且不含 Token）。needsUser = 需要用户自己去处理。 */
export class CloudflareError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly needsUser = false,
  ) {
    super(message);
    this.name = 'CloudflareError';
  }
}

const API = 'https://api.cloudflare.com/client/v4';

interface CfEnvelope<T> {
  success?: boolean;
  result?: T;
  errors?: Array<{ code?: number; message?: string }>;
}

export interface OriginCert {
  id: string;
  certificate: string;
  expiresOn: string;
  hostnames: string[];
}

/** 各操作缺权限时的提示。 */
const PERMISSION = {
  zone: 'Zone:Read',
  dns: 'DNS:Edit',
  ssl: 'SSL and Certificates:Edit',
  settings: 'Zone Settings（读取要 Read；修改 SSL 模式要 Edit）',
} as const;

export class CloudflareClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i),
  ) {}

  private async call<T>(
    method: string,
    path: string,
    perm: string,
    body?: unknown,
  ): Promise<{ result: T; raw: CfEnvelope<T> }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (err) {
      throw new CloudflareError(
        `连接 Cloudflare API 失败：${err instanceof Error ? err.message : String(err)}`,
        'E_CF_NETWORK',
      );
    }
    let json: CfEnvelope<T> = {};
    try {
      json = (await res.json()) as CfEnvelope<T>;
    } catch {
      // 非 JSON 响应：按状态码处理
    }
    if (res.status === 429) {
      throw new CloudflareError(
        'Cloudflare API 请求太频繁（速率限制），请稍后重试',
        'E_CF_RATE_LIMIT',
      );
    }
    // 400 + 6003 / 6111：Token 格式不对（多半复制时多了空格、少了字符，或填成了 Global API Key）
    if (res.status === 400 && (json.errors ?? []).some((e) => e.code === 6003 || e.code === 6111)) {
      throw new CloudflareError(
        'Cloudflare API Token 格式不对（请重新复制完整的 API Token，不要带空格或引号；不是 Global API Key）',
        'E_CF_AUTH',
        true,
      );
    }
    if (res.status === 401) {
      throw new CloudflareError(
        'Cloudflare API Token 无效或已过期，请重新创建并保存 Token',
        'E_CF_TOKEN_INVALID',
        true,
      );
    }
    if (res.status === 403) {
      throw new CloudflareError(
        `Cloudflare API Token 权限不足：该操作需要 ${perm} 权限，请到 Cloudflare 给 Token 补上`,
        'E_CF_PERMISSION',
        true,
      );
    }
    if (!res.ok || json.success === false) {
      const msg = (json.errors ?? [])
        .map((e) => e.message)
        .filter(Boolean)
        .join('；');
      throw new CloudflareError(
        `Cloudflare API 返回错误（HTTP ${res.status}）：${msg || '未知错误'}`,
        'E_CF_API',
      );
    }
    return { result: json.result as T, raw: json };
  }

  /** 域名对应的 zone id；域名不在该账号 / Token 看不到时报错。 */
  async zoneId(domain: string): Promise<string> {
    const { result } = await this.call<Array<{ id: string }>>(
      'GET',
      `/zones?name=${encodeURIComponent(domain)}`,
      PERMISSION.zone,
    );
    const id = result?.[0]?.id;
    if (!id) {
      throw new CloudflareError(
        `域名 ${domain} 不在这个 Cloudflare 账号下（或 Token 没有该域名的权限）`,
        'E_CF_ZONE_NOT_FOUND',
        true,
      );
    }
    return id;
  }

  async getSslMode(zoneId: string): Promise<string> {
    const { result } = await this.call<{ value: string }>(
      'GET',
      `/zones/${zoneId}/settings/ssl`,
      PERMISSION.settings,
    );
    return result.value;
  }

  async setSslMode(zoneId: string, value: 'strict'): Promise<void> {
    await this.call('PATCH', `/zones/${zoneId}/settings/ssl`, PERMISSION.settings, { value });
  }

  /**
   * 同名 A 记录存在则更新，否则创建。
   * 不覆盖别人的记录：同名的 CNAME / AAAA，或内容不是 rec.content 且不是本工具创建的 A 记录
   * （ownedByUs 为假），报 E_CF_DNS_CONFLICT（需要用户处理）。TXT / MX / CAA 等可以与 A 记录共存，不算冲突。
   */
  async upsertDnsRecord(
    zoneId: string,
    rec: { name: string; content: string; proxied: true },
    opts: { ownedByUs?: boolean } = {},
  ): Promise<{ id: string; created: boolean }> {
    const { result } = await this.call<Array<{ id: string; type?: string; content?: string }>>(
      'GET',
      `/zones/${zoneId}/dns_records?name=${encodeURIComponent(rec.name)}`,
      PERMISSION.dns,
    );
    const records = result ?? [];
    const conflict = records.find((r) => {
      const type = r.type ?? 'A';
      if (type === 'CNAME' || type === 'AAAA') return true;
      return type === 'A' && r.content !== rec.content && !opts.ownedByUs;
    });
    if (conflict) {
      throw new CloudflareError(
        `${rec.name} 在 Cloudflare 上已有记录（类型 ${conflict.type ?? 'A'}，内容 ${conflict.content ?? '?'}），不是本工具创建的，没有覆盖。` +
          '请换一个子域名（计划里的 cdn.subdomain），或先到 Cloudflare 删除该记录',
        'E_CF_DNS_CONFLICT',
        true,
      );
    }
    const payload = {
      type: 'A',
      name: rec.name,
      content: rec.content,
      proxied: rec.proxied,
      ttl: 1,
    };
    const existing = records.find((r) => (r.type ?? 'A') === 'A')?.id;
    if (existing) {
      await this.call('PUT', `/zones/${zoneId}/dns_records/${existing}`, PERMISSION.dns, payload);
      return { id: existing, created: false };
    }
    const created = await this.call<{ id: string }>(
      'POST',
      `/zones/${zoneId}/dns_records`,
      PERMISSION.dns,
      payload,
    );
    return { id: created.result.id, created: true };
  }

  /** 申请 Origin CA 证书（CSR 由调用方提供）。 */
  async createOriginCert(p: {
    csr: string;
    hostnames: string[];
    validityDays?: number;
    type?: 'origin-ecc';
  }): Promise<OriginCert> {
    const { result } = await this.call<{
      id: string;
      certificate: string;
      expires_on: string;
      hostnames: string[];
    }>('POST', '/certificates', PERMISSION.ssl, {
      csr: p.csr,
      hostnames: p.hostnames,
      request_type: p.type ?? 'origin-ecc',
      requested_validity: p.validityDays ?? 5475,
    });
    return {
      id: result.id,
      certificate: result.certificate,
      expiresOn: result.expires_on,
      hostnames: result.hostnames ?? p.hostnames,
    };
  }

  /** 本机生成 P-256 私钥 + CSR，申请 Origin CA 证书。返回证书与私钥（PEM）。 */
  async issueOriginCert(
    hostname: string,
    validityDays = 5475,
    keygen: KeyGen = generateKeyAndCsr,
  ): Promise<{ certificate: string; privateKey: string; expiresOn: string }> {
    const { privateKeyPem, csrPem } = keygen(hostname);
    const cert = await this.createOriginCert({ csr: csrPem, hostnames: [hostname], validityDays });
    return { certificate: cert.certificate, privateKey: privateKeyPem, expiresOn: cert.expiresOn };
  }
}
