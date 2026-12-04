import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildDeliveryBundle,
  buildZip,
  DELIVERY_DIRS,
  type DeliveryBundleResult,
  type DeliveryHostInfo,
  type DeliveryPort,
  deliveryDir,
  deliveryNameFor,
  entriesFromOutputs,
  fingerprintOf,
  hostSecretKeys,
  knownHostsLine,
  type LoadedScheme,
  layoutFor,
  openPorts,
  type Plan,
  renderServerInfo,
  renderSshConfigBlock,
  sshPortFor,
  type ZipEntry,
} from '@vps-pilot/core';
import QRCode from 'qrcode';
import type { Env } from './env.js';
import { defaultInputsOf } from './web/run-flow.js';

/** 部署状态里需要的最小字段。 */
export interface BundleState {
  planName: string;
  hosts: Record<string, string>;
  schemeId: string;
}

/** 生成二维码 PNG。 */
async function writeQrPng(link: string, file: string): Promise<void> {
  await QRCode.toFile(file, link, { width: 512, margin: 1 });
}

/** 面板凭据（3x-ui 只监听 127.0.0.1）：方案里没有面板时返回 undefined。 */
async function panelOf(
  env: Env,
  hostId: string,
  schemeIds: string[],
): Promise<{ port: number; basePath: string; username: string; password: string } | undefined> {
  for (const schemeId of schemeIds) {
    const get = async (name: string) => env.vault.get(`deploy/${hostId}/${schemeId}/${name}`);
    const [port, basePath, username, password] = await Promise.all([
      get('panelPort'),
      get('panelBasePath'),
      get('panelUsername'),
      get('panelPassword'),
    ]);
    if (port && basePath && username && password) {
      return { port: Number(port), basePath, username, password };
    }
  }
  return undefined;
}

/**
 * 按部署状态生成交付包：私钥、ssh_config、known_hosts、服务器信息、客户端配置、二维码、README。
 * 出错不抛异常（交付包是额外的产物，不该让部署失败）。
 */
export async function buildBundleForState(
  env: Env,
  state: BundleState,
  opts: { outputsDir?: string; dir?: string } = {},
): Promise<DeliveryBundleResult> {
  const name = deliveryNameFor(state);
  const dir = opts.dir ?? deliveryDir(name);
  const hosts: DeliveryHostInfo[] = [];
  const privateKeys: Record<string, { privateKey: string; publicKey?: string }> = {};

  for (const [role, hostId] of Object.entries(state.hosts)) {
    const host = env.hosts.get(hostId);
    if (!host) continue;
    hosts.push({
      id: host.id,
      role,
      address: host.address,
      sshPort: host.sshPort,
      username: host.username,
      hostKey:
        host.hostKeyType && host.hostKeyBase64
          ? { type: host.hostKeyType, base64: host.hostKeyBase64 }
          : undefined,
      panel: await panelOf(env, hostId, [state.schemeId, 'single-3xui']),
    });
    if (host.auth === 'vault-key') {
      const privateKey = await env.vault.get(hostSecretKeys.sshPrivateKey(hostId));
      if (privateKey) {
        privateKeys[hostId] = {
          privateKey,
          publicKey: await env.vault.get(hostSecretKeys.sshPublicKey(hostId)),
        };
      }
    }
  }

  const outputsDir = opts.outputsDir;
  return buildDeliveryBundle({
    planName: name,
    hosts,
    privateKeys,
    outputsDir,
    entries: outputsDir ? entriesFromOutputs(outputsDir) : undefined,
    dir,
    qrPng: writeQrPng,
  });
}

export interface ServerInfoHostView {
  id: string;
  role: string;
  address: string;
  sshPort: number;
  username: string;
  auth: string;
  hostKeyFingerprint?: string;
  hasVaultPrivateKey: boolean;
  ports: DeliveryPort[];
  panel?: {
    port: number;
    basePath: string;
    username: string;
    tunnelCommand: string;
    localUrl: string;
  };
}

/** 收集计划下每台主机的展示与打包信息（内部含凭据供 ZIP 用，对外 view() 会剔除密码与私钥）。 */
export async function collectPlanDeliveryInfo(
  env: Env,
  plan: Plan,
  scheme: LoadedScheme,
  outputsDir: string,
) {
  const layout = layoutFor(plan);
  const inputs = { ...defaultInputsOf(scheme.def), ...plan.inputs };
  const portsByRole = openPorts(plan, inputs, scheme.def.capabilities.protocols);
  const hosts: DeliveryHostInfo[] = [];
  const hostViews: ServerInfoHostView[] = [];
  const privateKeys: Record<string, { privateKey: string; publicKey?: string }> = {};

  for (const role of layout.roles) {
    const hostId = layout.hosts[role] as string;
    const host = env.hosts.get(hostId);
    if (!host) continue;
    const rp = portsByRole[role] ?? { tcp: [], udp: [], cloudflareOnly: [] };
    const cfSet = new Set(rp.cloudflareOnly);
    const hostSshPort = sshPortFor(plan.security, host.id);
    const ports: DeliveryPort[] = [
      ...rp.tcp.map((port) => ({
        proto: 'TCP' as const,
        port,
        purpose:
          port === hostSshPort || port === host.sshPort
            ? 'SSH'
            : cfSet.has(port)
              ? 'CDN 回源（只需对 Cloudflare 开放）'
              : '节点入站',
      })),
      ...rp.udp.map((port) => ({
        proto: 'UDP' as const,
        port,
        purpose: 'Hysteria2 入站',
      })),
      ...(rp.udpRanges ?? []).map((range) => ({
        proto: 'UDP' as const,
        port: range,
        purpose: 'Hysteria2 端口跳跃（UDP 段）',
      })),
    ];
    const panel = await panelOf(env, hostId, [plan.scheme, 'single-3xui']);
    const hostKey =
      host.hostKeyType && host.hostKeyBase64
        ? { type: host.hostKeyType, base64: host.hostKeyBase64 }
        : undefined;
    let hasVaultPrivateKey = false;
    if (host.auth === 'vault-key') {
      const privateKey = await env.vault.get(hostSecretKeys.sshPrivateKey(hostId));
      if (privateKey) {
        hasVaultPrivateKey = true;
        privateKeys[hostId] = {
          privateKey,
          publicKey: await env.vault.get(hostSecretKeys.sshPublicKey(hostId)),
        };
      }
    }
    hosts.push({
      id: host.id,
      role,
      address: host.address,
      sshPort: host.sshPort,
      username: host.username,
      hostKey,
      panel,
      ports,
    });
    hostViews.push({
      id: host.id,
      role,
      address: host.address,
      sshPort: host.sshPort,
      username: host.username,
      auth: host.auth,
      hostKeyFingerprint: hostKey ? fingerprintOf(hostKey) : undefined,
      hasVaultPrivateKey,
      ports,
      panel: panel
        ? {
            port: panel.port,
            basePath: panel.basePath,
            username: panel.username,
            tunnelCommand: `vps-pilot tunnel ${host.id}`,
            localUrl: `http://127.0.0.1:2222/${panel.basePath.replace(/^\//, '')}/`,
          }
        : undefined,
    });
  }

  const entries = existsSync(outputsDir) ? entriesFromOutputs(outputsDir) : [];
  return { hosts, hostViews, privateKeys, entries };
}

/** 打包下载服务器信息 ZIP（includePrivateKeys 为 true 时才包含私钥与面板凭据.txt）。 */
export async function buildServerInfoZip(
  env: Env,
  plan: Plan,
  scheme: LoadedScheme,
  outputsDir: string,
  includePrivateKeys: boolean,
): Promise<Buffer> {
  const { hosts, privateKeys, entries } = await collectPlanDeliveryInfo(
    env,
    plan,
    scheme,
    outputsDir,
  );
  const now = new Date();
  const zipEntries: ZipEntry[] = [];

  const sshBlocks = hosts.map((h) =>
    renderSshConfigBlock({
      id: h.id,
      address: h.address,
      port: h.sshPort,
      username: h.username,
      identityFile: includePrivateKeys
        ? `${DELIVERY_DIRS.keys}/${h.id}_ed25519`
        : `~/.ssh/vps-pilot/${h.id}_ed25519`,
      hostKeyAlias: h.id,
    }),
  );
  zipEntries.push({
    name: 'ssh_config',
    data: `# 由 vps-pilot 生成：每台主机的 SSH 登录参数。\n\n${sshBlocks.join('\n').replace(/\n+$/, '')}\n`,
  });

  const known = ['# 由 vps-pilot 生成：SSH 主机公钥（标准 known_hosts 格式）。', ''];
  for (const h of hosts) {
    if (h.hostKey) known.push(knownHostsLine(h.id, h.sshPort, h.hostKey));
  }
  zipEntries.push({ name: 'known_hosts', data: `${known.join('\n').replace(/\n+$/, '')}\n` });

  zipEntries.push({
    name: '服务器信息.md',
    data: renderServerInfo({ planName: plan.name, hosts, outputsDir, entries }, entries, now),
  });

  if (existsSync(outputsDir)) {
    for (const d of readdirSync(outputsDir, { withFileTypes: true })) {
      if (!d.isFile() || d.name.startsWith('.') || d.name === 'entries.json') continue;
      zipEntries.push({
        name: `${DELIVERY_DIRS.clients}/${d.name}`,
        data: readFileSync(join(outputsDir, d.name)),
      });
    }
  }

  if (includePrivateKeys) {
    for (const [hostId, key] of Object.entries(privateKeys)) {
      zipEntries.push({
        name: `${DELIVERY_DIRS.keys}/${hostId}_ed25519`,
        data: key.privateKey.endsWith('\n') ? key.privateKey : `${key.privateKey}\n`,
      });
      if (key.publicKey) {
        zipEntries.push({
          name: `${DELIVERY_DIRS.keys}/${hostId}_ed25519.pub`,
          data: `${key.publicKey.trim()}\n`,
        });
      }
    }
    const panelHosts = hosts.filter((h) => h.panel);
    if (panelHosts.length) {
      const lines = ['# 3x-ui 面板凭据（敏感，请勿分享）', ''];
      for (const h of panelHosts) {
        const panel = h.panel as NonNullable<DeliveryHostInfo['panel']>;
        lines.push(
          `## ${h.id}（${h.address}）`,
          '',
          `- 用户名：${panel.username}`,
          `- 密码：${panel.password}`,
          `- 面板端口：${panel.port}（只监听 VPS 的 127.0.0.1，外部访问不了）`,
          `- 访问方式：先在本机执行 \`vps-pilot tunnel ${h.id}\`，再打开 http://127.0.0.1:2222/${panel.basePath.replace(/^\//, '')}/`,
          '',
        );
      }
      zipEntries.push({ name: '面板凭据.txt', data: `${lines.join('\n')}` });
    }
  }

  return buildZip(zipEntries, now);
}
