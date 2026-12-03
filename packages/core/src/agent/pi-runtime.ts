import { Agent, type AgentTool } from '@earendil-works/pi-agent-core';
import {
  type Api,
  createModels,
  createProvider,
  type Model,
  type ProviderStreams,
} from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { APP_NAME, APP_REPO_URL } from '../app.js';
import type { ProviderConfig } from '../store/providers.js';
import type { AgentRunOptions, AgentRunResult, AgentRuntime, AgentToolSpec } from './runtime.js';

function apiFor(kind: ProviderConfig['kind']): { api: Api; streams: ProviderStreams } {
  return kind === 'anthropic' || kind === 'anthropic-compatible'
    ? { api: 'anthropic-messages', streams: anthropicMessagesApi() }
    : { api: 'openai-completions', streams: openAICompletionsApi() };
}

/** 用用户配置的供应商构建 pi 的 Models 集合和模型对象。 */
export function buildPiModel(cfg: ProviderConfig, apiKey: string) {
  const { api, streams } = apiFor(cfg.kind);
  const model: Model<Api> = {
    id: cfg.model,
    name: cfg.model,
    api,
    provider: cfg.id,
    baseUrl: cfg.baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: cfg.contextWindow ?? 128_000,
    maxTokens: cfg.maxTokens ?? 8_192,
  };
  const provider = createProvider({
    id: cfg.id,
    name: cfg.name,
    baseUrl: cfg.baseUrl,
    auth: {
      apiKey: {
        name: `${cfg.name} API key`,
        resolve: async () => ({ auth: { apiKey }, source: APP_NAME }),
      },
    },
    models: [model],
    api: streams,
  });
  const models = createModels();
  models.setProvider(provider);
  return { models, model };
}

function toPiTool(spec: AgentToolSpec): AgentTool {
  return {
    name: spec.name,
    label: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    executionMode: 'sequential',
    execute: async (_id, params, signal) => {
      const out = await spec.execute((params ?? {}) as Record<string, unknown>, signal);
      return {
        content: [{ type: 'text', text: out.text }],
        details: {},
        terminate: out.terminate,
      };
    },
  };
}

/** 基于 pi（@earendil-works/pi-agent-core）的运行时。 */
export class PiRuntime implements AgentRuntime {
  readonly name = 'pi';

  constructor(
    private readonly cfg: ProviderConfig,
    private readonly apiKey: string,
  ) {}

  /** 模型的 API Key 不能出现在日志、错题本或给模型的文本里。 */
  redactValues(): string[] {
    return [this.apiKey];
  }

  async run(opts: AgentRunOptions): Promise<AgentRunResult> {
    if (opts.signal?.aborted) return { stopReason: 'aborted', turns: 0 };
    const { models, model } = buildPiModel(this.cfg, this.apiKey);
    let turns = 0;
    let terminated = false;
    let hitMaxTurns = false;
    let lastError: string | undefined;

    const agent = new Agent({
      initialState: {
        systemPrompt: opts.systemPrompt,
        model,
        thinkingLevel: 'off',
        tools: opts.tools.map(toPiTool),
      },
      streamFn: models.streamSimple.bind(models),
      toolExecution: 'sequential',
      identity: { attribution: { name: APP_NAME, url: APP_REPO_URL } },
      afterToolCall: async ({ result }) => {
        if ((result as { terminate?: boolean }).terminate) terminated = true;
        return undefined;
      },
      finishTurn: async ({ message }) => {
        turns++;
        if (message.stopReason === 'error') lastError = message.errorMessage;
        if (turns >= opts.maxTurns && !terminated) {
          hitMaxTurns = true;
          return { action: 'end' };
        }
        return undefined;
      },
    });

    const unsubscribe = agent.subscribe((event) => {
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        for (const block of event.message.content) {
          if (block.type === 'text' && block.text.trim()) {
            opts.onEvent?.({ type: 'text', text: block.text });
          }
        }
      } else if (event.type === 'tool_execution_start') {
        opts.onEvent?.({ type: 'tool_start', name: event.toolName, args: event.args });
      } else if (event.type === 'tool_execution_end') {
        const text = event.result.content
          .map((c: { type: string; text?: string }) => (c.type === 'text' ? (c.text ?? '') : ''))
          .join('\n');
        opts.onEvent?.({ type: 'tool_end', name: event.toolName, isError: event.isError, text });
      }
    });

    const onAbort = () => agent.abort();
    opts.signal?.addEventListener('abort', onAbort);
    try {
      await agent.prompt(opts.userPrompt);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      unsubscribe();
      opts.signal?.removeEventListener('abort', onAbort);
    }

    if (opts.signal?.aborted) return { stopReason: 'aborted', turns };
    if (terminated) return { stopReason: 'terminated', turns };
    if (lastError) {
      opts.onEvent?.({ type: 'error', message: lastError });
      return { stopReason: 'error', error: lastError, turns };
    }
    if (hitMaxTurns) return { stopReason: 'max_turns', turns };
    return { stopReason: 'done', turns };
  }
}

/**
 * 测试供应商配置：能否连通，以及能否正确调用工具（agent 完全依赖工具调用）。
 */
export async function testProvider(
  cfg: ProviderConfig,
  apiKey: string,
): Promise<{ ok: boolean; detail: string }> {
  let received: string | null = null;
  const runtime = new PiRuntime(cfg, apiKey);
  const result = await runtime.run({
    systemPrompt: 'You are a connectivity test. Always use the provided tool.',
    userPrompt: 'Call the tool `report_number` with value 42. Do not answer in text.',
    maxTurns: 2,
    tools: [
      {
        name: 'report_number',
        description: 'Report a number back to the caller.',
        parameters: {
          type: 'object',
          properties: { value: { type: 'number' } },
          required: ['value'],
        },
        execute: async (args) => {
          received = String(args.value);
          return { text: 'ok', terminate: true };
        },
      },
    ],
  });
  if (result.stopReason === 'error') return { ok: false, detail: `请求失败：${result.error}` };
  if (received === null)
    return { ok: false, detail: '模型没有调用工具（不支持工具调用的模型无法使用）' };
  if (received !== '42') return { ok: false, detail: `工具参数不正确（收到 ${received}）` };
  return { ok: true, detail: '连接正常，工具调用正常' };
}
