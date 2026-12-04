import { join, resolve } from 'node:path';
import * as p from '@clack/prompts';
import {
  APP_NAME,
  APP_VERSION,
  type BundleOptions,
  buildIncidentBundle,
  clearManifestCache,
  collectHostLiterals,
  type DeploymentRef,
  type DeploymentState,
  type ExtraLiteral,
  type IncidentBundle,
  listSchemes,
  normalizeEndpoint,
  previewBundle,
  type TelemetrySettings,
  TelemetryStore,
  type UploadPlan,
  writeBundleFile,
} from '@vps-pilot/core';
import type { Command } from 'commander';
import pc from 'picocolors';
import { stringify } from 'yaml';
import type { Env } from '../env.js';
import { askConfirm } from '../prompts.js';
import { checkUpdates, makeUploader, uploadPlanJson } from '../upload.js';

export interface FilterFlags {
  unresolved?: boolean;
  since?: string;
}

type BundleEnv = Pick<Env, 'dir' | 'incidents' | 'hosts' | 'plans' | 'deployments'>;

/** 本机的主机地址 / 域名 / 计划名等，导出前按字面去掉。 */
export function literalsFor(env: Pick<Env, 'hosts' | 'plans' | 'deployments'>): ExtraLiteral[] {
  const hosts = env.hosts.list();
  const plans = env.plans.list();
  const states: DeploymentState[] = [];
  let schemeIds: string[] = [];
  try {
    schemeIds = listSchemes().map((d) => d.id);
  } catch {
    // 找不到剧本目录时只看计划状态
  }
  const tryLoad = (ref: DeploymentRef) => {
    try {
      const st = env.deployments.load(ref);
      if (st) states.push(st);
    } catch {
      // 状态文件损坏：忽略
    }
  };
  for (const plan of plans) tryLoad({ planName: plan.name });
  for (const h of hosts) for (const id of schemeIds) tryLoad({ hostId: h.id, schemeId: id });
  return collectHostLiterals({ hosts, plans, states });
}

export function bundleFor(env: BundleEnv, flags: FilterFlags): IncidentBundle {
  const opts: BundleOptions = {
    dir: env.dir,
    onlyUnresolved: flags.unresolved,
    since: flags.since,
    extraLiterals: literalsFor(env),
  };
  return buildIncidentBundle(env.incidents, opts);
}

/** 导出到文件（0600）。默认写到 cwd 下的 vps-pilot-incidents-<日期>.json。 */
export function exportIncidents(
  env: BundleEnv,
  flags: FilterFlags & { out?: string },
  cwd: string = process.cwd(),
): { path: string; bundle: IncidentBundle; preview: string } {
  const bundle = bundleFor(env, flags);
  const path = resolve(
    cwd,
    flags.out ?? join(cwd, `${APP_NAME}-incidents-${bundle.exportedAt.slice(0, 10)}.json`),
  );
  writeBundleFile(path, bundle);
  return { path, bundle, preview: previewBundle(bundle) };
}

export function telemetryStatusText(s: TelemetrySettings): string {
  const lines = [s.enabled ? '错题上报：已开启' : '错题上报：已关闭（默认）'];
  if (s.endpoint) lines.push(`上报地址：${s.endpoint}`);
  if (s.lastUploadAt) lines.push(`上次上报：${s.lastUploadAt}`);
  if (s.enabled && !s.endpoint) {
    lines.push('上报服务尚未配置（可用 vps-pilot telemetry endpoint <https 地址> 设置）');
  }
  return lines.join('\n');
}

export function registerIncidentCommands(program: Command, getEnv: () => Promise<Env>): void {
  const cmd = program.command('incidents').description('查看错题本（失败记录与修复方法）');

  cmd
    .command('list', { isDefault: true })
    .description('列出本地错题')
    .action(async () => {
      const env = await getEnv();
      const list = env.incidents.list();
      if (!list.length) {
        p.log.info('错题本是空的');
        return;
      }
      for (const i of list) {
        const mark = i.resolved ? pc.green('已解决') : pc.red('未解决');
        p.log.message(
          `${pc.bold(i.id)}  ${mark}  ×${i.occurrences}  ${i.step.key}  ${i.errorCode}\n` +
            pc.dim(`  ${i.rootCause || i.signature}`),
        );
      }
      p.log.info(
        `错题文件目录：${env.dir}/incidents（复盘后把有价值的整理进剧本，见 docs/incident-spec.md）`,
      );
    });

  cmd
    .command('export')
    .description('把错题（已脱敏）导出成一个 JSON 文件，可以发给维护者')
    .option('--out <文件>', '输出文件，默认当前目录 vps-pilot-incidents-<日期>.json')
    .option('--unresolved', '只导出未解决的')
    .option('--since <日期>', '只导出这个日期之后更新的，例如 2026-12-01')
    .action(async (flags: FilterFlags & { out?: string }) => {
      const env = await getEnv();
      const { path, preview } = exportIncidents(env, flags);
      p.log.message(preview);
      p.log.success(`已导出：${path}（文件权限 0600，发送前可以先打开检查）`);
    });

  cmd
    .command('preview')
    .description('预览将要导出 / 上报的内容（不写文件）')
    .option('--unresolved', '只看未解决的')
    .option('--since <日期>', '只看这个日期之后更新的')
    .option('--json', '输出完整 JSON')
    .action(async (flags: FilterFlags & { json?: boolean }) => {
      const env = await getEnv();
      const bundle = bundleFor(env, flags);
      if (flags.json) process.stdout.write(`${JSON.stringify(bundle, null, 2)}\n`);
      else p.log.message(previewBundle(bundle));
    });

  cmd
    .command('show <id>')
    .description('查看错题详情')
    .action(async (id: string) => {
      const env = await getEnv();
      const i = env.incidents.get(id);
      if (!i) throw new Error(`找不到错题：${id}`);
      process.stdout.write(stringify(i));
    });
}

export function registerTelemetryCommands(program: Command, getEnv: () => Promise<Env>): void {
  const cmd = program.command('telemetry').description('错题上报设置（默认关闭）');

  cmd
    .command('status', { isDefault: true })
    .description('查看上报状态')
    .action(async () => {
      const env = await getEnv();
      p.log.message(telemetryStatusText(new TelemetryStore(env.dir).get()));
    });

  cmd
    .command('enable')
    .description('开启错题上报（开启前会先展示将要上报的内容）')
    .action(async () => {
      const env = await getEnv();
      p.log.message(previewBundle(bundleFor(env, {})));
      if (!(await askConfirm('以后上报的错题就是上面这种内容（已脱敏）。确认开启？'))) {
        p.log.info('已取消，上报保持关闭');
        return;
      }
      const next = new TelemetryStore(env.dir).set({ enabled: true });
      p.log.success('已开启');
      p.log.info(telemetryStatusText(next));
    });

  cmd
    .command('disable')
    .description('关闭错题上报')
    .action(async () => {
      const env = await getEnv();
      new TelemetryStore(env.dir).set({ enabled: false });
      p.log.success('已关闭');
    });

  cmd
    .command('upload')
    .description('把上次上报之后的错题和运行摘要（已脱敏）上传到上报服务')
    .option('--dry-run', '只打印将要上传的完整 JSON，不发送')
    .action(async (flags: { dryRun?: boolean }) => {
      const env = await getEnv();
      const store = new TelemetryStore(env.dir);
      const uploader = makeUploader(env);
      const plan = uploader.plan();
      if (flags.dryRun) {
        process.stdout.write(`${uploadPlanJson(plan)}\n`);
        if (!plan.endpoint) p.log.warn('上报服务尚未配置，正式上传时会跳过');
        return;
      }
      if (!uploader.endpoint) {
        p.log.warn('上报服务尚未配置（可用 vps-pilot telemetry endpoint <https 地址> 设置）');
        return;
      }
      if (!plan.incidentCount && !plan.runCount) {
        p.log.info('没有新的内容需要上报');
        return;
      }
      const enabled = store.get().enabled;
      if (!enabled) {
        // 从未开启过上报：先展示将要上传的内容并确认一次（只对这一次有效）
        p.log.message(uploadConfirmText(plan, uploader.endpoint));
        if (!(await askConfirm('确认上传这一次？（不会开启自动上报）'))) {
          p.log.info('已取消');
          return;
        }
      }
      const r = await uploader.upload({ ignoreEnabled: true });
      if (r.status === 'uploaded' || r.status === 'nothing') p.log.success(r.message);
      else {
        p.log.warn(r.message);
        if (r.status === 'rejected') process.exitCode = 1;
      }
    });

  cmd
    .command('endpoint <地址>')
    .description('设置上报服务地址（只接受 https；填 none 清除）')
    .action(async (url: string) => {
      const env = await getEnv();
      const store = new TelemetryStore(env.dir);
      if (url === 'none') {
        store.set({ endpoint: undefined });
        clearManifestCache(env.dir);
        p.log.success('已清除上报地址');
        return;
      }
      const endpoint = normalizeEndpoint(url);
      store.set({ endpoint });
      p.log.success(`上报地址：${endpoint}`);
    });
}

/** 手动一次性上传确认前展示：条数、错题摘要（含二次脱敏提示）和查看完整内容的办法。 */
export function uploadConfirmText(plan: UploadPlan, endpoint: string | undefined): string {
  const parts = [
    `将上传错题 ${plan.incidentCount} 条、运行摘要 ${plan.runCount} 条到 ${endpoint ?? '（未配置）'}`,
  ];
  for (const b of plan.incidentBundles) parts.push(previewBundle(b));
  parts.push('完整内容可用 vps-pilot telemetry upload --dry-run 查看。');
  return parts.join('\n');
}

async function runUpdateCheck(getEnv: () => Promise<Env>): Promise<void> {
  const env = await getEnv();
  const r = await checkUpdates(env);
  if (!r.endpoint) {
    p.log.info(
      '上报服务地址尚未配置，无法检查更新（可用 vps-pilot telemetry endpoint <URL> 配置）',
    );
    return;
  }
  if (r.staleSince) {
    p.log.warn(`网络不通，以下为 ${r.staleSince} 的缓存，可能已过期`);
  } else if (!r.fetched) {
    p.log.warn('没有取到更新信息（网络不通或服务不可用），稍后再试');
    return;
  }
  if (!r.notices.length) {
    if (r.staleSince) p.log.info('缓存里没有新版本提示或公告（不代表已是最新）');
    else p.log.success('已是最新，没有公告');
  }
  for (const n of r.notices) {
    const line = n.level === 'info' ? n.text : pc.yellow(n.text);
    p.log.message(line);
  }
}

export function registerVersionCommand(program: Command, getEnv: () => Promise<Env>): void {
  program
    .command('version')
    .description(
      '显示版本；加 --check 查看新版本、剧本更新和公告（结果缓存 24 小时；需先用 telemetry endpoint 配置服务地址）',
    )
    .option('--check', '联网检查（结果缓存 24 小时）')
    .action(async (flags: { check?: boolean }) => {
      process.stdout.write(`${APP_NAME} ${APP_VERSION}\n`);
      if (flags.check) await runUpdateCheck(getEnv);
    });
  program
    .command('update-check')
    .description(
      '检查新版本、剧本更新和公告（等同 version --check，结果缓存 24 小时；需先用 telemetry endpoint 配置服务地址）',
    )
    .action(async () => {
      process.stdout.write(`${APP_NAME} ${APP_VERSION}\n`);
      await runUpdateCheck(getEnv);
    });
}
