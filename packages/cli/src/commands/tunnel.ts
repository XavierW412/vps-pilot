import * as p from '@clack/prompts';
import { panelAccess, SshSession, sshTargetFor } from '@vps-pilot/core';
import type { Command } from 'commander';
import pc from 'picocolors';
import type { Env } from '../env.js';

export async function openTunnel(env: Env, hostId: string, localPort: number): Promise<void> {
  const host = env.hosts.require(hostId);
  // 单机部署，或 relay-landing 里装了面板的角色（落地机 / 中转自有节点）
  const panel = await panelAccess(env.vault, host.id, env.deployments.panelSchemeOf(host.id));
  const ssh = await SshSession.connect(await sshTargetFor(host, env.vault));
  const server = await ssh.forwardLocal(localPort, '127.0.0.1', panel.port);
  const url = `http://127.0.0.1:${localPort}/${panel.basePath}/`;
  p.note(
    [
      `面板地址：${pc.cyan(url)}`,
      `用户名：  ${panel.username}`,
      `密码：    ${panel.password}`,
      '',
      pc.dim('隧道保持期间可在浏览器访问面板。按 Ctrl+C 关闭隧道。'),
    ].join('\n'),
    `3x-ui 面板（${host.id}）`,
  );
  await new Promise<void>((resolve) => {
    const stop = () => {
      server.close();
      ssh.close();
      resolve();
    };
    process.once('SIGINT', stop);
    ssh.onClose(() => {
      p.log.warn('SSH 连接已断开');
      stop();
    });
  });
}

export function registerTunnelCommand(program: Command, getEnv: () => Promise<Env>): void {
  program
    .command('tunnel <host>')
    .description('通过 SSH 隧道打开 3x-ui 面板（面板只监听 VPS 本地）')
    .option('-p, --port <port>', '本地端口', '2222')
    .action(async (host: string, o: { port: string }) => {
      await openTunnel(await getEnv(), host, Number(o.port));
    });
}
