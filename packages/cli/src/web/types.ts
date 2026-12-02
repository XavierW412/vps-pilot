import type { IncomingMessage, ServerResponse } from 'node:http';
import { Redactor } from '@vps-pilot/core';
import type { Env } from '../env.js';
import type { Connect } from '../host-flow.js';
import type { RunManager } from './runs.js';
import type { WizardManager } from './web-wizard.js';

/** 带 HTTP 状态码和错误码的错误；路由里抛出，由 server 转成 `{ error: { code, message } }`。 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** 界面后端的依赖（测试可注入假的 SSH 连接和剧本根）。 */
export interface UiDeps {
  env: Env;
  runs: RunManager;
  wizards: WizardManager;
  /** SSH 连接工厂；默认真实 SSH */
  connect?: Connect;
  /** 只握手取主机指纹（不发凭据）；默认真实 SSH */
  fetchHostKey?: (target: { host: string; port: number }) => Promise<string>;
  /** 剧本根目录；默认随包内置 */
  playbooksRoot?: string;
}

export interface RouteCtx {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  /** 读取并解析 JSON 请求体（空体返回 {}）；超过 1 MB 抛 413，非 JSON 抛 400 */
  body(): Promise<Record<string, unknown>>;
  json(status: number, data: unknown): void;
  noContent(): void;
}

export type Handler = (ctx: RouteCtx) => Promise<void> | void;

export interface Route {
  method: string;
  pattern: string;
  handler: Handler;
}

export type Router = {
  add(method: string, pattern: string, handler: Handler): void;
};

/** 把后端自己产生的错误信息脱敏（已知密钥值 + 按格式识别的凭据）。 */
export function safeMessage(err: unknown, redactor: Redactor = new Redactor()): string {
  return redactor.redact(err instanceof Error ? err.message : String(err));
}

export function requireString(
  body: Record<string, unknown>,
  key: string,
  opts: { optional?: boolean } = {},
): string | undefined {
  const v = body[key];
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return undefined;
    throw new HttpError(400, 'E_BAD_REQUEST', `缺少字段：${key}`);
  }
  if (typeof v !== 'string') throw new HttpError(400, 'E_BAD_REQUEST', `字段 ${key} 应为字符串`);
  return v;
}
