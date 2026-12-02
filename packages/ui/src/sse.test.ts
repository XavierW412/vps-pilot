import { describe, expect, it, vi } from 'vitest';
import { openRunStream } from './sse.js';
import type { UiEvent, UiEventBody } from './types.js';

class FakeES {
  static all: FakeES[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((m: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeES.all.push(this);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

const make = (u: string) => new FakeES(u) as unknown as EventSource;
const msg = (ev: UiEventBody) => ({ data: JSON.stringify({ ...ev, seq: 1 }) }) as MessageEvent;

describe('openRunStream', () => {
  it('转发事件、忽略坏数据，连接成功通知 onOpen', () => {
    FakeES.all = [];
    const events: UiEvent[] = [];
    const onOpen = vi.fn();
    openRunStream('/x', { onOpen, onEvent: (e) => events.push(e) }, { make });
    const es = FakeES.all[0] as FakeES;
    es.onopen?.();
    es.onmessage?.({ data: 'not json' } as MessageEvent);
    es.onmessage?.(msg({ t: 'info', message: 'hi' }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(events).toEqual([{ t: 'info', message: 'hi', seq: 1 }]);
  });

  it('连接被彻底关闭后重建；run_end 之后不再重连', async () => {
    vi.useFakeTimers();
    FakeES.all = [];
    const onDisconnect = vi.fn();
    const s = openRunStream(
      '/x',
      { onOpen: () => {}, onEvent: () => {}, onDisconnect },
      { make, retryMs: 100 },
    );
    const first = FakeES.all[0] as FakeES;
    first.readyState = 2;
    first.onerror?.();
    expect(onDisconnect).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(FakeES.all).toHaveLength(2);

    const second = FakeES.all[1] as FakeES;
    second.onmessage?.(msg({ t: 'run_end', ok: true, outputsReady: true }));
    second.readyState = 2;
    second.onerror?.();
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeES.all).toHaveLength(2);
    expect(second.closed).toBe(true);
    s.close();
    vi.useRealTimers();
  });

  it('onClosed 返回 false 时放弃重连并通知', async () => {
    vi.useFakeTimers();
    FakeES.all = [];
    const onGiveUp = vi.fn();
    openRunStream(
      '/x',
      { onOpen: () => {}, onEvent: () => {}, onClosed: async () => false, onGiveUp },
      { make, retryMs: 10 },
    );
    const es = FakeES.all[0] as FakeES;
    es.readyState = 2;
    es.onerror?.();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect(FakeES.all).toHaveLength(1);
    vi.useRealTimers();
  });

  it('指数退避，超过最大重试次数后放弃', async () => {
    vi.useFakeTimers();
    FakeES.all = [];
    const onGiveUp = vi.fn();
    openRunStream(
      '/x',
      { onOpen: () => {}, onEvent: () => {}, onGiveUp },
      { make, retryMs: 100, maxRetries: 2 },
    );
    const fail = async (wait: number) => {
      const es = FakeES.all[FakeES.all.length - 1] as FakeES;
      es.readyState = 2;
      es.onerror?.();
      await vi.advanceTimersByTimeAsync(wait);
    };
    await fail(99);
    expect(FakeES.all).toHaveLength(1); // 第一次等待 100ms，还没重连
    await vi.advanceTimersByTimeAsync(5);
    expect(FakeES.all).toHaveLength(2);
    await fail(199); // 第二次等待 200ms
    expect(FakeES.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5);
    expect(FakeES.all).toHaveLength(3);
    await fail(10);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect(FakeES.all).toHaveLength(3);
    vi.useRealTimers();
  });
});
