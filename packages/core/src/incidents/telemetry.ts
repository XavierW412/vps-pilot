import { join } from 'node:path';
import { dataDir } from '../app.js';
import { readJson, writeJson } from '../store/json-file.js';

/** 错题上报设置，默认关闭。上报本身由 P10 实现。 */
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
