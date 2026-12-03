import { join } from 'node:path';
import type { Vault } from '../secrets/vault.js';
import { loadPrivateKey, type SshTarget } from '../ssh/client.js';
import { readJson, writeJson } from './json-file.js';

export interface HostRecord {
  id: string;
  /** IP 或域名 */
  address: string;
  sshPort: number;
  username: string;
  auth: 'password' | 'key' | 'vault-key';
  /** auth=key 时的私钥路径（只存路径，不复制私钥内容） */
  keyPath?: string;
  /** 首次连接时记录的主机指纹（sha256 hex） */
  hostKey?: string;
  /** 主机公钥类型（例如 ssh-ed25519），写 known_hosts 用 */
  hostKeyType?: string;
  /** 主机公钥（base64），写 known_hosts 用 */
  hostKeyBase64?: string;
  /** 可选：厂商名，用于匹配平台知识 */
  provider?: string;
  /** 可选：VPS 到期日（ISO 日期 YYYY-MM-DD），常驻服务到期前提醒 */
  expiresAt?: string;
  createdAt: string;
}

interface HostsFile {
  version: 1;
  hosts: HostRecord[];
}

/** 保留：多主机部署记录放在 deployments/_plans/ 下 */
export const RESERVED_HOST_ID = '_plans';

export const hostSecretKeys = {
  sshPassword: (hostId: string) => `host/${hostId}/ssh-password`,
  keyPassphrase: (hostId: string) => `host/${hostId}/key-passphrase`,
  /** 本工具生成并管理的私钥（OpenSSH 格式文本，auth=vault-key 时使用） */
  sshPrivateKey: (hostId: string) => `host/${hostId}/ssh-private-key`,
  sshPublicKey: (hostId: string) => `host/${hostId}/ssh-public-key`,
};

export class HostStore {
  private readonly path: string;

  constructor(dir: string) {
    this.path = join(dir, 'hosts.json');
  }

  private read(): HostsFile {
    return readJson<HostsFile>(this.path, { version: 1, hosts: [] });
  }

  list(): HostRecord[] {
    return this.read().hosts;
  }

  get(id: string): HostRecord | undefined {
    return this.read().hosts.find((h) => h.id === id);
  }

  require(id: string): HostRecord {
    const h = this.get(id);
    if (!h) throw new Error(`找不到主机：${id}`);
    return h;
  }

  upsert(host: HostRecord): void {
    if (host.id === RESERVED_HOST_ID) throw new Error(`主机 id 不能使用保留名：${host.id}`);
    const file = this.read();
    const idx = file.hosts.findIndex((h) => h.id === host.id);
    if (idx >= 0) file.hosts[idx] = host;
    else file.hosts.push(host);
    writeJson(this.path, file);
  }

  remove(id: string): void {
    const file = this.read();
    file.hosts = file.hosts.filter((h) => h.id !== id);
    writeJson(this.path, file);
  }
}

/** 组装 SSH 连接参数（从密钥库取密码或私钥口令）。 */
export async function sshTargetFor(host: HostRecord, vault: Vault): Promise<SshTarget> {
  const target: SshTarget = {
    host: host.address,
    port: host.sshPort,
    username: host.username,
    knownHostKey: host.hostKey,
  };
  if (host.auth === 'password') {
    target.password = await vault.get(hostSecretKeys.sshPassword(host.id));
    if (!target.password) throw new Error(`主机 ${host.id} 缺少 SSH 密码，请重新添加主机`);
  } else if (host.auth === 'vault-key') {
    target.privateKey = await vault.get(hostSecretKeys.sshPrivateKey(host.id));
    if (!target.privateKey) throw new Error(`主机 ${host.id} 缺少 SSH 私钥（密钥库）`);
  } else {
    if (!host.keyPath) throw new Error(`主机 ${host.id} 缺少私钥路径`);
    target.privateKey = loadPrivateKey(host.keyPath);
    target.passphrase = await vault.get(hostSecretKeys.keyPassphrase(host.id));
  }
  return target;
}
