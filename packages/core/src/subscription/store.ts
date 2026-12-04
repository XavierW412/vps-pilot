import { join } from 'node:path';
import { readJson, writeJson } from '../store/json-file.js';

export interface SubscriptionDeviceRecord {
  /** kebab/slug 或短随机 id */
  id: string;
  /** 用户取的设备名，如 "iphone"、"macbook"（唯一） */
  name: string;
  /** 关联的计划名或单机 hostId */
  target: string;
  /** sha256 hex（64位），绝不存明文 token */
  tokenHash: string;
  createdAt: string;
  rotatedAt?: string;
}

export interface SubscriptionPublishedRecord {
  updatedAt: string;
  entryCount: number;
  expireUnix?: number;
}

export interface SubscriptionConfig {
  version: 1;
  domain: string;
  /** 如 sub-a1b2c3d4.example.com */
  hostname: string;
  zoneId: string;
  accountId: string;
  kvNamespaceId: string;
  /** KV 命名空间标题（每个订阅实例一个，避免多台机器共用同一个 KV 互相覆盖） */
  kvTitle?: string;
  /** 默认 'vps-pilot-sub' */
  workerName: string;
  createdAt: string;
  published: Record<string, SubscriptionPublishedRecord>;
  devices: SubscriptionDeviceRecord[];
}

/** 本地订阅托管配置：<dataDir>/subscription.json（权限 0600，仅存非敏感元数据）。 */
export class SubscriptionStore {
  readonly path: string;

  constructor(dataDir: string) {
    this.path = join(dataDir, 'subscription.json');
  }

  load(): SubscriptionConfig | null {
    return readJson<SubscriptionConfig | null>(this.path, null);
  }

  require(): SubscriptionConfig {
    const cfg = this.load();
    if (!cfg) {
      throw new Error('尚未初始化 Cloudflare 订阅托管，请先运行初始化');
    }
    return cfg;
  }

  save(config: SubscriptionConfig): void {
    writeJson(this.path, config, 0o600);
  }
}
