import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import * as p from '@clack/prompts';
import {
  currentServiceSpec,
  type DaemonConfig,
  DEFAULT_REFERENCE_HOSTS,
  dataDir,
  describePlan,
  type GroupStatus,
  HostStore,
  type InspectReport,
  inspectOnce,
  MAX_FAIL_THRESHOLD,
  MIN_INTERVAL_MINUTES,
  normalizeConfig,
  parseHostPort,
  planInstall,
  planUninstall,
  readDaemonConfigWithWarning,
  readNotifications,
  runDaemon,
  runPlan,
  SystemNotifier,
  serviceStatus,
  statusTitle,
  writeDaemonConfig,
} from '@vps-pilot/core';
import type { Command } from 'commander';
import pc from 'picocolors';
import { askConfirm } from '../prompts.js';

const PROXY_NOTE =
  '提示：本机开着全局代理 / TUN 模式时，探测走的可能是代理出口，结果不一定准确；' +
  'Reality 仅验证端口 + TLS 可达（不验证 Reality 密钥）；Hysteria2（UDP）入口无法从本机检测。';

const STATUS_COLOR: Record<GroupStatus, (s: string) => string> = {
  ok: pc.green,
  degraded: pc.yellow,
  down: pc.red,
  blocked_suspected: pc.red,
  unknown: pc.dim,
};

/** 本进程的 CLI 入口脚本（绝对路径，不解析符号链接：升级后链接仍指向新版本），写进服务定义。 */
function cliEntry(): string {
  const arg = process.argv[1];
  if (!arg) throw new Error('无法确定 CLI 入口路径');
  return resolve(arg);
}

export function formatReport(report: InspectReport): string[] {
  const lines: string[] = [];
  for (const g of report.groups) {
    const color = STATUS_COLOR[g.judgement.status];
    lines.push(
      `${pc.bold(g.name)}  ${color(statusTitle(g.judgement.status))}  ${pc.dim(g.judgement.reason)}`,
    );
    for (const t of report.targets.filter((x) => x.group === g.group)) {
      const st = g.judgement.targets[t.id] ?? 'unknown';
      const r = report.results[t.id];
      const mark =
        st === 'ok'
          ? pc.green('通')
          : st === 'skipped'
            ? pc.dim('跳过')
            : st === 'flaky'
              ? pc.yellow('抖动')
              : st === 'failed'
                ? pc.red('不通')
                : pc.dim('?');
      lines.push(`  ${mark}  ${t.label}  ${t.host}:${t.port}  ${pc.dim(r?.detail ?? '')}`);
    }
  }
  return lines;
}

/** 判断 CLI 入口路径是否位于临时目录或 npx/dlx 缓存目录中。 */
export function isTempCliPath(cliPath: string): boolean {
  const norm = (s: string) => s.replaceAll('\\', '/').toLowerCase();
  const target = norm(cliPath);
  const sysTmp = norm(tmpdir()).replace(/\/+$/, '');
  if (sysTmp && (target === sysTmp || target.startsWith(`${sysTmp}/`))) return true;
  const markers = [
    '/_npx/',
    '/dlx/',
    '/.pnpm-store/',
    '/pnpm/dlx/',
    '/.npm/_npx/',
    '/appdata/local/temp/',
    '/private/var/folders/',
    '/private/tmp/',
    '/var/tmp/',
  ];
  if (target.startsWith('/tmp/')) return true;
  return markers.some((m) => target.includes(m));
}

/** 立即巡检一次并打印（主菜单“入口巡检”和 `daemon check` 共用）。 */
export async function runCheck(o: { json?: boolean; notify?: boolean } = {}): Promise<void> {
  const dir = dataDir();
  const { config, warning } = readDaemonConfigWithWarning(dir);
  if (warning && !o.json) p.log.warn(warning);
  const report = await inspectOnce({
    dataDir: dir,
    hosts: new HostStore(dir),
    notifier: o.notify ? new SystemNotifier() : null,
    persist: Boolean(o.notify),
    config,
  });
  if (o.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (report.networkDown) {
    for (const t of report.targets) {
      const r = report.results[t.id];
      const mark = r?.kind === 'skipped' ? pc.dim('跳过') : pc.red('不通');
      console.log(`  ${mark}  ${t.label}  ${t.host}:${t.port}  ${pc.dim(r?.detail ?? '')}`);
    }
    p.log.warn('本机网络不可用（所有探测目标和参照点都连不上），本次结果未写入状态、不发送通知');
  } else if (!report.groups.length) {
    p.log.info('还没有已部署的入口可以巡检（先完成一次部署）');
  } else {
    for (const line of formatReport(report)) console.log(line);
    if (!o.notify) {
      console.log(
        pc.dim(
          `\n没有保存历史：单次失败不会判为故障（需要连续 ${config.failThreshold} 次）；常驻服务会累计历史并发通知。`,
        ),
      );
    }
  }
  for (const n of report.notifications) console.log(pc.yellow(`通知：${n.title} — ${n.body}`));
  console.log(pc.dim(`\n${PROXY_NOTE}`));
}

export function registerDaemonCommands(program: Command): void {
  const daemon = program
    .command('daemon')
    .description('入口巡检常驻服务（疑似被墙提醒、到期提醒、桌面通知）');

  daemon
    .command('run')
    .description('前台运行巡检循环（默认每 30 分钟一次）')
    .option('--interval <分钟>', `巡检间隔，不小于 ${MIN_INTERVAL_MINUTES}`)
    .option(
      '--home <目录>',
      '数据目录（等同于设置 VPS_PILOT_HOME；安装服务时会自动写入当前数据目录的绝对路径）',
    )
    .action(async (o: { interval?: string; home?: string }) => {
      if (o.home) process.env.VPS_PILOT_HOME = o.home;
      let interval: number | undefined;
      if (o.interval !== undefined) {
        interval = Number(o.interval);
        if (!Number.isFinite(interval) || interval < MIN_INTERVAL_MINUTES) {
          throw new Error(`--interval 不能小于 ${MIN_INTERVAL_MINUTES} 分钟`);
        }
      }
      const dir = dataDir();
      const ac = new AbortController();
      const stop = () => ac.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
      log(`常驻巡检启动，数据目录 ${dir}`);
      const started = await runDaemon({
        dataDir: dir,
        hosts: new HostStore(dir),
        notifier: new SystemNotifier(),
        signal: ac.signal,
        intervalMinutes: interval,
        log,
      });
      // 已有实例在运行不算错误（服务管理器不应因此反复重启）
      if (started) log('已退出');
    });

  daemon
    .command('check')
    .description('立即巡检一次并打印结果（默认不发通知、不保存历史）')
    .option('--json', '输出 JSON')
    .option(
      '--notify',
      '保存结果，并按“状态变化才通知”的规则发送桌面通知（与常驻进程同时运行时会共用状态，可能多记一次历史或重复通知）',
    )
    .action(runCheck);

  daemon
    .command('install')
    .description('安装为用户级服务（登录后自动运行，以当前用户运行）')
    .option('-y, --yes', '不再确认')
    .action(async (o: { yes?: boolean }) => {
      const entry = cliEntry();
      if (isTempCliPath(entry)) {
        p.log.warn(
          `当前程序位于临时目录或 dlx 缓存（${entry}）：系统清理临时目录或缓存后，常驻服务会启动失败。` +
            '建议先全局安装或放到固定目录再执行 `vps-pilot daemon install`。',
        );
      }
      const spec = currentServiceSpec(entry);
      const plan = planInstall(spec);
      p.log.message(['将进行以下操作：', ...describePlan(plan).map((l) => `  ${l}`)].join('\n'));
      if (!o.yes && !(await askConfirm('确认安装吗？', true))) {
        p.log.info('已取消');
        return;
      }
      await runPlan(plan);
      p.log.success('已安装并启动');
      p.log.info(
        '升级 Node 或 vps-pilot 后，请重新执行 `vps-pilot daemon install`（服务里记录的是当前的 node 与程序路径）。',
      );
      for (const n of plan.notes) p.log.info(n);
    });

  daemon
    .command('uninstall')
    .description('卸载用户级服务')
    .option('-y, --yes', '不再确认')
    .action(async (o: { yes?: boolean }) => {
      const entry = cliEntry();
      if (isTempCliPath(entry)) {
        p.log.warn(
          `当前程序位于临时目录或 dlx 缓存（${entry}）：系统清理临时目录或缓存后，常驻服务会启动失败。` +
            '建议先全局安装或放到固定目录再执行 `vps-pilot daemon install`。',
        );
      }
      const spec = currentServiceSpec(entry);
      const plan = planUninstall(spec);
      p.log.message(['将进行以下操作：', ...describePlan(plan).map((l) => `  ${l}`)].join('\n'));
      if (!o.yes && !(await askConfirm('确认卸载吗？', true))) {
        p.log.info('已取消');
        return;
      }
      await runPlan(plan);
      p.log.success('已卸载');
    });

  daemon
    .command('status')
    .description('服务是否已安装 / 运行，以及最近一次巡检时间')
    .action(async () => {
      const st = await serviceStatus(currentServiceSpec(cliEntry()));
      console.log(
        `服务：${st.installed ? '已安装' : '未安装'}${st.managerState ? `（${st.managerState}）` : ''}`,
      );
      console.log(`常驻进程：${st.running ? '运行中' : '未运行'}`);
      console.log(`最近一次巡检：${st.lastCheckAt ?? '还没有'}`);
      if (st.missingPaths.length) {
        console.log(
          pc.yellow(
            `服务定义里的路径已不存在：${st.missingPaths.join('、')}\n请重新执行 \`vps-pilot daemon install\`。`,
          ),
        );
      }
      const { warning } = readDaemonConfigWithWarning(dataDir());
      if (warning) console.log(pc.yellow(warning));
    });

  daemon
    .command('config')
    .description('查看或修改巡检配置（间隔、失败阈值、桌面通知、参照点 referenceHosts）')
    .option('--interval <分钟>', `巡检间隔（整数，不小于 ${MIN_INTERVAL_MINUTES}）`)
    .option('--fail-threshold <次数>', `连续失败次数阈值（1–${MAX_FAIL_THRESHOLD}）`)
    .option('--notify', '开启桌面通知')
    .option('--no-notify', '关闭桌面通知')
    .option(
      '--reference-hosts <列表>',
      '逗号分隔的参照点（主机:端口 或 [IPv6]:端口；空字符串恢复默认）',
    )
    .option('--clear-reference-hosts', '清除自定义参照点，恢复内置默认值')
    .option('--home <目录>', '数据目录（等同于设置 VPS_PILOT_HOME）')
    .action(
      (o: {
        interval?: string;
        failThreshold?: string;
        notify?: boolean;
        referenceHosts?: string;
        clearReferenceHosts?: boolean;
        home?: string;
      }) => {
        if (o.home) process.env.VPS_PILOT_HOME = o.home;
        const dir = dataDir();
        const { config, warning } = readDaemonConfigWithWarning(dir);
        if (warning) p.log.warn(warning);

        const hasUpdate =
          o.interval !== undefined ||
          o.failThreshold !== undefined ||
          o.notify !== undefined ||
          o.referenceHosts !== undefined ||
          Boolean(o.clearReferenceHosts);

        const printConfig = (cfg: DaemonConfig) => {
          console.log(`巡检间隔：${cfg.intervalMinutes} 分钟`);
          console.log(`失败阈值：连续 ${cfg.failThreshold} 次`);
          console.log(`桌面通知：${cfg.notify ? '开启' : '关闭'}`);
          console.log(
            `参照点（referenceHosts）：${
              cfg.referenceHosts?.length
                ? cfg.referenceHosts.join(', ')
                : `默认（${DEFAULT_REFERENCE_HOSTS.join(', ')}）`
            }`,
          );
        };

        if (!hasUpdate) {
          printConfig(config);
          return;
        }

        const next: Partial<DaemonConfig> = { ...config };
        if (o.interval !== undefined) {
          const val = Number(o.interval);
          if (!Number.isInteger(val) || val < MIN_INTERVAL_MINUTES) {
            throw new Error(`--interval 须为不小于 ${MIN_INTERVAL_MINUTES} 的整数`);
          }
          next.intervalMinutes = val;
        }
        if (o.failThreshold !== undefined) {
          const val = Number(o.failThreshold);
          if (!Number.isInteger(val) || val < 1 || val > MAX_FAIL_THRESHOLD) {
            throw new Error(`--fail-threshold 须为 1–${MAX_FAIL_THRESHOLD} 的整数`);
          }
          next.failThreshold = val;
        }
        if (o.notify !== undefined) {
          next.notify = o.notify;
        }
        if (o.clearReferenceHosts) {
          delete next.referenceHosts;
        } else if (o.referenceHosts !== undefined) {
          const items = o.referenceHosts
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (items.length === 0) {
            delete next.referenceHosts;
          } else {
            for (const item of items) {
              if (!parseHostPort(item)) {
                throw new Error(
                  `参照点格式无效：${item}（应为 主机:端口 或 [IPv6]:端口，例如 1.1.1.1:443）`,
                );
              }
            }
            next.referenceHosts = items;
          }
        }

        const normalized = normalizeConfig(next);
        writeDaemonConfig(dir, normalized);
        p.log.success('巡检配置已保存');
        printConfig(normalized);
      },
    );

  daemon
    .command('log')
    .description('最近的通知记录')
    .option('--limit <N>', '条数', '20')
    .action((o: { limit: string }) => {
      const limit = Math.max(1, Number.parseInt(o.limit, 10) || 20);
      const list = readNotifications(limit, dataDir());
      if (!list.length) {
        p.log.info('还没有通知记录');
        return;
      }
      for (const n of list) {
        console.log(
          `${pc.dim(n.at)}  ${pc.bold(n.title)}  ${n.body}${n.delivered === false ? pc.dim('（桌面通知未弹出）') : ''}`,
        );
      }
    });
}
