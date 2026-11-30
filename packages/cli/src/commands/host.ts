import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import * as p from '@clack/prompts';
import { type HostRecord, hostSecretKeys, SshSession, sshTargetFor } from '@vps-pilot/core';
import type { Command } from 'commander';
import pc from 'picocolors';
import type { Env } from '../env.js';
import { askPassword, askSelect, askText, validators } from '../prompts.js';

function expandHome(path: string): string {
  return path.startsWith('~') ? join(homedir(), path.slice(1)) : resolve(path);
}

/** 连接测试：成功后记录主机指纹，返回是否为 root。 */
export async function testHost(
  env: Env,
  host: HostRecord,
): Promise<{ isRoot: boolean; os: string }> {
  const ssh = await SshSession.connect(await sshTargetFor(host, env.vault));
  try {
    if (!host.hostKey) env.hosts.upsert({ ...host, hostKey: ssh.hostKey });
    const id = await ssh.exec('id -u', { timeoutMs: 15_000 });
    const os = await ssh.exec('. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME"', {
      timeoutMs: 15_000,
    });
    return { isRoot: id.stdout.trim() === '0', os: os.stdout.trim() || '未知系统' };
  } finally {
    ssh.close();
  }
}

export async function addHostInteractive(env: Env): Promise<HostRecord> {
  p.log.info('填写 VPS 厂商提供的信息（刚购买或刚重装系统的机器）');
  const address = await askText('IP 或域名', { validate: validators.required });
  const sshPort = Number(await askText('SSH 端口', { initial: '22', validate: validators.port }));
  const username = await askText('用户名', { initial: 'root', validate: validators.required });
  const auth = await askSelect<'password' | 'key'>('登录方式', [
    { value: 'password', label: '密码', hint: '大多数 VPS 厂商' },
    { value: 'key', label: '私钥文件', hint: 'AWS / Oracle 等云厂商' },
  ]);
  const defaultId = address
    .replace(/[^a-z0-9]+/gi, '-')
    .toLowerCase()
    .slice(0, 32);
  const id = await askText('给这台主机起个名字（之后用它指代这台机器）', {
    initial: defaultId,
    validate: (v) => validators.id(v) ?? (env.hosts.get(v) ? '这个名字已经被使用' : undefined),
  });
  const provider = await askText('厂商（可选，用于匹配平台知识，例如 oracle、aws）', {
    placeholder: '留空跳过',
  });

  const host: HostRecord = {
    id,
    address,
    sshPort,
    username,
    auth,
    provider: provider || undefined,
    createdAt: new Date().toISOString(),
  };
  if (auth === 'password') {
    await env.vault.set(hostSecretKeys.sshPassword(id), await askPassword('SSH 密码'));
  } else {
    const keyPath = expandHome(
      await askText('私钥路径', { initial: '~/.ssh/id_ed25519', validate: validators.required }),
    );
    if (!existsSync(keyPath)) throw new Error(`私钥文件不存在：${keyPath}`);
    host.keyPath = keyPath;
    const passphrase = await askPassword('私钥口令（没有就直接回车）', true);
    if (passphrase) await env.vault.set(hostSecretKeys.keyPassphrase(id), passphrase);
  }
  env.hosts.upsert(host);

  const spin = p.spinner();
  spin.start('测试 SSH 连接…');
  try {
    const r = await testHost(env, host);
    spin.stop(`连接成功：${r.os}${r.isRoot ? '' : pc.yellow('（非 root 用户，需要免密 sudo）')}`);
  } catch (err) {
    spin.stop(pc.red('连接失败'));
    p.log.warn(
      `${err instanceof Error ? err.message : String(err)}\n主机信息已保存，可稍后用 \`host test ${id}\` 重试`,
    );
  }
  return env.hosts.require(id);
}

export function registerHostCommands(program: Command, getEnv: () => Promise<Env>): void {
  const host = program.command('host').description('管理 VPS 主机');

  host
    .command('add')
    .description('添加主机（交互式）')
    .action(async () => {
      await addHostInteractive(await getEnv());
    });

  host
    .command('list')
    .description('列出主机')
    .action(async () => {
      const env = await getEnv();
      const list = env.hosts.list();
      if (!list.length) {
        p.log.info('还没有主机，用 `host add` 添加');
        return;
      }
      for (const h of list) {
        p.log.message(
          `${pc.bold(h.id)}  ${h.username}@${h.address}:${h.sshPort}  ${pc.dim(h.auth === 'password' ? '密码' : `私钥 ${h.keyPath}`)}`,
        );
      }
    });

  host
    .command('test <id>')
    .description('测试 SSH 连接')
    .action(async (id: string) => {
      const env = await getEnv();
      const r = await testHost(env, env.hosts.require(id));
      p.log.success(`连接成功：${r.os}${r.isRoot ? '' : '（非 root）'}`);
    });

  host
    .command('trust <id>')
    .description('重新信任主机指纹（重装系统后指纹会变化）')
    .action(async (id: string) => {
      const env = await getEnv();
      const h = env.hosts.require(id);
      env.hosts.upsert({ ...h, hostKey: undefined });
      const r = await testHost(env, env.hosts.require(id));
      p.log.success(`已重新记录指纹：${r.os}`);
    });

  host
    .command('password <id>')
    .description('更新保存的 SSH 密码（例如重装系统后密码变了）')
    .action(async (id: string) => {
      const env = await getEnv();
      const h = env.hosts.require(id);
      if (h.auth !== 'password') throw new Error('这台主机使用私钥登录');
      await env.vault.set(hostSecretKeys.sshPassword(id), await askPassword('新的 SSH 密码'));
      p.log.success('已更新');
    });

  host
    .command('remove <id>')
    .description('删除主机及其保存的密码、部署密钥')
    .action(async (id: string) => {
      const env = await getEnv();
      env.hosts.require(id);
      env.hosts.remove(id);
      await env.vault.deletePrefix(`host/${id}/`);
      await env.vault.deletePrefix(`deploy/${id}/`);
      p.log.success(`已删除主机 ${id}（本地部署记录目录保留，可手动删除）`);
    });
}
