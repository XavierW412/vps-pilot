import { Redactor, SshSession, sshTargetFor } from '@vps-pilot/core';
import type { Command } from 'commander';
import type { Env } from '../env.js';

/** 在 VPS 上执行一条命令（排查用）。输出里的已知密钥会被打码。 */
export async function execOnHost(
  env: Env,
  hostId: string,
  command: string,
  timeoutSec: number,
): Promise<number> {
  const host = env.hosts.require(hostId);
  const redactor = new Redactor();
  for (const key of await env.vault.list(`deploy/${host.id}/`)) {
    redactor.add(key.split('/').pop() ?? key, await env.vault.get(key));
  }
  for (const key of await env.vault.list(`host/${host.id}/`)) {
    redactor.add(key.split('/').pop() ?? key, await env.vault.get(key));
  }
  const ssh = await SshSession.connect(await sshTargetFor(host, env.vault));
  try {
    const id = await ssh.exec('id -u', { timeoutMs: 15_000 });
    const shell = id.stdout.trim() === '0' ? 'bash -s' : 'sudo -n bash -s';
    const res = await ssh.exec(shell, {
      stdin: `export LC_ALL=C\n{\n${command}\n} </dev/null\n`,
      timeoutMs: timeoutSec * 1000,
      onStdout: (s) => process.stdout.write(redactor.redact(s)),
      onStderr: (s) => process.stderr.write(redactor.redact(s)),
    });
    if (res.code === null) {
      process.stderr.write(res.disconnected ? '\n[连接断开]\n' : '\n[超时]\n');
      return 124;
    }
    return res.code;
  } finally {
    ssh.close();
  }
}

export function registerExecCommand(program: Command, getEnv: () => Promise<Env>): void {
  program
    .command('exec <host> <command...>')
    .description('在 VPS 上执行命令并显示输出（排查用；输出里的密钥会打码）')
    .option('-t, --timeout <sec>', '超时秒数', '120')
    .passThroughOptions()
    .action(async (host: string, command: string[], o: { timeout: string }) => {
      process.exitCode = await execOnHost(
        await getEnv(),
        host,
        command.join(' '),
        Number(o.timeout),
      );
    });
}
