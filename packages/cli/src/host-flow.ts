import { type SshLike, SshSession, type SshTarget } from '@vps-pilot/core';
import type { Env } from './env.js';

/**
 * CLI 与本地界面共用的主机逻辑（与终端无关）。
 */

export type Connect = (target: SshTarget, readyTimeoutMs?: number) => Promise<SshLike>;

export interface ProbeResult {
  /** 服务器的主机指纹（sha256 hex） */
  hostKey: string;
  isRoot: boolean;
  os: string;
}

/** 连接测试：连上后读取指纹、是否 root、系统名。不写任何本地记录。 */
export async function probeTarget(
  target: SshTarget,
  connect: Connect = (t, ms) => SshSession.connect(t, ms),
): Promise<ProbeResult> {
  const ssh = await connect(target);
  try {
    const id = await ssh.exec('id -u', { timeoutMs: 15_000 });
    const os = await ssh.exec('. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME"', {
      timeoutMs: 15_000,
    });
    return {
      hostKey: ssh.hostKey,
      isRoot: id.stdout.trim() === '0',
      os: os.stdout.trim() || '未知系统',
    };
  } finally {
    ssh.close();
  }
}

/** 删除主机记录及其保存的密码、部署密钥（本地部署记录目录保留）。 */
export async function removeHostRecords(
  env: Pick<Env, 'hosts' | 'vault'>,
  id: string,
): Promise<void> {
  env.hosts.remove(id);
  await env.vault.deletePrefix(`host/${id}/`);
  await env.vault.deletePrefix(`deploy/${id}/`);
}
