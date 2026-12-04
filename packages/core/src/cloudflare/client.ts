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

/** Cloudflare API 请求超时（毫秒）：避免网络异常时长时间挂起。 */
const CF_TIMEOUT_MS = 20_000;

interface CfEnvelope<T> {
  success?: boolean;
  result?: T;
  errors?: Array<{ code?: number; message?: string }>;
  /** 分页信息：cursor 是下一页的游标（没有下一页时没有这个字段） */
  result_info?: { cursor?: string };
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
  workersScripts: 'Account → Workers Scripts:Edit',
  workersKv: 'Account → Workers KV Storage:Edit',
  workersRoutes:
    'Account → Workers Scripts:Edit（创建 Worker 与自定义域名）、Zone → Workers Routes:Edit（及 DNS:Edit）',
} as const;

export class CloudflareClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i),
  ) {}

  private async sendRaw(
    method: string,
    path: string,
    extraHeaders?: Record<string, string>,
    body?: RequestInit['body'],
  ): Promise<Response> {
    try {
      return await this.fetchImpl(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...extraHeaders,
        },
        // 超时：不加的话网络异常时会挂到 Node 默认的 300 秒头超时
        signal: AbortSignal.timeout(CF_TIMEOUT_MS),
        ...(body === undefined ? {} : { body }),
      });
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      throw new CloudflareError(
        isTimeout
          ? `连接 Cloudflare API 超时（${Math.round(CF_TIMEOUT_MS / 1000)} 秒）：${raw}`
          : `连接 Cloudflare API 失败：${raw}`,
        'E_CF_NETWORK',
      );
    }
  }

  private checkEnvelope<T>(res: Response, json: CfEnvelope<T>, perm: string): void {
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
  }

  private async call<T>(
    method: string,
    path: string,
    perm: string,
    body?: unknown,
  ): Promise<{ result: T; raw: CfEnvelope<T> }> {
    const res = await this.sendRaw(
      method,
      path,
      { 'Content-Type': 'application/json' },
      body === undefined ? undefined : JSON.stringify(body),
    );
    let json: CfEnvelope<T> = {};
    try {
      json = (await res.json()) as CfEnvelope<T>;
    } catch {
      // 非 JSON 响应：按状态码处理
    }
    this.checkEnvelope(res, json, perm);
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

  /** 当前 Token 能看到的域名列表（验证 Token 是否有效 / 有 Zone:Read 权限）。 */
  async listZones(): Promise<Array<{ id: string; name?: string }>> {
    const { result } = await this.call<Array<{ id: string; name?: string }>>(
      'GET',
      '/zones?per_page=50',
      PERMISSION.zone,
    );
    return result ?? [];
  }

  /** 域名对应的 zoneId 与 accountId；缺失 accountId 时报 E_CF_API。 */
  async zoneInfo(domain: string): Promise<{ zoneId: string; accountId: string }> {
    const { result } = await this.call<Array<{ id?: string; account?: { id?: string } }>>(
      'GET',
      `/zones?name=${encodeURIComponent(domain)}`,
      PERMISSION.zone,
    );
    const zone = result?.[0];
    if (!zone?.id) {
      throw new CloudflareError(
        `域名 ${domain} 不在这个 Cloudflare 账号下（或 Token 没有该域名的权限）`,
        'E_CF_ZONE_NOT_FOUND',
        true,
      );
    }
    const accountId = zone.account?.id;
    if (!accountId) {
      throw new CloudflareError(`Cloudflare 未返回域名 ${domain} 所属的 accountId`, 'E_CF_API');
    }
    return { zoneId: zone.id, accountId };
  }

  /**
   * 查找同名 KV 命名空间，不存在则创建。
   * 分页：只要当前页没取满就继续翻（不依赖响应里的 total_pages，翻页更稳）。
   */
  async ensureKvNamespace(
    accountId: string,
    title: string,
  ): Promise<{ id: string; created: boolean }> {
    const acc = encodeURIComponent(accountId);
    const perPage = 100;
    let page = 1;
    while (true) {
      const { result } = await this.call<Array<{ id: string; title: string }>>(
        'GET',
        `/accounts/${acc}/storage/kv/namespaces?per_page=${perPage}&page=${page}`,
        PERMISSION.workersKv,
      );
      const list = result ?? [];
      const found = list.find((ns) => ns.title === title);
      if (found?.id) {
        return { id: found.id, created: false };
      }
      if (list.length < perPage) break;
      page++;
    }
    const created = await this.call<{ id: string }>(
      'POST',
      `/accounts/${acc}/storage/kv/namespaces`,
      PERMISSION.workersKv,
      { title },
    );
    return { id: created.result.id, created: true };
  }

  /**
   * 列出 KV 里的键（最多 limit 个）。
   * 用途：确认当前 Token 能不能访问这个命名空间（跨账号时真实 API 会 403，
   * 而“键不存在”与“命名空间看不见”都是 404，分不清就会把旧凭据当成已清理）。
   */
  async listKvKeys(
    accountId: string,
    namespaceId: string,
    limit = 100,
    cursor?: string,
  ): Promise<{ keys: string[]; nextCursor?: string }> {
    const path =
      `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/` +
      `${encodeURIComponent(namespaceId)}/keys?limit=${limit}` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const res = await this.sendRaw('GET', path);
    let json: CfEnvelope<unknown> = {};
    try {
      json = (await res.json()) as CfEnvelope<unknown>;
    } catch {
      // 非 JSON 响应：按状态码处理
    }
    this.checkEnvelope(res, json, PERMISSION.workersKv);
    const result = json.result as Array<{ name?: string }> | undefined;
    const next = json.result_info?.cursor;
    return {
      keys: (result ?? []).map((k) => k.name ?? '').filter(Boolean),
      ...(next ? { nextCursor: next } : {}),
    };
  }

  /** 写入 KV 纯文本值（不做二次 JSON.stringify）。 */
  async putKvValue(
    accountId: string,
    namespaceId: string,
    key: string,
    value: string,
  ): Promise<void> {
    const path = `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${encodeURIComponent(key)}`;
    const res = await this.sendRaw(
      'PUT',
      path,
      { 'Content-Type': 'text/plain; charset=utf-8' },
      value,
    );
    let json: CfEnvelope<unknown> = {};
    try {
      json = (await res.json()) as CfEnvelope<unknown>;
    } catch {
      // 非 JSON 响应：按状态码处理
    }
    this.checkEnvelope(res, json, PERMISSION.workersKv);
  }

  /** 读取 KV 原始文本值；404 返回 undefined。 */
  async getKvValue(
    accountId: string,
    namespaceId: string,
    key: string,
  ): Promise<string | undefined> {
    const path = `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${encodeURIComponent(key)}`;
    const res = await this.sendRaw('GET', path);
    if (res.status === 404) return undefined;
    if (res.ok) return await res.text();
    let json: CfEnvelope<unknown> = {};
    try {
      json = (await res.json()) as CfEnvelope<unknown>;
    } catch {
      // 非 JSON 响应：按状态码处理
    }
    this.checkEnvelope(res, json, PERMISSION.workersKv);
    return undefined;
  }

  /** 删除 KV 值；404 视为幂等成功。 */
  async deleteKvValue(accountId: string, namespaceId: string, key: string): Promise<void> {
    const path = `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${encodeURIComponent(key)}`;
    const res = await this.sendRaw('DELETE', path);
    if (res.status === 404) return;
    let json: CfEnvelope<unknown> = {};
    try {
      json = (await res.json()) as CfEnvelope<unknown>;
    } catch {
      // 非 JSON 响应：按状态码处理
    }
    this.checkEnvelope(res, json, PERMISSION.workersKv);
  }

  /** 上传 ES Module 格式的 Worker 脚本并绑定 KV 命名空间。 */
  async putWorkerScript(
    accountId: string,
    scriptName: string,
    moduleSource: string,
    kvBinding: { name: string; namespaceId: string },
  ): Promise<void> {
    const path = `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(scriptName)}`;
    const metadata = {
      main_module: 'worker.mjs',
      compatibility_date: '2024-09-23',
      bindings: [
        {
          type: 'kv_namespace',
          name: kvBinding.name,
          namespace_id: kvBinding.namespaceId,
        },
      ],
    };
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append(
      'worker.mjs',
      new Blob([moduleSource], { type: 'application/javascript+module' }),
      'worker.mjs',
    );
    // FormData 不能手动指定 Content-Type，交由 fetch 自动附带 boundary
    const res = await this.sendRaw('PUT', path, undefined, form);
    let json: CfEnvelope<unknown> = {};
    try {
      json = (await res.json()) as CfEnvelope<unknown>;
    } catch {
      // 非 JSON 响应：按状态码处理
    }
    this.checkEnvelope(res, json, PERMISSION.workersScripts);
  }

  /** 绑定 Worker 自定义域名：已绑定本脚本则幂等复用，占用或 DNS 冲突则报错。 */
  async ensureWorkerCustomDomain(
    accountId: string,
    zoneId: string,
    hostname: string,
    scriptName: string,
  ): Promise<{ id: string; created: boolean }> {
    const acc = encodeURIComponent(accountId);
    const reused = await this.checkWorkerCustomDomain(accountId, zoneId, hostname, scriptName);
    if (reused) return reused;

    // Cloudflare Workers 自定义域名：Attach to Domain 端点为 PUT /accounts/{account_id}/workers/domains
    const created = await this.call<{ id: string }>(
      'PUT',
      `/accounts/${acc}/workers/domains`,
      PERMISSION.workersRoutes,
      {
        zone_id: zoneId,
        hostname,
        service: scriptName,
        environment: 'production',
      },
    );
    return { id: created.result.id, created: true };
  }

  /**
   * 检查自定义域名能不能绑（只读）：已绑给别的 Worker、或 zone 里已有同名 DNS 记录时报错。
   * 在创建 KV / Worker 之前先做这个检查，避免失败时在账号里留下半成品。
   */
  async checkWorkerCustomDomain(
    accountId: string,
    zoneId: string,
    hostname: string,
    scriptName: string,
  ): Promise<{ id: string; created: false } | undefined> {
    const acc = encodeURIComponent(accountId);
    const { result: domains } = await this.call<
      Array<{ id: string; hostname?: string; service?: string; zone_id?: string }>
    >('GET', `/accounts/${acc}/workers/domains`, PERMISSION.workersRoutes);
    const existing = (domains ?? []).find(
      (d) => d.hostname?.toLowerCase() === hostname.toLowerCase(),
    );
    if (existing) {
      if (existing.service === scriptName && (!existing.zone_id || existing.zone_id === zoneId)) {
        return { id: existing.id, created: false };
      }
      if (existing.service !== scriptName) {
        throw new CloudflareError(
          `域名 ${hostname} 已被另一个 Worker（${existing.service ?? '未知'}）占用，请换一个子域名`,
          'E_CF_DOMAIN_CONFLICT',
          true,
        );
      }
      throw new CloudflareError(
        `域名 ${hostname} 已绑定到同一个 Worker，但属于另一个 zone（${existing.zone_id ?? '未知'}），请换一个子域名`,
        'E_CF_DOMAIN_CONFLICT',
        true,
      );
    }
    const { result: dnsRecords } = await this.call<
      Array<{ id: string; type?: string; content?: string }>
    >(
      'GET',
      `/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(hostname)}`,
      PERMISSION.dns,
    );
    const conflict = (dnsRecords ?? []).find(
      (r) =>
        !(
          (r.type === 'AAAA' && r.content === '100::') ||
          // 已经指向 Workers 的 CNAME（Workers 自定义域名本身就是 CNAME）不算冲突
          (r.type === 'CNAME' && /\.workers\.dev\.?$/i.test(r.content ?? ''))
        ),
    );
    if (conflict) {
      throw new CloudflareError(
        `${hostname} 在 Cloudflare 上已有记录（类型 ${conflict.type ?? 'A'}，内容 ${conflict.content ?? '?'}），无法绑定订阅 Worker，请换一个子域名或先删除该记录`,
        'E_CF_DNS_CONFLICT',
        true,
      );
    }
    return undefined;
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
