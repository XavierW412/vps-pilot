import type { UiEvent } from './types.js';

export interface RunStream {
  close(): void;
}

export interface StreamHandlers {
  /** 每次（重新）连接成功时调用。事件带 seq，重复事件由 reducer 丢弃，调用方不需要清空状态。 */
  onOpen: () => void;
  onEvent: (ev: UiEvent) => void;
  /** 连接断开（浏览器会自动重连）。 */
  onDisconnect?: () => void;
  /**
   * 连接被浏览器彻底关闭（readyState CLOSED）时询问是否继续重连；
   * 返回 false 表示放弃（例如运行已不存在）。不提供则一直重试（受最大重试数限制）。
   */
  onClosed?: (attempt: number) => Promise<boolean>;
  /** 放弃重连（onClosed 返回 false 或超过最大重试次数）。 */
  onGiveUp?: () => void;
}

export interface StreamOptions {
  make?: (url: string) => EventSource;
  /** 首次重试的等待毫秒数，之后指数退避 */
  retryMs?: number;
  maxRetryMs?: number;
  maxRetries?: number;
}

/**
 * 订阅一次运行的事件。run_end 之后服务端会关闭连接，此时不再重连。
 * EventSource 自带断线重连；连接被浏览器彻底关闭时，这里带指数退避手动重建，
 * 并设置最大重试次数兜底。
 */
export function openRunStream(url: string, h: StreamHandlers, opts: StreamOptions = {}): RunStream {
  const make = opts.make ?? ((u: string) => new EventSource(u));
  const retryMs = opts.retryMs ?? 1000;
  const maxRetryMs = opts.maxRetryMs ?? 30000;
  const maxRetries = opts.maxRetries ?? 8;
  let es: EventSource | undefined;
  let ended = false;
  let closed = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const giveUp = () => {
    closed = true;
    h.onGiveUp?.();
  };

  const connect = () => {
    if (closed || ended) return;
    es = make(url);
    es.onopen = () => {
      attempt = 0;
      h.onOpen();
    };
    es.onmessage = (m: MessageEvent) => {
      let ev: UiEvent;
      try {
        ev = JSON.parse(String(m.data)) as UiEvent;
      } catch {
        return;
      }
      if (ev.t === 'run_end') ended = true;
      h.onEvent(ev);
    };
    es.onerror = () => {
      if (ended || closed) {
        es?.close();
        return;
      }
      h.onDisconnect?.();
      if (es && es.readyState === 2) {
        es.close();
        void (async () => {
          const keep = h.onClosed ? await h.onClosed(attempt) : true;
          if (closed || ended) return;
          if (!keep || attempt >= maxRetries) return giveUp();
          const wait = Math.min(retryMs * 2 ** attempt, maxRetryMs);
          attempt += 1;
          timer = setTimeout(connect, wait);
        })();
      }
    };
  };
  connect();

  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      es?.close();
    },
  };
}
