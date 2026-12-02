import { afterEach, describe, expect, it, vi } from 'vitest';

const logs: string[] = [];
vi.mock('@clack/prompts', () => ({
  log: {
    success: (m: string) => logs.push(m),
    info: (m: string) => logs.push(m),
    warn: (m: string) => logs.push(m),
    error: (m: string) => logs.push(m),
  },
}));
vi.mock('../web/open-browser.js', () => ({ openBrowser: async () => true }));

let activeRun: unknown;
let finishRun: () => void = () => {};
const closeOrder: string[] = [];
vi.mock('../web/server.js', () => ({
  startUiServer: async () => ({
    port: 1,
    url: 'http://127.0.0.1:1/auth?token=t',
    deps: { runs: { activeRun: () => activeRun } },
    close: async () => {
      closeOrder.push('close-start');
      if (activeRun) await new Promise<void>((r) => (finishRun = r));
      closeOrder.push('close-end');
    },
  }),
}));

import { runUi } from './ui.js';

afterEach(() => {
  logs.length = 0;
  closeOrder.length = 0;
  activeRun = undefined;
  vi.restoreAllMocks();
});

const tick = () => new Promise((r) => setTimeout(r, 10));

describe('runUi 的 Ctrl+C', () => {
  it('没有运行：第一次 SIGINT 直接关闭', async () => {
    const done = runUi({} as never, { open: false });
    await tick();
    process.emit('SIGINT');
    await done;
    expect(logs.some((l) => l.includes('正在关闭'))).toBe(true);
    expect(closeOrder).toEqual(['close-start', 'close-end']);
  });

  it('有活动运行：打印与 CLI 相同的提示，等运行结束才返回；第二次 SIGINT 强制 exit(130)', async () => {
    activeRun = { runId: 'r' };
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    let returned = false;
    const done = runUi({} as never, { open: false }).then(() => {
      returned = true;
    });
    await tick();
    process.emit('SIGINT');
    await tick();
    expect(
      logs.some((l) => l.includes('当前步骤结束后保存进度并停止（再按一次 Ctrl+C 强制退出）')),
    ).toBe(true);
    expect(returned).toBe(false);
    expect(exit).not.toHaveBeenCalled();
    process.emit('SIGINT');
    expect(exit).toHaveBeenCalledWith(130);
    finishRun();
    await done;
    expect(returned).toBe(true);
    expect(closeOrder).toEqual(['close-start', 'close-end']);
  });

  it('有活动运行：第二次 SIGTERM 强制 exit(143)，与 SIGINT 对称', async () => {
    activeRun = { runId: 'r' };
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const done = runUi({} as never, { open: false });
    await tick();
    process.emit('SIGTERM');
    await tick();
    expect(exit).not.toHaveBeenCalled();
    process.emit('SIGTERM');
    expect(exit).toHaveBeenCalledWith(143);
    finishRun();
    await done;
  });
});
