import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import * as p from '@clack/prompts';
import {
  daysUntil,
  exportHostKey,
  fetchHostKeyInfo,
  type HostRecord,
  hostKeyFingerprint,
  hostSecretKeys,
  sshTargetFor,
} from '@vps-pilot/core';
import type { Command } from 'commander';
import pc from 'picocolors';
import type { Env } from '../env.js';
import { probeTarget, removeHostRecords } from '../host-flow.js';
import { askConfirm, askPassword, askSelect, askText, validators } from '../prompts.js';

function expandHome(path: string): string {
  return path.startsWith('~') ? join(homedir(), path.slice(1)) : resolve(path);
}

function authLabel(h: HostRecord): string {
  if (h.auth === 'password') return '密码';
  if (h.auth === 'vault-key') return '密钥（本工具管理）';
  return `私钥 ${h.keyPath}`;
}

/** 解析到期日：YYYY-MM-DD（必须是真实日期）或 none（清除）；返回 undefined 表示清除，无效时抛错。 */
export function parseExpiry(input: string): string | undefined {
  const v = input.trim();
  if (v.toLowerCase() === 'none') return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : undefined;
  if (!m || !d || d.toISOString().slice(0, 10) !== v) {
    throw new Error('日期格式应为 YYYY-MM-DD（例如 2026-12-31），清除用 none');
  }
  return v;
}

/** host list 里显示的到期信息；7 天内（含已过期）高亮。 */
export function expiryLabel(expiresAt: string | undefined, now = new Date()): string {
  if (!expiresAt) return '';
  const days = daysUntil(expiresAt, now);
  if (days === undefined) return `到期 ${expiresAt}`;
  if (days < 0) return pc.red(`已于 ${expiresAt} 到期`);
  if (days <= 7) return pc.yellow(`${expiresAt} 到期（剩 ${days} 天）`);
  return pc.dim(`${expiresAt} 到期`);
}

/** 连接测试：成功后记录主机指纹，返回是否为 root。 */
export async function testHost(
  env: Env,
  host: HostRecord,
): Promise<{ isRoot: boolean; os: string }> {
  const r = await probeTarget(await sshTargetFor(host, env.vault));
  if (!host.hostKey) env.hosts.upsert({ ...host, hostKey: r.hostKey });
  return { isRoot: r.isRoot, os: r.os };
}

/** 指纹的显示文本（纯函数，便于测试）。 */
export function fingerprintLines(
  fingerprintHex: string,
  publicKey: { type: string; base64: string },
): string[] {
  const fp = publicKey.base64
    ? hostKeyFingerprint(Buffer.from(publicKey.base64, 'base64'))
    : fingerprintHex;
  return [
    `主机指纹：${fp}`,
    `（十六进制：${fingerprintHex}）`,
    '请和 VPS 厂商控制台里的 SSH 指纹对照。',
  ];
}

/**
 * 取主机指纹（只握手，不发任何凭据）并让用户确认。
 * 确认后才发密码：避免把密码发给冒充的服务器。
 * 返回指纹信息（已存进主机记录）。
 */
export async function confirmHostFingerprint(
  address: string,
  sshPort: number,
): Promise<{ fingerprint: string; publicKey: { type: string; base64: string } }> {
  const spin = p.spinner();
  spin.start('取主机指纹（不会发送密码）…');
  let info: Awaited<ReturnType<typeof fetchHostKeyInfo>>;
  try {
    info = await fetchHostKeyInfo({ host: address, port: sshPort });
  } catch (err) {
    spin.stop(pc.red('取指纹失败'));
    throw new Error(
      `取不到主机指纹：${err instanceof Error ? err.message : String(err)}。` +
        '请检查 IP、SSH 端口是否正确，以及云厂商安全组是否放行。',
    );
  }
  spin.stop('已取到主机指纹');
  p.log.message(fingerprintLines(info.fingerprint, info.publicKey).join('\n'));
  const ok = await askConfirm('指纹对得上吗？（对不上就不要继续，会把密码发给冒充的服务器）', true);
  if (!ok) throw new Error('已取消：主机指纹没有确认');
  return { fingerprint: info.fingerprint, publicKey: info.publicKey };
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
    // 先取指纹、用户确认，再问密码：确认之前不向这台机器发送任何凭据
    const info = await confirmHostFingerprint(address, sshPort);
    host.hostKey = info.fingerprint;
    if (info.publicKey.base64) {
      host.hostKeyType = info.publicKey.type;
      host.hostKeyBase64 = info.publicKey.base64;
    }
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
          `${pc.bold(h.id)}  ${h.username}@${h.address}:${h.sshPort}  ${pc.dim(authLabel(h))}  ${expiryLabel(h.expiresAt)}`.trimEnd(),
        );
      }
    });

  host
    .command('set-expiry <id> <日期|none>')
    .description('设置 / 清除 VPS 到期日（YYYY-MM-DD；常驻服务到期前提醒）')
    .action(async (id: string, date: string) => {
      const env = await getEnv();
      const h = env.hosts.require(id);
      const expiresAt = parseExpiry(date);
      env.hosts.upsert({ ...h, expiresAt });
      p.log.success(expiresAt ? `已设置 ${id} 的到期日：${expiresAt}` : `已清除 ${id} 的到期日`);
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
      // 先把新指纹给用户看，确认后再记录并重连
      const info = await confirmHostFingerprint(h.address, h.sshPort);
      env.hosts.upsert({
        ...h,
        hostKey: info.fingerprint,
        hostKeyType: info.publicKey.type,
        hostKeyBase64: info.publicKey.base64 || h.hostKeyBase64,
      });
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
    .command('export-key <id> [path]')
    .description('导出本工具管理的 SSH 私钥，方便自己登录（默认 ~/.ssh/vps-pilot/<id>_ed25519）')
    .action(async (id: string, path?: string) => {
      const env = await getEnv();
      const h = env.hosts.require(id);
      if (h.auth !== 'vault-key') {
        throw new Error('只有由本工具管理密钥的主机才能导出（需要先部署 SSH 密钥登录）');
      }
      const r = await exportHostKey({
        host: h,
        vault: env.vault,
        path: path ? expandHome(path) : undefined,
        confirmOverwrite: (file) => askConfirm(`${file} 已存在且内容不同，覆盖吗？`, false),
      });
      if (!r.exported) {
        p.log.info('已取消，没有改动任何文件');
        return;
      }
      p.log.success(`私钥：${r.privateKeyPath}\n公钥：${r.publicKeyPath}\n配置：${r.configPath}`);
      p.log.message(
        [
          '要直接用 `ssh ' +
            id +
            '` 登录，请在你自己的 ~/.ssh/config 最开头加一行（本工具不会改它）：',
          '  Include ~/.ssh/vps-pilot/config',
          pc.yellow(
            '注意：导出的私钥没有口令，任何拿到这个文件的人都能登录这台服务器，请保管好文件权限（0600）。' +
              '需要口令可以自己执行 `ssh-keygen -p -f <私钥文件>`。',
          ),
        ].join('\n'),
      );
    });

  host
    .command('remove <id>')
    .description('删除主机及其保存的密码、部署密钥')
    .option('-y, --yes', '不再确认')
    .action(async (id: string, o: { yes?: boolean }) => {
      const env = await getEnv();
      const h = env.hosts.require(id);
      if (h.auth === 'vault-key' && !o.yes) {
        p.log.warn(
          '这会删除登录这台机器的唯一私钥；如果已关闭密码登录，删除后将无法登录。' +
            `建议先运行 vps-pilot host export-key ${id}`,
        );
        if (!(await askConfirm(`确定删除主机 ${id} 及其私钥吗？`, false))) {
          p.log.info('已取消');
          return;
        }
      }
      await removeHostRecords(env, id);
      p.log.success(`已删除主机 ${id}（本地部署记录目录保留，可手动删除）`);
    });
}
