import * as p from '@clack/prompts';
import {
  addSubscriptionDevice,
  CLOUDFLARE_SUBSCRIPTION_PERMISSIONS,
  CloudflareClient,
  cloudflareSecretKeys,
  getSubscriptionStatus,
  initSubscription,
  publishSubscription,
  revokeSubscriptionDevice,
  rotateSubscriptionDevice,
  type SubscriptionDeviceStatus,
  type SubscriptionStatus,
  syncSubscriptionAfterDeploy,
} from '@vps-pilot/core';
import type { Command } from 'commander';
import pc from 'picocolors';
import QRCode from 'qrcode';
import { ensureSubscriptionToken } from '../cloudflare.js';
import type { Env } from '../env.js';
import { askPassword } from '../prompts.js';

export interface SubFlags {
  domain?: string;
  subdomain?: string;
  /** 设备关联的目标（plan:xxx / host:xxx / 纯名字） */
  target?: string;
  /** --plan 是 --target 的别名（历史叫法） */
  plan?: string;
  showUrl?: boolean;
  logs?: boolean;
}

/** 订阅链接里的 Token 是“钥匙”，打印出来时提醒用户不要外传。 */
export function subscriptionSecretNotice(): string {
  return pc.yellow('订阅链接等于钥匙：拿到就能用你的节点，不要发到聊天里或公开的地方');
}

/** 目标键的展示名（区分计划与主机，避免同名时分不清）。 */
export function targetLabel(key: string): string {
  if (key.startsWith('plan:')) return `计划 ${key.slice('plan:'.length)}`;
  if (key.startsWith('host:')) return `主机 ${key.slice('host:'.length)}`;
  return key;
}

/** 订阅总体状态文本（纯函数，便于测试）。 */
export function subscriptionStatusText(status: SubscriptionStatus): string {
  if (!status.initialized || !status.config) {
    return '还没有初始化 Cloudflare 订阅托管（用 vps-pilot sub init --domain <域名> 开启）';
  }
  const cfg = status.config;
  const lines = [
    `订阅域名：${pc.cyan(cfg.hostname)}`,
    `Worker：${cfg.workerName}    KV：${cfg.kvNamespaceId}`,
    `创建时间：${cfg.createdAt.slice(0, 16).replace('T', ' ')}`,
  ];
  const published = Object.entries(status.published);
  if (published.length === 0) {
    lines.push('已发布配置：还没有（用 vps-pilot sub push 推送）');
  } else {
    lines.push('已发布配置：');
    for (const [name, rec] of published) {
      const expire = rec.expireUnix
        ? `，到期 ${new Date(rec.expireUnix * 1000).toISOString().slice(0, 10)}`
        : '';
      lines.push(
        `  ${targetLabel(name)}：${rec.entryCount} 条入口，更新于 ${rec.updatedAt.slice(0, 16).replace('T', ' ')}${expire}`,
      );
    }
  }
  lines.push(`设备：${status.devices.length} 台`);
  return lines.join('\n');
}

/** 设备列表文本（纯函数，便于测试）。链接是否明文由调用方决定（core 负责隐藏）。 */
export function subscriptionDeviceLines(devices: SubscriptionDeviceStatus[]): string[] {
  return devices.map((d) => {
    const parts = [
      `${pc.bold(d.device.name)}`,
      `目标 ${targetLabel(d.device.target)}`,
      `创建于 ${d.device.createdAt.slice(0, 10)}`,
    ];
    if (d.device.rotatedAt) parts.push(`轮换于 ${d.device.rotatedAt.slice(0, 10)}`);
    if (d.lastPullAt) {
      const countries = d.countries?.filter((c) => c && c !== 'XX').join('、');
      parts.push(
        `最近拉取 ${d.lastPullAt.slice(0, 16).replace('T', ' ')}${countries ? `（${countries}）` : ''}`,
      );
    }
    if (d.leakWarning) parts.push(pc.red(d.leakWarning));
    return `${parts.join(' · ')}\n  ${d.url}`;
  });
}

/**
 * 部署成功后自动同步订阅：没初始化过订阅时静默跳过；失败只告警，不影响部署结果。
 */
export async function autoSyncSubscription(
  env: Env,
  target: string,
  opts: { outputsDir?: string; hostIds?: string[]; kind?: 'plan' | 'host' } = {},
): Promise<void> {
  try {
    const r = await syncSubscriptionAfterDeploy({
      dataDir: env.dir,
      vault: env.vault,
      target,
      ...(opts.outputsDir ? { outputsDir: opts.outputsDir } : {}),
      ...(opts.kind ? { kind: opts.kind } : {}),
      ...(opts.hostIds ? { hostIds: opts.hostIds } : {}),
    });
    if (r.synced) p.log.success('已自动更新 Cloudflare 订阅配置');
    else if (r.warning) p.log.warn(r.warning);
  } catch (err) {
    // 订阅同步永远不能影响部署结果
    p.log.warn(`自动同步 Cloudflare 订阅失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

export function registerSubCommands(program: Command, getEnv: () => Promise<Env>): void {
  const cmd = program
    .command('sub')
    .description('Cloudflare 订阅托管：把节点配置托管成客户端可自动更新的订阅链接');

  cmd
    .command('init')
    .description('初始化订阅托管（部署 Worker + KV + 随机子域名）')
    .requiredOption('--domain <域名>', 'Cloudflare 账号下的域名，例如 example.com')
    .option('--subdomain <前缀>', '自定义子域名前缀（默认随机，如 sub-a1b2c3d4）')
    .action(async (flags: SubFlags) => {
      const env = await getEnv();
      // 先说清楚风险（用户把 Token 交给本机工具之前就要知道），再问 Token
      p.log.warn(
        '注意：订阅里存的是生成好的客户端配置（含节点凭据），会以明文放在你自己的 Cloudflare KV 里（Cloudflare 能看到）。' +
          '介意的话可以不用订阅托管，继续用 `vps-pilot show` 本地导出。',
      );
      // 先把需要的权限告诉用户，再问 Token（否则用户照着 CDN 的权限建 Token，init 会 403）
      await ensureSubscriptionToken(env.vault);
      let r: Awaited<ReturnType<typeof initSubscription>>;
      try {
        r = await initSubscription({
          dataDir: env.dir,
          vault: env.vault,
          domain: flags.domain as string,
          ...(flags.subdomain ? { subdomain: flags.subdomain } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/权限|Permission|403/.test(msg)) {
          throw new Error(
            `${msg}\n当前保存的 Cloudflare API Token 可能没有 Workers 权限：` +
              `用 ${pc.cyan('vps-pilot sub token')} 重新录入一个带 Workers 权限的 Token 再试。`,
          );
        }
        throw err;
      }
      p.log.success(`订阅托管已就绪：${pc.cyan(r.config.hostname)}`);
      if (r.revokedDevices.length) {
        p.log.warn(
          `域名 / 账号变了：已吊销旧订阅设备（${r.revokedDevices.join('、')}），它们的链接已失效。`,
        );
      }
      if (r.previousKvNamespaceId && r.previousKvNamespaceId !== r.config.kvNamespaceId) {
        p.log.warn(
          `旧 KV（${r.previousKvNamespaceId}）里可能还留着之前的客户端配置（含明文凭据），` +
            '可自行到 Cloudflare 控制台删除。',
        );
      }
      if (r.previousHostname) {
        p.log.warn(
          `旧地址 ${r.previousHostname} 仍绑定在 Cloudflare 上（本次只是新增了 ${r.config.hostname}），` +
            '不需要的话请到 Cloudflare 控制台删除旧的自定义域名。',
        );
      }
      if (r.keptDevices?.length) {
        p.log.warn(
          `旧地址下的 ${r.keptDevices.length} 条订阅链接仍然可用（设备没有吊销）：` +
            `${r.keptDevices.join('、')}。想作废请运行 ${pc.cyan('vps-pilot sub revoke <设备名>')}。`,
        );
      }
      if (r.publishedTargets.length) {
        p.log.message(
          `已推送现有配置：${r.publishedTargets.map(targetLabel).join('、')}\n` +
            `接下来用 ${pc.cyan('vps-pilot sub add <设备名>')} 生成每台设备独立的订阅链接。`,
        );
      } else {
        p.log.info('本地还没有导出的节点配置，部署完成后会自动推送。');
      }
      for (const w of r.warnings ?? []) p.log.warn(w);
    });

  cmd
    .command('token')
    .description('录入订阅专用的 Cloudflare API Token（与 CDN 备用入口的 Token 分开）')
    .action(async () => {
      const env = await getEnv();
      p.log.info(
        `订阅托管需要这些权限：${CLOUDFLARE_SUBSCRIPTION_PERMISSIONS.join('、')}\n` +
          'Token 只保存在本机密钥库（不要发到聊天里）。它与 CDN 备用入口的 Token 分开存，互不影响。',
      );
      const token = await askPassword('Cloudflare API Token');
      await env.vault.set(cloudflareSecretKeys.subscriptionToken, token);
      // 立刻验证一下：省得存了才发现 Token 没权限（用"能列出域名"验证，不写死域名）
      try {
        const cf = new CloudflareClient(token);
        const zones = await cf.listZones();
        if (zones.length) {
          p.log.success(
            `已保存订阅专用的 Cloudflare API Token（能访问 ${zones.length} 个域名，例如 ${zones[0]?.name ?? zones[0]?.id}）`,
          );
        } else {
          p.log.warn(
            'Token 已保存，但它看不到任何域名：可能缺少 Zone:Read 权限，或没有授权任何域名。',
          );
        }
      } catch (err) {
        p.log.warn(
          `Token 已保存，但验证没通过：${err instanceof Error ? err.message : String(err)}\n` +
            '请确认 Token 有效且具备上面列出的权限（Zone:Read 与 Workers 相关权限）。',
        );
      }
    });

  cmd
    .command('push')
    .description('把本地的客户端配置推送到订阅（不指定目标时刷新已发布过的目标）')
    .argument('[目标]', '计划名或主机 id，不填则刷新已发布过的目标')
    .action(async (target?: string) => {
      const env = await getEnv();
      await ensureSubscriptionToken(env.vault);
      const r = await publishSubscription({
        dataDir: env.dir,
        vault: env.vault,
        ...(target ? { target } : {}),
      });
      for (const item of r.published) {
        p.log.success(
          `已推送 ${targetLabel(item.target)}：${item.entryCount} 条入口，更新于 ${item.updatedAt.slice(0, 16).replace('T', ' ')}`,
        );
      }
      for (const w of r.warnings ?? []) p.log.warn(w);
    });

  cmd
    .command('add')
    .description('给一台设备生成独立的订阅链接（二维码 + 链接）')
    .argument('<设备名>', '设备名，例如 iphone、macbook')
    .option('--target <目标>', '关联的目标（plan:xxx / host:xxx / 名字；只有一个目标时可省略）')
    .option('--plan <目标>', '同 --target（历史叫法）')
    .action(async (deviceName: string, flags: SubFlags) => {
      const env = await getEnv();
      await ensureSubscriptionToken(env.vault);
      const target = flags.target ?? flags.plan;
      const r = await addSubscriptionDevice({
        dataDir: env.dir,
        vault: env.vault,
        deviceName,
        ...(target ? { target } : {}),
      });
      p.log.success(`设备 ${r.device.name} 的订阅链接：`);
      p.log.message(r.url);
      process.stdout.write(`${await QRCode.toString(r.url, { type: 'terminal', small: true })}\n`);
      p.log.info(
        'KV 是最终一致的：新链接最长可能要 1 分钟才生效，刚导入客户端时先拉一次可能拿到 404。',
      );
      p.log.warn(subscriptionSecretNotice());
    });

  cmd
    .command('list')
    .description('列出订阅设备（默认隐藏完整链接）')
    .option('--show-url', '显示完整订阅链接（含 Token）')
    .option('--logs', '顺便读取访问记录（最近拉取时间与国家）')
    .action(async (flags: SubFlags) => {
      const env = await getEnv();
      const status = await getSubscriptionStatus({
        dataDir: env.dir,
        vault: env.vault,
        showUrls: Boolean(flags.showUrl),
        checkLogs: Boolean(flags.logs),
      });
      if (!status.initialized) {
        p.log.info('还没有初始化 Cloudflare 订阅托管');
        return;
      }
      if (!status.devices.length) {
        p.log.info('还没有设备（用 vps-pilot sub add <设备名> 生成订阅链接）');
        return;
      }
      for (const line of subscriptionDeviceLines(status.devices)) {
        p.log.message(line);
      }
      if (flags.showUrl) p.log.warn(subscriptionSecretNotice());
    });

  cmd
    .command('revoke')
    .description('吊销一台设备的订阅（最长约 1 分钟内彻底不可用）')
    .argument('<设备名>', '设备名')
    .action(async (deviceName: string) => {
      const env = await getEnv();
      await ensureSubscriptionToken(env.vault);
      const d = await revokeSubscriptionDevice({
        dataDir: env.dir,
        vault: env.vault,
        deviceName,
      });
      p.log.success(
        `已吊销设备 ${d.name}，它的订阅链接已失效（KV 最终一致，最长约 1 分钟内彻底不可用）`,
      );
    });

  cmd
    .command('rotate')
    .description('轮换一台设备的订阅 Token（旧链接最长约 1 分钟内彻底不可用，给出新链接）')
    .argument('<设备名>', '设备名')
    .action(async (deviceName: string) => {
      const env = await getEnv();
      await ensureSubscriptionToken(env.vault);
      const r = await rotateSubscriptionDevice({
        dataDir: env.dir,
        vault: env.vault,
        deviceName,
      });
      p.log.success(`已轮换设备 ${r.device.name} 的订阅 Token，旧链接已失效，新链接：`);
      p.log.message(r.url);
      process.stdout.write(`${await QRCode.toString(r.url, { type: 'terminal', small: true })}\n`);
      p.log.info(
        'KV 是最终一致的：新链接最长可能要 1 分钟才生效，旧链接最长约 1 分钟内彻底不可用。',
      );
      p.log.warn(subscriptionSecretNotice());
    });

  cmd
    .command('status')
    .description('查看订阅托管状态（域名、已发布配置、设备数）')
    .option('--show-url', '显示完整订阅链接（含 Token）')
    .option('--logs', '顺便读取访问记录（最近拉取时间与国家）')
    .action(async (flags: SubFlags) => {
      const env = await getEnv();
      const status = await getSubscriptionStatus({
        dataDir: env.dir,
        vault: env.vault,
        showUrls: Boolean(flags.showUrl),
        checkLogs: Boolean(flags.logs),
      });
      p.log.message(subscriptionStatusText(status));
      if ((flags.showUrl || flags.logs) && status.devices.length) {
        for (const line of subscriptionDeviceLines(status.devices)) {
          p.log.message(line);
        }
        if (flags.showUrl) p.log.warn(subscriptionSecretNotice());
      }
    });
}
