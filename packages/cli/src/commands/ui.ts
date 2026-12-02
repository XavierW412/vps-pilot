import * as p from '@clack/prompts';
import type { Command } from 'commander';
import pc from 'picocolors';
import type { Env } from '../env.js';
import { openBrowser } from '../web/open-browser.js';
import { startUiServer } from '../web/server.js';

export interface UiCliOptions {
  port?: number;
  /** --no-open 时为 false */
  open?: boolean;
}

/** 启动本地界面并等待 Ctrl+C。只监听 127.0.0.1。 */
export async function runUi(env: Env, opts: UiCliOptions = {}): Promise<void> {
  const ui = await startUiServer({
    env,
    port: opts.port ?? 0,
    onLogin: () =>
      p.log.info('浏览器已用一次性链接登录（如果不是你本人操作，请按 Ctrl+C 重新运行）'),
  });
  p.log.success(`本地界面已启动：http://127.0.0.1:${ui.port}`);
  p.log.info(
    `用这个一次性链接登录（只能用一次，不要分享）：\n${pc.cyan(ui.url)}\n按 Ctrl+C 退出（会先中止正在进行的运行）`,
  );
  if (opts.open !== false && !(await openBrowser(ui.url))) {
    p.log.warn('没能自动打开浏览器，请复制上面的链接到浏览器打开');
  }
  let sigintCount = 0;
  let stopping = false;
  let resolveStop!: () => void;
  const stopPromise = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const onSigint = () => {
    sigintCount += 1;
    if (sigintCount >= 2) {
      process.exit(130);
    }
    if (!stopping) {
      stopping = true;
      if (ui.deps.runs.activeRun()) {
        p.log.warn('收到中断：当前步骤结束后保存进度并停止（再按一次 Ctrl+C 强制退出）');
      } else {
        p.log.info('正在关闭…');
      }
      resolveStop();
    }
  };
  let sigtermCount = 0;
  const onSigterm = () => {
    sigtermCount += 1;
    if (sigtermCount >= 2) {
      process.exit(143);
    }
    if (!stopping) {
      stopping = true;
      if (ui.deps.runs.activeRun()) {
        p.log.warn('收到终止信号：当前步骤结束后保存进度并停止（再发一次将强制退出）');
      } else {
        p.log.info('正在关闭…');
      }
      resolveStop();
    }
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  try {
    await stopPromise;
    await ui.close();
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
}

export function parseUiPort(v: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error('端口应为 0-65535 之间的整数');
  return n;
}

export function registerUiCommand(program: Command, getEnv: () => Promise<Env>): void {
  program
    .command('ui')
    .description('打开本地图形界面（只监听 127.0.0.1，用一次性链接登录）')
    .option('--port <n>', '监听端口（默认随机）', parseUiPort)
    .option('--no-open', '不自动打开浏览器，只打印链接')
    .action(async (o: UiCliOptions) => {
      await runUi(await getEnv(), o);
    });
}
