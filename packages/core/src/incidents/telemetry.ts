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
    return { ...raw, enabled: raw.enabled === true };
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
