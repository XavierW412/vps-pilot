import {
  buildDeliveryBundle,
  type DeliveryBundleResult,
  type DeliveryHostInfo,
  deliveryDir,
  deliveryNameFor,
  entriesFromOutputs,
  hostSecretKeys,
} from '@vps-pilot/core';
import QRCode from 'qrcode';
import type { Env } from './env.js';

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
