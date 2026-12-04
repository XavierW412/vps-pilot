import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CloudflareClient, CloudflareError, type FetchLike } from '../cloudflare/client.js';
import { PlanStore } from '../plan/store.js';
import { planHostIds } from '../plan/types.js';
import { loadScheme } from '../playbook/loader.js';
import { cloudflareSecretKeys, subscriptionDeviceTokenKey } from '../secrets/keys.js';
import { Redactor } from '../secrets/redact.js';
import type { Vault } from '../secrets/vault.js';
import { type DeploymentRef, DeploymentStore, refFor } from '../store/deployments.js';
import { HostStore } from '../store/hosts.js';
import { randomHex } from '../util/random.js';
import {
  type SubscriptionConfig,
  type SubscriptionDeviceRecord,
  type SubscriptionPublishedRecord,
  SubscriptionStore,
} from './store.js';
import { registerDeviceTokens } from './tokens.js';
import {
  SUBSCRIPTION_WORKER_SOURCE,
  type SubscriptionAccessLogEntry,
  type SubscriptionTargetPayload,
  type SubscriptionTokenPayload,
} from './worker.js';

export const DEFAULT_SUBSCRIPTION_WORKER_NAME = 'vps-pilot-sub';
export const SUBSCRIPTION_KV_TITLE = 'vps-pilot-sub';
export const SUBSCRIPTION_KV_BINDING = 'SUB_KV';
const DOMAIN_RE = /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const SUBDOMAIN_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LEAK_WINDOW_MS = 24 * 3600 * 1000;

export interface DeployableTarget {
  name: string;
  kind: 'plan' | 'host';
  outputsDir: string;
  hostIds: string[];
  /** 显式的目标键（默认由 kind + name 拼出） */
  key?: string;
}

/**
 * 目标键（计划与主机分开命名）：计划名与主机 id 可能同名（都是 “lisa”），
 * 不加前缀的话 KV 里会互相覆盖，订阅内容会悄悄变成另一份配置。
 */
export function targetKeyOf(target: { kind: 'plan' | 'host'; name: string; key?: string }): string {
  return target.key ?? `${target.kind}:${target.name}`;
}

/** 目标键的展示名（去掉 plan:/host: 前缀）。 */
export function targetKeyLabel(key: string): string {
  return /^(plan|host):/.test(key) ? key.slice(key.indexOf(':') + 1) : key;
}

export interface InitSubscriptionOptions {
  dataDir: string;
  vault: Vault;
  domain: string;
  subdomain?: string;
  workerName?: string;
  fetchImpl?: FetchLike;
}

export interface InitSubscriptionResult {
  config: SubscriptionConfig;
  publishedTargets: string[];
  /** 本次初始化清理掉的旧设备（域名 / 账号变了时） */
  revokedDevices: string[];
  /** 本次初始化之前的订阅域名（变了时旧地址仍绑定在 Cloudflare 上，需要提示用户） */
  previousHostname?: string;
  /** 换域名但仍是同一个 KV 时保留的设备（旧链接继续可用，需要提示用户） */
  keptDevices?: string[];
  /** 换账号 / 换 KV 之前的旧 KV id（里面有明文客户端配置，需要提示用户清理） */
  previousKvNamespaceId?: string;
  /** 推送失败时的警告（订阅托管本身已经就绪） */
  warnings?: string[];
}

export interface PublishSubscriptionOptions {
  dataDir: string;
  vault: Vault;
  target?: string;
  /** 明确指定导出目录（部署刚完成时用，避开“计划名与主机 id 同名”的歧义） */
  outputsDir?: string;
  /** 目标类型（配合 outputsDir：计划还是单机主机；默认 host） */
  kind?: 'plan' | 'host';
  /** 与 outputsDir 对应的主机（用于算到期时间） */
  hostIds?: string[];
  fetchImpl?: FetchLike;
}

export interface PublishSubscriptionItem extends SubscriptionPublishedRecord {
  target: string;
}

export interface PublishSubscriptionResult {
  published: PublishSubscriptionItem[];
  /** 已发布但本地已不存在的目标（绑定它们的设备不会再更新） */
  warnings?: string[];
}

export interface SyncSubscriptionOptions {
  dataDir: string;
  vault: Vault;
  target: string;
  /** 明确指定导出目录（部署刚完成时用） */
  outputsDir?: string;
  /** 目标类型（配合 outputsDir；默认 host） */
  kind?: 'plan' | 'host';
  /** 与 outputsDir 对应的主机（用于算到期时间） */
  hostIds?: string[];
  fetchImpl?: FetchLike;
}

export interface SyncSubscriptionResult {
  synced: boolean;
  warning?: string;
}

export interface AddSubscriptionDeviceOptions {
  dataDir: string;
  vault: Vault;
  deviceName: string;
  target?: string;
  fetchImpl?: FetchLike;
}

export interface AddSubscriptionDeviceResult {
  device: SubscriptionDeviceRecord;
  url: string;
}

export interface RevokeSubscriptionDeviceOptions {
  dataDir: string;
  vault: Vault;
  deviceName: string;
  fetchImpl?: FetchLike;
}

export interface RotateSubscriptionDeviceOptions {
  dataDir: string;
  vault: Vault;
  deviceName: string;
  fetchImpl?: FetchLike;
}

export interface RotateSubscriptionDeviceResult {
  device: SubscriptionDeviceRecord;
  url: string;
}

export interface GetSubscriptionStatusOptions {
  dataDir: string;
  vault: Vault;
  checkLogs?: boolean;
  showUrls?: boolean;
  fetchImpl?: FetchLike;
  /** 测试可注入当前时间戳（毫秒） */
  nowMs?: number;
}

export interface SubscriptionDeviceStatus {
  device: SubscriptionDeviceRecord;
  url: string;
  lastPullAt?: string;
  countries?: string[];
  recentLogs?: SubscriptionAccessLogEntry[];
  leakWarning?: string;
}

export interface SubscriptionStatus {
  initialized: boolean;
  config?: SubscriptionConfig;
  published: Record<string, SubscriptionPublishedRecord>;
  devices: SubscriptionDeviceStatus[];
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hasExportFiles(outputsDir: string): boolean {
  return (
    existsSync(join(outputsDir, 'mihomo.yaml')) && existsSync(join(outputsDir, 'share-links.txt'))
  );
}

/** 读导出文件；缺失时给中文提示（而不是把 ENOENT 和本地绝对路径抛给用户）。 */
function readExportFile(outputsDir: string, name: string): string {
  try {
    return readFileSync(join(outputsDir, name), 'utf8');
  } catch {
    throw new Error(
      `导出目录里没有 ${name}（${outputsDir}）：请重新运行部署的导出步骤后再推送订阅`,
    );
  }
}

/**
 * 订阅托管用的 Cloudflare API Token。
 * 与 CDN 备用入口的 Token 分开存（cloudflare/subscription-token）：订阅需要 Workers 权限，
 * CDN 需要 SSL / Zone Settings 权限，共用一个槽位会让其中一个功能坏掉。
 */
async function requireApiToken(vault: Vault): Promise<string> {
  const token = await vault.get(cloudflareSecretKeys.subscriptionToken);
  if (!token) {
    throw new CloudflareError(
      '密钥库里没有订阅专用的 Cloudflare API Token（cloudflare/subscription-token），' +
        '请运行 vps-pilot sub token 录入一个带 Workers 权限的 Token' +
        '（CDN 备用入口用的 Token 没有这些权限，两者分开存）',
      'E_CF_TOKEN_MISSING',
      true,
    );
  }
  return token;
}

/** 将 YYYY-MM-DD 转为当天 23:59:59Z 的秒级时间戳；格式或日期无效时返回 undefined。 */
export function expireDateToUnix(expiresAt: string | undefined): number | undefined {
  if (!expiresAt) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiresAt.trim());
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const ms = Date.UTC(year, month - 1, day, 23, 59, 59);
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return undefined;
  }
  const sec = Math.floor(ms / 1000);
  return sec > 0 ? sec : undefined;
}

function minExpireUnixForHosts(hostStore: HostStore, hostIds: string[]): number | undefined {
  let min: number | undefined;
  for (const id of hostIds) {
    const unix = expireDateToUnix(hostStore.get(id)?.expiresAt);
    if (unix !== undefined && (min === undefined || unix < min)) {
      min = unix;
    }
  }
  return min;
}

/**
 * 扫描本地已有客户端导出文件（mihomo.yaml + share-links.txt）的计划与单机直接部署。
 */
export function listDeployableTargets(dataDir: string): DeployableTarget[] {
  const planStore = new PlanStore(dataDir);
  const depStore = new DeploymentStore(dataDir);
  const hostStore = new HostStore(dataDir);

  const plans = planStore.list();
  const coveredOutputsDirs = new Set<string>();
  const targets: DeployableTarget[] = [];

  for (const plan of plans) {
    let ref: DeploymentRef;
    try {
      ref = refFor(plan, loadScheme(plan.scheme));
    } catch {
      const roles = Object.keys(plan.hosts);
      ref =
        plan.topology === 'single' && roles.length === 1
          ? { hostId: plan.hosts[roles[0] as string] as string, schemeId: plan.scheme }
          : { planName: plan.name };
    }
    const outputsDir = depStore.outputsDir(ref);
    coveredOutputsDirs.add(outputsDir);
    if (hasExportFiles(outputsDir)) {
      targets.push({
        name: plan.name,
        kind: 'plan',
        outputsDir,
        hostIds: planHostIds(plan),
      });
    }
  }

  for (const host of hostStore.list()) {
    // 不按名字跳过：计划名与主机 id 可能同名，但两者的导出目录不同，
    // 用 target:plan:xxx / target:host:xxx 分开存放，不会互相覆盖。
    const outputsDir = depStore.outputsDir(host.id, 'single-3xui');
    if (coveredOutputsDirs.has(outputsDir)) continue;
    if (hasExportFiles(outputsDir)) {
      targets.push({
        name: host.id,
        kind: 'host',
        outputsDir,
        hostIds: [host.id],
      });
    }
  }

  return targets;
}

function resolveExplicitTarget(
  dataDir: string,
  deployable: DeployableTarget[],
  targetName: string,
): DeployableTarget {
  const raw = targetName.trim();
  // 先按完整键（plan:xxx / host:xxx）匹配，再按名字匹配
  const byKey = deployable.find((d) => targetKeyOf(d) === raw);
  if (byKey) return byKey;
  const byName = deployable.filter((d) => d.name === raw);
  if (byName.length === 1) return byName[0] as DeployableTarget;
  if (byName.length > 1) {
    // 计划名与主机 id 同名：必须用复合键指定，不能默默选一个
    throw new Error(
      `目标“${raw}”有多个同名（${byName.map((d) => targetKeyOf(d)).join('、')}），` +
        '请用复合键指定，例如 plan:lisa 或 host:lisa',
    );
  }

  // 复合键但不在可发布列表里：按前缀解析（plan: 找计划，host: 找主机）
  const kindPrefix = /^(plan|host):/.exec(raw);
  if (kindPrefix) {
    const prefix = kindPrefix[1] as 'plan' | 'host';
    const name = raw.slice(prefix.length + 1);
    const kind = prefix;
    if (kind === 'host') {
      const hostStore = new HostStore(dataDir);
      const depStore = new DeploymentStore(dataDir);
      if (hostStore.get(name)) {
        const outputsDir = depStore.outputsDir(name, 'single-3xui');
        if (hasExportFiles(outputsDir)) {
          // 同一个导出目录可能已经有规范目标（例如这台机器上的单角色计划）：
          // 用规范键，避免同一个目录出现两个目标键（设备绑的键与自动推送的键就不一致了）
          const canonical = deployable.find((d) => d.outputsDir === outputsDir);
          if (canonical) return canonical;
          return { name, kind: 'host', key: `host:${name}`, outputsDir, hostIds: [name] };
        }
      }
    } else {
      const planStore = new PlanStore(dataDir);
      const plan = planStore.list().find((p) => p.name === name);
      if (plan) {
        try {
          const outputsDir = new DeploymentStore(dataDir).outputsDir(
            refFor(plan, loadScheme(plan.scheme)),
          );
          if (hasExportFiles(outputsDir)) {
            return {
              name,
              kind: 'plan',
              key: `plan:${name}`,
              outputsDir,
              hostIds: planHostIds(plan),
            };
          }
        } catch {
          // 剧本加载失败：按“找不到目标”处理
        }
      }
    }
  }

  // 允许显式按单机 hostId 指定（即使同一机器已有不同名的单机计划）
  const hostStore = new HostStore(dataDir);
  const depStore = new DeploymentStore(dataDir);
  if (hostStore.get(raw)) {
    const outputsDir = depStore.outputsDir(raw, 'single-3xui');
    if (hasExportFiles(outputsDir)) {
      // 优先用这个导出目录对应的规范目标（计划优先），保证一个目录只有一个目标键
      const canonical = deployable.find((d) => d.outputsDir === outputsDir);
      if (canonical) return canonical;
      return {
        name: raw,
        kind: 'host',
        key: `host:${raw}`,
        outputsDir,
        hostIds: [raw],
      };
    }
  }

  const hint =
    deployable.length > 0
      ? `可选目标：${deployable.map((d) => `${targetKeyOf(d)}（${d.name}）`).join('、')}`
      : '当前本地没有已导出的节点配置，请先完成部署';
  throw new Error(`找不到可发布的目标“${targetName}”（${hint}）`);
}

/**
 * 按导出目录反查目标键（部署完成后自动推送用，保证与可发布目标列表一致）。
 */
export function targetKeyForOutputs(dataDir: string, outputsDir: string): string | undefined {
  const found = listDeployableTargets(dataDir).find((t) => t.outputsDir === outputsDir);
  return found ? targetKeyOf(found) : undefined;
}

function allocateDeviceId(name: string, existingIds: Set<string>): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const base = slug || `dev-${randomHex(4)}`;
  if (!existingIds.has(base)) return base;
  let candidate = `${base}-${randomHex(4)}`;
  while (existingIds.has(candidate)) {
    candidate = `${base}-${randomHex(4)}`;
  }
  return candidate;
}

/**
 * 确认当前 Token 能访问这个 KV 命名空间。
 * 跨账号 / 缺权限时真实 API 返回 403，而命名空间已被删除时返回 404——两种情况给不同出路。
 */
async function assertKvAccessible(
  client: CloudflareClient,
  cfg: { accountId: string; kvNamespaceId: string },
): Promise<void> {
  try {
    await client.listKvKeys(cfg.accountId, cfg.kvNamespaceId, 1);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const isPermission = err instanceof CloudflareError && err.code === 'E_CF_PERMISSION';
    throw new CloudflareError(
      isPermission
        ? `无法访问订阅的 KV 命名空间（${cfg.kvNamespaceId}）：${raw}。` +
            '当前 API Token 可能没有该账号的权限，订阅链接会继续可用；请先用能访问的 Token 再试' +
            '（`vps-pilot sub token` 可以重录）。实在不行就删掉数据目录下的 subscription.json 重新初始化' +
            '（注意：旧订阅链接将无法再管理）。'
        : `订阅的 KV 命名空间（${cfg.kvNamespaceId}）不存在（可能已被删除）：${raw}。` +
            '请删掉本地的 subscription.json 后重新运行 vps-pilot sub init。',
      isPermission ? 'E_CF_PERMISSION' : 'E_CF_NOT_FOUND',
      true,
    );
  }
}

/**
 * 删除一个 KV 键。
 * Cloudflare 的 DELETE 返回 2xx 即表示删除已被接受（KV 是最终一致，最长约 1 分钟才彻底不可见），
 * 所以这里以 API 结果为准，不做“删完立即回读”那种不可靠的判据。
 */
async function deleteKvKey(
  client: CloudflareClient,
  cfg: { accountId: string; kvNamespaceId: string },
  key: string,
): Promise<void> {
  await client.deleteKvValue(cfg.accountId, cfg.kvNamespaceId, key);
}

/**
 * 清理旧订阅的全部设备：删旧 KV 里的 Token 索引与访问记录、删本地 Vault 里的明文 Token。
 * 域名 / 账号变了时必须先清干净：否则旧链接继续可用，而本地已没有记录可以吊销。
 */
async function revokeAllDevices(
  cfg: SubscriptionConfig,
  vault: Vault,
  fetchImpl?: FetchLike,
): Promise<string[]> {
  const token = await vault.get(cloudflareSecretKeys.subscriptionToken);
  if (!token) {
    throw new CloudflareError(
      '密钥库里没有订阅专用的 Cloudflare API Token，无法清理旧订阅设备（请先配置 Token 再试）',
      'E_CF_TOKEN_MISSING',
      true,
    );
  }
  const client = new CloudflareClient(token, fetchImpl);
  const revoked: string[] = [];
  const ownKeys = [...Object.keys(cfg.published), ...cfg.devices.map((d) => d.target)];
  if (!cfg.devices.length) {
    // 没有设备要吊销：只尝试清掉旧 KV 里本实例的明文客户端配置（失败也不算致命）
    try {
      await assertKvAccessible(client, cfg);
      await deleteOldTargets(client, cfg, ownKeys);
    } catch {
      // 旧 KV 已经访问不到：只能提示用户自行清理
    }
    return revoked;
  }
  await assertKvAccessible(client, cfg);
  for (const d of cfg.devices) {
    await deleteKvKey(client, cfg, `tok:${d.tokenHash}`);
    await client.deleteKvValue(cfg.accountId, cfg.kvNamespaceId, `log:${d.id}`);
    await vault.delete(subscriptionDeviceTokenKey(d.id));
    revoked.push(d.name);
  }
  // 旧 KV 里还留着本实例的 target:* （含明文节点凭据的客户端配置）：换账号时一并清掉
  await deleteOldTargets(client, cfg, ownKeys);
  return revoked;
}

/**
 * 删除旧 KV 里属于**本实例**的 target:* （客户端配置，含明文凭据）。
 * 只删本实例的键：旧版本可能与同账号下的另一个实例共用过一个 KV，不能连别人的数据一起删。
 * 键多时按游标翻页找全：只翻第一页的话 target:* 可能排在 log:* 后面而漏掉。
 */
async function deleteOldTargets(
  client: CloudflareClient,
  cfg: { accountId: string; kvNamespaceId: string },
  ownKeys: string[],
): Promise<void> {
  const wanted = new Set(ownKeys.map((k) => `target:${k}`));
  if (!wanted.size) return;
  const pageSize = 100;
  let cursor: string | undefined;
  for (let round = 0; round < 100; round++) {
    const page = await client.listKvKeys(cfg.accountId, cfg.kvNamespaceId, pageSize, cursor);
    for (const key of page.keys) {
      if (wanted.has(key)) await deleteKvKey(client, cfg, key);
    }
    if (!page.nextCursor) return;
    cursor = page.nextCursor;
  }
  throw new CloudflareError(
    `旧 KV（${cfg.kvNamespaceId}）里的键太多，没能删干净；请到 Cloudflare 控制台确认后手工清理。`,
    'E_CF_API',
    true,
  );
}

/**
 * 初始化（或幂等更新）Cloudflare 订阅 Worker + KV + 自定义子域名。
 * 若当前已有可发布的目标，初始化完成后自动全部推送一遍。
 */
export async function initSubscription(
  opts: InitSubscriptionOptions,
): Promise<InitSubscriptionResult> {
  const domain = opts.domain.trim().toLowerCase();
  if (!DOMAIN_RE.test(domain)) {
    throw new Error(`域名格式不正确：${opts.domain}`);
  }
  let subdomain: string | undefined;
  if (opts.subdomain !== undefined) {
    subdomain = opts.subdomain.trim().toLowerCase();
    if (!SUBDOMAIN_RE.test(subdomain)) {
      throw new Error(`子域名前缀格式不正确（仅允许小写字母、数字和连字符）：${opts.subdomain}`);
    }
  }

  const token = await requireApiToken(opts.vault);
  const store = new SubscriptionStore(opts.dataDir);
  const existing = store.load();

  // 旧配置（固定脚本名）升级时脚本名会变，旧 hostname 还绑在旧脚本上：
  // 这时换一个新 hostname（旧地址仍绑定在 Cloudflare 上，提示用户自行删除）
  const legacyWorker = existing?.workerName === DEFAULT_SUBSCRIPTION_WORKER_NAME;
  const hostname = subdomain
    ? `${subdomain}.${domain}`
    : existing &&
        !legacyWorker &&
        existing.domain === domain &&
        existing.hostname.endsWith(`.${domain}`)
      ? existing.hostname
      : `sub-${randomHex(8)}.${domain}`;

  // Worker 脚本名也按实例隔离：同名脚本会被整体覆盖（同账号下另一台机器 init 会把本机的
  // KV 绑定改掉，本机的订阅链接会全部 404）。
  // 旧配置里的固定名（vps-pilot-sub）也换成随机名，避免和别人共用同一个脚本。
  const legacyWorkerName = legacyWorker;
  const workerName =
    opts.workerName?.trim() ||
    (existing?.workerName && !legacyWorkerName
      ? existing.workerName
      : `${DEFAULT_SUBSCRIPTION_WORKER_NAME}-${randomHex(8)}`);
  // KV 命名空间按订阅实例隔离：同一账号下的另一台机器 / 另一个域名不会共用一个 KV。
  // 旧配置（没有 kvTitle）继续用原来的命名空间 id，不要因为升级就吊销掉已有设备。
  const legacyKv = Boolean(existing && !existing.kvTitle);
  const kvTitle = existing?.kvTitle ?? `${SUBSCRIPTION_KV_TITLE}-${randomHex(8)}`;

  const client = new CloudflareClient(token, opts.fetchImpl);
  const { zoneId, accountId } = await client.zoneInfo(domain);
  // 先只读检查域名能不能绑（最常见的失败点）：失败时账号里还什么都没建
  await client.checkWorkerCustomDomain(accountId, zoneId, hostname, workerName);
  // 旧配置：同账号沿用原来的 KV 命名空间（按 id），不新建也不吊销设备
  const kv =
    legacyKv && existing && existing.accountId === accountId
      ? { id: existing.kvNamespaceId, created: false }
      : await client.ensureKvNamespace(accountId, kvTitle);
  try {
    await client.putWorkerScript(accountId, workerName, SUBSCRIPTION_WORKER_SOURCE, {
      name: SUBSCRIPTION_KV_BINDING,
      namespaceId: kv.id,
    });
    await client.ensureWorkerCustomDomain(accountId, zoneId, hostname, workerName);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${raw}（已在 Cloudflare 上创建了 Worker ${workerName} 与 KV ${kv.id}，` +
        '里面可能有之前推送的明文节点凭据；不需要的话请到 Cloudflare 控制台删除。）',
    );
  }

  const sameKv = existing && existing.accountId === accountId && existing.kvNamespaceId === kv.id;
  // 换账号 / 换 KV：先把旧订阅的设备全部吊销（否则旧链接继续可用，而本地已无法吊销）
  let revokedDevices: string[] = [];
  if (existing && !sameKv) {
    try {
      revokedDevices = await revokeAllDevices(existing, opts.vault, opts.fetchImpl);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      throw new Error(
        `更换域名 / 账号前无法清理旧订阅设备（${raw}）。` +
          '请先用同一个 Token 访问旧账号清理，或手工吊销旧设备后再试；' +
          '否则旧订阅链接会继续可用且本地无法管理。' +
          `（已在 Cloudflare 上创建了 Worker ${workerName}、KV ${kv.id} 和域名 ${hostname}，` +
          '不需要的话可以到 Cloudflare 控制台删除。）',
      );
    }
  }
  const config: SubscriptionConfig = {
    version: 1,
    domain,
    hostname,
    zoneId,
    accountId,
    kvNamespaceId: kv.id,
    kvTitle,
    workerName,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    published: sameKv ? { ...existing.published } : {},
    devices: sameKv ? [...existing.devices] : [],
  };
  store.save(config);

  const targets = listDeployableTargets(opts.dataDir);
  const publishedTargets: string[] = [];
  const warnings: string[] = [];
  for (const t of targets) {
    try {
      await publishSubscription({
        dataDir: opts.dataDir,
        vault: opts.vault,
        target: targetKeyOf(t),
        fetchImpl: opts.fetchImpl,
      });
      publishedTargets.push(targetKeyOf(t));
    } catch (err) {
      // 订阅托管本身已经就绪：推送失败只告警，不让 init 整体失败
      warnings.push(
        `推送 ${targetKeyOf(t)} 失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    config: store.require(),
    publishedTargets,
    revokedDevices,
    ...(existing && existing.hostname !== hostname ? { previousHostname: existing.hostname } : {}),
    ...(existing && sameKv && existing.hostname !== hostname
      ? { keptDevices: existing.devices.map((d) => d.name) }
      : {}),
    ...(existing && !sameKv ? { previousKvNamespaceId: existing.kvNamespaceId } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/**
 * 将本地导出的节点配置推送到 Cloudflare KV。
 */
export async function publishSubscription(
  opts: PublishSubscriptionOptions,
): Promise<PublishSubscriptionResult> {
  const store = new SubscriptionStore(opts.dataDir);
  const cfg = store.require();
  const token = await requireApiToken(opts.vault);
  const deployable = listDeployableTargets(opts.dataDir);

  let targets: DeployableTarget[];
  const stalePublishedKeys: string[] = [];
  const migratedKeys: Array<{ from: string; to: string }> = [];
  if (opts.outputsDir) {
    // 部署刚完成：导出目录已知，直接用它（不再猜目标）。
    // 同一个导出目录只允许一个目标键：先反查规范键，避免造出第二个。
    const raw = (opts.target ?? '').trim();
    const kind = opts.kind ?? 'host';
    const canonical = deployable.find((d) => d.outputsDir === opts.outputsDir);
    const isComposite = /^(plan|host):/.test(raw);
    const name = isComposite ? raw.slice(raw.indexOf(':') + 1) : raw || 'host';
    targets = [
      canonical ?? {
        name,
        kind: isComposite ? (raw.startsWith('plan:') ? 'plan' : 'host') : kind,
        key: isComposite ? raw : `${kind}:${name}`,
        outputsDir: opts.outputsDir,
        hostIds: opts.hostIds ?? [],
      },
    ];
  } else if (opts.target) {
    targets = [resolveExplicitTarget(opts.dataDir, deployable, opts.target.trim())];
  } else {
    // 刷新之前发布过的目标（按目标键匹配，计划与主机分开）。
    // 解析不出来的不静默丢弃：绑定它的设备不会再更新，必须告诉用户。
    const previouslyPublished: DeployableTarget[] = [];
    const seenKeys = new Set<string>();
    const pushTarget = (t: DeployableTarget): void => {
      const key = targetKeyOf(t);
      if (seenKeys.has(key)) return; // 同一个目标只推一次
      seenKeys.add(key);
      previouslyPublished.push(t);
    };
    for (const key of Object.keys(cfg.published)) {
      const matched = deployable.find((d) => targetKeyOf(d) === key);
      if (matched) {
        pushTarget(matched);
        continue;
      }
      try {
        const resolved = resolveExplicitTarget(opts.dataDir, deployable, key);
        const canonicalKey = targetKeyOf(resolved);
        if (canonicalKey !== key) {
          // 目标键改名了（例如这台机器后来建了计划：host:lisa -> plan:jp）：
          // 把已发布记录与设备绑定一起迁移，否则设备会永远拿旧配置
          migratedKeys.push({ from: key, to: canonicalKey });
        }
        pushTarget(resolved);
      } catch {
        stalePublishedKeys.push(key);
      }
    }

    if (previouslyPublished.length > 0) {
      targets = previouslyPublished;
    } else if (stalePublishedKeys.length > 0) {
      // 已发布的目标全部失效：说清楚真实原因，别默默去推一个不相干的目标
      throw new Error(
        `已发布的目标 ${stalePublishedKeys.join('、')} 在本地找不到了（计划被改名 / 删除？），` +
          '绑定它们的设备不会再自动更新。请重新部署后用新的目标名推送，或先吊销这些设备。',
      );
    } else if (deployable.length === 1) {
      targets = [deployable[0] as DeployableTarget];
    } else if (deployable.length === 0) {
      throw new Error('没有可发布的节点配置，请先完成部署并生成导出文件');
    } else {
      throw new Error(
        `存在多个可发布的目标（${deployable.map((d) => targetKeyOf(d)).join('、')}），请指定要发布的目标`,
      );
    }
  }

  const client = new CloudflareClient(token, opts.fetchImpl);
  const hostStore = new HostStore(opts.dataDir);
  const published: PublishSubscriptionItem[] = [];

  // 1. 先向 KV 写入所有新目标配置（含迁移后的 target:<m.to>），确保设备改绑前新配置已就绪
  for (const t of targets) {
    const mihomo = readExportFile(t.outputsDir, 'mihomo.yaml');
    const singBoxPath = join(t.outputsDir, 'sing-box.json');
    const singBoxRaw = existsSync(singBoxPath) ? readFileSync(singBoxPath, 'utf8') : undefined;
    const singBox = singBoxRaw?.trim() ? singBoxRaw : undefined;
    const linksRaw = readExportFile(t.outputsDir, 'share-links.txt').trim();
    const entryCount = linksRaw
      ? linksRaw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean).length
      : 0;
    const linksBase64 = Buffer.from(linksRaw, 'utf8').toString('base64');
    const expireUnix = minExpireUnixForHosts(hostStore, t.hostIds);
    const updatedAt = new Date().toISOString();

    const payload: SubscriptionTargetPayload = {
      mihomo,
      ...(singBox ? { singBox } : {}),
      linksBase64,
      profileName: t.name,
      ...(expireUnix !== undefined ? { expireUnix } : {}),
      updatedAt,
    };
    await client.putKvValue(
      cfg.accountId,
      cfg.kvNamespaceId,
      `target:${targetKeyOf(t)}`,
      JSON.stringify(payload),
    );

    const record: SubscriptionPublishedRecord = {
      updatedAt,
      entryCount,
      ...(expireUnix !== undefined ? { expireUnix } : {}),
    };
    cfg.published[targetKeyOf(t)] = record;
    published.push({ target: targetKeyOf(t), ...record });
  }

  // 2. 目标键改名：先更新受影响设备在 KV 里的 tok:<hash> 指向新目标，再更新本地记录并删除 KV 旧目标键
  for (const m of migratedKeys) {
    for (const d of cfg.devices) {
      if (d.target !== m.from) continue;
      const kvPayload: SubscriptionTokenPayload = {
        deviceId: d.id,
        deviceName: d.name,
        target: m.to,
        createdAt: d.createdAt,
      };
      await client.putKvValue(
        cfg.accountId,
        cfg.kvNamespaceId,
        `tok:${d.tokenHash}`,
        JSON.stringify(kvPayload),
      );
      d.target = m.to;
    }
    delete cfg.published[m.from];
    await deleteKvKey(client, cfg, `target:${m.from}`);
  }

  store.save(cfg);
  return {
    published,
    ...(stalePublishedKeys.length
      ? {
          warnings: [
            `已发布目标 ${stalePublishedKeys.join('、')} 在本地找不到了（计划被改名 / 删除？），` +
              '绑定它们的设备不会再自动更新，请重新绑定或吊销这些设备。',
          ],
        }
      : {}),
    ...(migratedKeys.length
      ? {
          warnings: [
            `目标键已改名：${migratedKeys
              .map((m) => `${m.from} → ${m.to}`)
              .join('、')}，绑定这些目标的设备已自动改绑到新目标。`,
          ],
        }
      : {}),
  };
}

/**
 * 部署 / 轮换完成后自动同步订阅配置：
 * - 未初始化订阅时静默返回 `{ synced: false }`；
 * - 已初始化时推送指定 target；任何异常均捕获并经过 Redactor 脱敏转为 warning，绝不抛错中断主流程。
 */
export async function syncSubscriptionAfterDeploy(
  opts: SyncSubscriptionOptions,
): Promise<SyncSubscriptionResult> {
  const redactor = new Redactor();
  try {
    const store = new SubscriptionStore(opts.dataDir);
    const cfg = store.load();
    if (!cfg) {
      return { synced: false };
    }
    const apiToken = await opts.vault.get(cloudflareSecretKeys.subscriptionToken);
    if (apiToken) redactor.add('cloudflareSubscriptionToken', apiToken);
    await registerDeviceTokens(redactor, opts.vault, cfg.devices);
    await publishSubscription({
      dataDir: opts.dataDir,
      vault: opts.vault,
      target: opts.target,
      ...(opts.outputsDir ? { outputsDir: opts.outputsDir } : {}),
      ...(opts.kind ? { kind: opts.kind } : {}),
      ...(opts.hostIds ? { hostIds: opts.hostIds } : {}),
      fetchImpl: opts.fetchImpl,
    });
    return { synced: true };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    return {
      synced: false,
      warning: redactor.redact(`自动同步 Cloudflare 订阅失败：${raw}`),
    };
  }
}

/**
 * 新增一台订阅设备：生成独立 32 字节随机 Token，写入 KV（仅存 hash 索引）与本地加密密钥库。
 */
export async function addSubscriptionDevice(
  opts: AddSubscriptionDeviceOptions,
): Promise<AddSubscriptionDeviceResult> {
  const name = opts.deviceName.trim();
  if (!name) {
    throw new Error('设备名称不能为空');
  }

  const store = new SubscriptionStore(opts.dataDir);
  let cfg = store.require();
  if (cfg.devices.some((d) => d.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`设备“${name}”已存在，请换一个设备名称或使用轮换功能`);
  }

  const deployable = listDeployableTargets(opts.dataDir);
  // 目标用带类型的键（plan:xxx / host:xxx），避免计划名与主机 id 同名时互相覆盖
  let targetKey: string;
  if (opts.target?.trim()) {
    const resolved = resolveExplicitTarget(opts.dataDir, deployable, opts.target.trim());
    targetKey = targetKeyOf(resolved);
  } else {
    const candidates = [
      ...new Set([...deployable.map((d) => targetKeyOf(d)), ...Object.keys(cfg.published)]),
    ];
    if (candidates.length === 1) {
      targetKey = candidates[0] as string;
    } else if (candidates.length === 0) {
      throw new Error('没有可用的部署目标，请先完成节点部署');
    } else {
      throw new Error(
        `存在多个可用目标（${candidates.join('、')}），请使用 --target 指定设备关联的目标`,
      );
    }
  }

  if (!cfg.published[targetKey]) {
    await publishSubscription({
      dataDir: opts.dataDir,
      vault: opts.vault,
      target: targetKey,
      fetchImpl: opts.fetchImpl,
    });
    cfg = store.require();
  }

  const apiToken = await requireApiToken(opts.vault);
  const client = new CloudflareClient(apiToken, opts.fetchImpl);

  const id = allocateDeviceId(name, new Set(cfg.devices.map((d) => d.id)));
  const token = randomBytes(32).toString('hex');
  const tokenHash = sha256Hex(token);
  const createdAt = new Date().toISOString();

  const kvPayload: SubscriptionTokenPayload = {
    deviceId: id,
    deviceName: name,
    target: targetKey,
    createdAt,
  };
  await client.putKvValue(
    cfg.accountId,
    cfg.kvNamespaceId,
    `tok:${tokenHash}`,
    JSON.stringify(kvPayload),
  );

  // 先写密钥库再记本地；写失败就把 KV 里的孤儿索引删掉（否则会多出一个无法吊销的链接）
  try {
    await opts.vault.set(subscriptionDeviceTokenKey(id), token);
  } catch (err) {
    await client.deleteKvValue(cfg.accountId, cfg.kvNamespaceId, `tok:${tokenHash}`);
    throw err;
  }

  const device: SubscriptionDeviceRecord = {
    id,
    name,
    target: targetKey,
    tokenHash,
    createdAt,
  };
  cfg.devices.push(device);
  try {
    store.save(cfg);
  } catch (err) {
    // 落盘失败：把 KV 索引与密钥库条目都清掉，别留下无法吊销的链接
    await deleteKvKey(client, cfg, `tok:${tokenHash}`);
    await opts.vault.delete(subscriptionDeviceTokenKey(id));
    cfg.devices.pop();
    throw err;
  }

  return {
    device,
    url: `https://${cfg.hostname}/${token}`,
  };
}

/** 列出本地记录的所有订阅设备（不含明文 Token）。 */
export function listSubscriptionDevices(dataDir: string): SubscriptionDeviceRecord[] {
  return new SubscriptionStore(dataDir).load()?.devices ?? [];
}

/**
 * 吊销指定设备的订阅：删除 KV 索引与访问记录、删除密钥库中的明文 Token、移除本地记录。
 */
export async function revokeSubscriptionDevice(
  opts: RevokeSubscriptionDeviceOptions,
): Promise<SubscriptionDeviceRecord> {
  const name = opts.deviceName.trim();
  const store = new SubscriptionStore(opts.dataDir);
  const cfg = store.require();
  const idx = cfg.devices.findIndex((d) => d.name.toLowerCase() === name.toLowerCase());
  if (idx < 0) {
    throw new Error(`找不到订阅设备：${name}`);
  }
  const device = cfg.devices[idx] as SubscriptionDeviceRecord;

  const apiToken = await requireApiToken(opts.vault);
  const client = new CloudflareClient(apiToken, opts.fetchImpl);

  // 吊销：先确认能访问 KV（否则 404 分不清“键不存在”与“看不到命名空间”），
  // 再以 Cloudflare 的 DELETE 返回为准（KV 最终一致，最长约 1 分钟彻底不可见）。
  // 失败时保留本地记录与 Vault 里的 Token，用户还能再试。
  await assertKvAccessible(client, cfg);
  await deleteKvKey(client, cfg, `tok:${device.tokenHash}`);
  await client.deleteKvValue(cfg.accountId, cfg.kvNamespaceId, `log:${device.id}`);
  await opts.vault.delete(subscriptionDeviceTokenKey(device.id));

  cfg.devices.splice(idx, 1);
  store.save(cfg);
  return device;
}

/**
 * 轮换指定设备的订阅 Token：先写新 KV 索引，再删旧 KV 索引与旧日志，更新密钥库与本地记录。
 */
export async function rotateSubscriptionDevice(
  opts: RotateSubscriptionDeviceOptions,
): Promise<RotateSubscriptionDeviceResult> {
  const name = opts.deviceName.trim();
  const store = new SubscriptionStore(opts.dataDir);
  const cfg = store.require();
  const idx = cfg.devices.findIndex((d) => d.name.toLowerCase() === name.toLowerCase());
  if (idx < 0) {
    throw new Error(`找不到订阅设备：${name}`);
  }
  const current = cfg.devices[idx] as SubscriptionDeviceRecord;

  const apiToken = await requireApiToken(opts.vault);
  const client = new CloudflareClient(apiToken, opts.fetchImpl);
  await assertKvAccessible(client, cfg);

  const newToken = randomBytes(32).toString('hex');
  const newHash = sha256Hex(newToken);
  const rotatedAt = new Date().toISOString();

  const kvPayload: SubscriptionTokenPayload = {
    deviceId: current.id,
    deviceName: current.name,
    target: current.target,
    createdAt: current.createdAt,
  };
  await client.putKvValue(
    cfg.accountId,
    cfg.kvNamespaceId,
    `tok:${newHash}`,
    JSON.stringify(kvPayload),
  );
  try {
    await deleteKvKey(client, cfg, `tok:${current.tokenHash}`);
  } catch (err) {
    // 删旧索引失败：把刚写的新索引也删掉，别留下用户不知道、也无法吊销的有效凭据
    await deleteKvKey(client, cfg, `tok:${newHash}`);
    throw err;
  }
  await client.deleteKvValue(cfg.accountId, cfg.kvNamespaceId, `log:${current.id}`);

  try {
    await opts.vault.set(subscriptionDeviceTokenKey(current.id), newToken);
  } catch (err) {
    // 密钥库写失败：把 KV 里的新索引删掉（否则会多出一个用户不知道的有效凭据）
    await deleteKvKey(client, cfg, `tok:${newHash}`);
    throw err;
  }

  const updated: SubscriptionDeviceRecord = {
    ...current,
    tokenHash: newHash,
    rotatedAt,
  };
  cfg.devices[idx] = updated;
  try {
    store.save(cfg);
  } catch (err) {
    // 落盘失败：把 KV 里的新索引与旧索引都删掉，别留下无法管理的链接
    await deleteKvKey(client, cfg, `tok:${newHash}`);
    await deleteKvKey(client, cfg, `tok:${current.tokenHash}`);
    await opts.vault.delete(subscriptionDeviceTokenKey(current.id));
    throw err;
  }

  return {
    device: updated,
    url: `https://${cfg.hostname}/${newToken}`,
  };
}

function detectLeakWarning(
  deviceName: string,
  logs: SubscriptionAccessLogEntry[],
  nowMs: number,
): string | undefined {
  const cutoff = nowMs - LEAK_WINDOW_MS;
  const recentCountries: string[] = [];
  for (const entry of logs) {
    const ts = Date.parse(entry.at);
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    const c = (entry.country ?? '').toUpperCase();
    if (!c || c === 'XX') continue;
    if (!recentCountries.includes(c)) recentCountries.push(c);
  }
  if (recentCountries.length >= 2) {
    return `设备“${deviceName}”在最近 24 小时内从多个国家/地区（${recentCountries.join('、')}）拉取订阅，链接疑似泄露，建议立即轮换或吊销`;
  }
  return undefined;
}

/**
 * 获取订阅托管状态、设备列表及可选的访问记录与泄露检测。
 */
export async function getSubscriptionStatus(
  opts: GetSubscriptionStatusOptions,
): Promise<SubscriptionStatus> {
  const store = new SubscriptionStore(opts.dataDir);
  const cfg = store.load();
  if (!cfg) {
    return { initialized: false, published: {}, devices: [] };
  }

  const apiToken = opts.checkLogs
    ? await opts.vault.get(cloudflareSecretKeys.subscriptionToken)
    : undefined;
  const client = apiToken ? new CloudflareClient(apiToken, opts.fetchImpl) : undefined;
  const nowMs = opts.nowMs ?? Date.now();

  const devices: SubscriptionDeviceStatus[] = [];
  for (const d of cfg.devices) {
    let url = `https://${cfg.hostname}/<已隐藏>`;
    if (opts.showUrls) {
      const tok = await opts.vault.get(subscriptionDeviceTokenKey(d.id));
      if (tok) url = `https://${cfg.hostname}/${tok}`;
    }

    const statusItem: SubscriptionDeviceStatus = { device: d, url };

    if (client) {
      // 单台设备读日志失败不影响其它设备
      let rawLogs: string | undefined;
      try {
        rawLogs = await client.getKvValue(cfg.accountId, cfg.kvNamespaceId, `log:${d.id}`);
      } catch {
        rawLogs = undefined;
      }
      if (rawLogs) {
        try {
          const parsed = JSON.parse(rawLogs) as unknown;
          if (Array.isArray(parsed)) {
            const logs = parsed.filter(
              (x): x is SubscriptionAccessLogEntry =>
                typeof x === 'object' &&
                x !== null &&
                typeof (x as SubscriptionAccessLogEntry).at === 'string' &&
                typeof (x as SubscriptionAccessLogEntry).country === 'string',
            );
            statusItem.recentLogs = logs;
            if (logs.length > 0) {
              statusItem.lastPullAt = logs[logs.length - 1]?.at;
              statusItem.countries = [...new Set(logs.map((x) => x.country))];
              statusItem.leakWarning = detectLeakWarning(d.name, logs, nowMs);
            }
          }
        } catch {
          // 忽略损坏的日志 JSON
        }
      }
    }

    devices.push(statusItem);
  }

  return {
    initialized: true,
    config: cfg,
    published: { ...cfg.published },
    devices,
  };
}
