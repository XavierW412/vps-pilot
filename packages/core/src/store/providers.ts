import { join } from 'node:path';
import { readJson, writeJson } from './json-file.js';

/**
 * 模型供应商配置（参考 CC Switch：可保存多个，一键切换当前使用的）。
 * API Key 不在这里，存在密钥库 provider/<id>/api-key。
 */
export type ProviderKind = 'anthropic' | 'openai' | 'anthropic-compatible' | 'openai-compatible';

export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  contextWindow?: number;
  maxTokens?: number;
}

export interface ProviderPreset {
  presetId: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  /** 建议的模型名（可能随厂商更新而变化，添加时允许修改） */
  suggestedModel?: string;
  note?: string;
}

/** 内置预设。模型名会随厂商更新变化，所以大多留空让用户填。 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    presetId: 'anthropic',
    name: 'Anthropic（官方）',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    suggestedModel: 'claude-sonnet-5-5',
  },
  {
    presetId: 'openai',
    name: 'OpenAI（官方）',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
  },
  {
    presetId: 'deepseek',
    name: 'DeepSeek',
    kind: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
  },
  {
    presetId: 'moonshot',
    name: 'Moonshot / Kimi',
    kind: 'openai-compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
  },
  {
    presetId: 'zhipu',
    name: '智谱 GLM',
    kind: 'openai-compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  },
  {
    presetId: 'qwen',
    name: '通义千问（阿里云百炼）',
    kind: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  },
  {
    presetId: 'openrouter',
    name: 'OpenRouter',
    kind: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
  {
    presetId: 'custom-openai',
    name: '自定义（OpenAI 兼容接口）',
    kind: 'openai-compatible',
    baseUrl: '',
  },
  {
    presetId: 'custom-anthropic',
    name: '自定义（Anthropic 兼容接口）',
    kind: 'anthropic-compatible',
    baseUrl: '',
  },
];

export const providerKeyName = (id: string) => `provider/${id}/api-key`;

interface ProvidersFile {
  version: 1;
  active: string | null;
  providers: ProviderConfig[];
}

export class ProviderStore {
  private readonly path: string;

  constructor(dir: string) {
    this.path = join(dir, 'providers.json');
  }

  private read(): ProvidersFile {
    return readJson<ProvidersFile>(this.path, { version: 1, active: null, providers: [] });
  }

  list(): ProviderConfig[] {
    return this.read().providers;
  }

  activeId(): string | null {
    return this.read().active;
  }

  active(): ProviderConfig | undefined {
    const file = this.read();
    return file.providers.find((p) => p.id === file.active);
  }

  get(id: string): ProviderConfig | undefined {
    return this.read().providers.find((p) => p.id === id);
  }

  upsert(cfg: ProviderConfig, makeActive = false): void {
    const file = this.read();
    const idx = file.providers.findIndex((p) => p.id === cfg.id);
    if (idx >= 0) file.providers[idx] = cfg;
    else file.providers.push(cfg);
    if (makeActive || !file.active) file.active = cfg.id;
    writeJson(this.path, file);
  }

  use(id: string): void {
    const file = this.read();
    if (!file.providers.some((p) => p.id === id)) throw new Error(`找不到供应商：${id}`);
    file.active = id;
    writeJson(this.path, file);
  }

  remove(id: string): void {
    const file = this.read();
    file.providers = file.providers.filter((p) => p.id !== id);
    if (file.active === id) file.active = file.providers[0]?.id ?? null;
    writeJson(this.path, file);
  }
}
