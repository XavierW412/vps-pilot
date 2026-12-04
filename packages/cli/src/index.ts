#!/usr/bin/env node
import * as p from '@clack/prompts';
import { APP_NAME, APP_VERSION, cachedNoticeLine, HostKeyMismatchError } from '@vps-pilot/core';
import { Command } from 'commander';
import pc from 'picocolors';
import { registerBackupCommands } from './commands/backup.js';
import { registerDaemonCommands, runCheck } from './commands/daemon.js';
import { deployInteractive, printOutputs, registerDeployCommands } from './commands/deploy.js';
import { registerExecCommand } from './commands/exec.js';
import { addHostInteractive, registerHostCommands } from './commands/host.js';
import {
  registerIncidentCommands,
  registerTelemetryCommands,
  registerVersionCommand,
} from './commands/incidents.js';
import { newInteractive, registerPlanCommands } from './commands/plan.js';
import { addProviderInteractive, registerProviderCommands } from './commands/provider.js';
import { registerRotateCommand, rotateInteractive } from './commands/rotate.js';
import { registerSubCommands } from './commands/sub.js';
import { openTunnel, registerTunnelCommand } from './commands/tunnel.js';
import { registerUiCommand, runUi } from './commands/ui.js';
import { type Env, openEnv } from './env.js';
import { askSelect, askText, CancelledError, validators } from './prompts.js';

let envPromise: Promise<Env> | null = null;
const getEnv = () => {
  envPromise ??= openEnv();
  return envPromise;
};

async function pickHost(env: Env, message: string): Promise<string | null> {
  const hosts = env.hosts.list();
  if (!hosts.length) {
    p.log.info('还没有主机');
    return null;
  }
  return askSelect(
    message,
    hosts.map((h) => ({ value: h.id, label: h.id, hint: h.address })),
  );
}

/** 不带参数运行时的交互菜单。 */
async function mainMenu(): Promise<void> {
  p.intro(pc.bold(APP_NAME));
  const env = await getEnv();
  const active = env.providers.active();
  p.log.message(
    pc.dim(
      `数据目录：${env.dir}\n密钥主密钥：${env.vault.masterKeyPath}\n` +
        `排错模型：${active ? `${active.id}（${active.model}）` : '未配置'}`,
    ),
  );
  // 只读本地缓存的更新提示（不发网络请求）
  const notice = cachedNoticeLine(env.dir);
  if (notice) p.log.warn(notice);
  const action = await askSelect('要做什么？', [
    { value: 'ui', label: '打开图形界面' },
    { value: 'new', label: '新建部署（向导）' },
    { value: 'deploy', label: '部署节点（快捷方式）' },
    { value: 'show', label: '查看节点配置' },
    { value: 'rotate', label: '轮换节点凭据' },
    { value: 'tunnel', label: '打开 3x-ui 面板（SSH 隧道）' },
    { value: 'check', label: '入口巡检' },
    { value: 'host', label: '添加主机' },
    { value: 'provider', label: '添加模型供应商' },
    { value: 'quit', label: '退出' },
  ]);
  switch (action) {
    case 'ui':
      await runUi(env);
      break;
    case 'new':
      await newInteractive(env);
      break;
    case 'deploy':
      await deployInteractive(env, {});
      break;
    case 'show': {
      const id = await pickHost(env, '哪台主机？');
      if (id) await printOutputs(env.deployments.outputsDir(id, 'single-3xui'));
      break;
    }
    case 'rotate': {
      const name = await askText('轮换哪个目标？（计划名或主机名）', {
        validate: validators.required,
      });
      await rotateInteractive(env, name, {});
      break;
    }
    case 'tunnel': {
      const id = await pickHost(env, '哪台主机？');
      if (id) {
        const port = Number(
          await askText('本地端口', { initial: '2222', validate: validators.port }),
        );
        await openTunnel(env, id, port);
      }
      break;
    }
    case 'check':
      await runCheck();
      break;
    case 'host':
      await addHostInteractive(env);
      break;
    case 'provider':
      await addProviderInteractive(env);
      break;
  }
  p.outro('再见');
}

const program = new Command()
  .name(APP_NAME)
  .description('选择方案，自动在 VPS 上完成代理节点搭建；失败时由 agent 排错')
  .version(APP_VERSION)
  .enablePositionalOptions()
  .action(mainMenu);

registerDeployCommands(program, getEnv);
registerPlanCommands(program, getEnv);
registerHostCommands(program, getEnv);
registerProviderCommands(program, getEnv);
registerTunnelCommand(program, getEnv);
registerIncidentCommands(program, getEnv);
registerTelemetryCommands(program, getEnv);
registerVersionCommand(program, getEnv);
registerExecCommand(program, getEnv);
registerBackupCommands(program, getEnv);
registerDaemonCommands(program);
registerUiCommand(program, getEnv);
registerSubCommands(program, getEnv);
registerRotateCommand(program, getEnv);

program.parseAsync(process.argv).catch((err: unknown) => {
  if (err instanceof CancelledError) {
    p.cancel('已取消');
  } else if (err instanceof HostKeyMismatchError) {
    p.log.error(err.message);
  } else {
    p.log.error(err instanceof Error ? err.message : String(err));
    if (process.env.VPS_PILOT_DEBUG && err instanceof Error) console.error(err.stack);
  }
  process.exitCode = 1;
});
