import { join } from 'node:path';
import { dataDir } from '../app.js';
import { readJson, writeJson } from '../store/json-file.js';

/** 错题上报设置，默认关闭。上报流程见 uploader.ts。 */
export interface TelemetrySettings {
  enabled: boolean;
  endpoint?: string;
  lastUploadAt?: string;
}

export class TelemetryStore {
  private readonly path: string;
  constructor(dir: string = dataDir()) {
    this.path = join(dir, 'telemetry.json');
  }

  get(): TelemetrySettings {
    const raw = readJson<Partial<TelemetrySettings>>(this.path, {});
    // 配置文件可能被手动改过：地址不合规（非 https 等）视为未配置，并规范化末尾斜杠
    const { endpoint: rawEndpoint, ...rest } = raw;
    const endpoint =
      typeof rawEndpoint === 'string' ? tryNormalizeEndpoint(rawEndpoint) : undefined;
    return { ...rest, enabled: raw.enabled === true, ...(endpoint ? { endpoint } : {}) };
  }

  set(patch: Partial<TelemetrySettings>): TelemetrySettings {
    const next = { ...this.get(), ...patch };
    writeJson(this.path, next);
    return next;
  }
}

/** 上报地址只接受 https；返回规范化后的地址（去掉末尾 /）。 */
export function normalizeEndpoint(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error(`不是有效的地址：${raw}`);
  }
  if (u.protocol !== 'https:') throw new Error('上报地址只接受 https://');
  if (u.username || u.password) throw new Error('上报地址里不能带用户名或密码');
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/+$/, '');
}

/** 同 normalizeEndpoint，但不合规时返回 undefined 而不是抛错。 */
export function tryNormalizeEndpoint(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return normalizeEndpoint(raw);
  } catch {
    return undefined;
  }
}
