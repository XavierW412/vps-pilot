import { describe, expect, it } from 'vitest';
import {
  appleScriptString,
  macosScript,
  type SpawnFn,
  SystemNotifier,
  WINDOWS_BODY_ENV,
  WINDOWS_SCRIPT,
  WINDOWS_TITLE_ENV,
} from './notify.js';

function recorder(code: number | null = 0) {
  const calls: Array<{ cmd: string; args: string[]; env?: Record<string, string> }> = [];
  const run: SpawnFn = async (cmd, args, env) => {
    calls.push({ cmd, args, env });
    return { code };
  };
  return { calls, run };
}

describe('SystemNotifier', () => {
  it('Linux：notify-send，参数数组', async () => {
    const { calls, run } = recorder();
    const n = new SystemNotifier('linux', run);
    await n.notify('标题 -x', '正文\n第二行');
    expect(calls).toEqual([
      {
        cmd: 'notify-send',
        args: ['--app-name=vps-pilot', '--', '标题 -x', '正文 第二行'],
        env: undefined,
      },
    ]);
    expect(n.lastDelivered).toBe(true);
  });

  it('Linux：没有 notify-send 时不报错', async () => {
    const { run } = recorder(null);
    const n = new SystemNotifier('linux', run);
    await expect(n.notify('a', 'b')).resolves.toBeUndefined();
    expect(n.lastDelivered).toBe(false);
  });

  it('macOS：osascript -e，转义反斜杠和双引号', async () => {
    const { calls, run } = recorder();
    await new SystemNotifier('darwin', run).notify('a"b', 'c\\d "e"');
    expect(calls[0]?.cmd).toBe('osascript');
    expect(calls[0]?.args).toEqual([
      '-e',
      'display notification "c\\\\d \\"e\\"" with title "a\\"b"',
    ]);
  });

  it('macOS：注入尝试只会成为字符串内容', () => {
    const s = macosScript('t', '" & do shell script "rm -rf ~" & "');
    expect(s).toBe(
      'display notification "\\" & do shell script \\"rm -rf ~\\" & \\"" with title "t"',
    );
    expect(appleScriptString('a\\')).toBe('"a\\\\"');
  });

  it('Windows：标题和正文走环境变量，命令文本不含它们', async () => {
    const { calls, run } = recorder();
    await new SystemNotifier('win32', run).notify("T'itle $(calc)", 'B"ody; Remove-Item x');
    const c = calls[0];
    expect(c?.cmd).toBe('powershell.exe');
    expect(c?.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(c?.args[3]).toBe(WINDOWS_SCRIPT);
    expect(c?.args.join(' ')).not.toContain('calc');
    expect(c?.args.join(' ')).not.toContain('Remove-Item');
    expect(c?.env).toEqual({
      [WINDOWS_TITLE_ENV]: "T'itle $(calc)",
      [WINDOWS_BODY_ENV]: 'B"ody; Remove-Item x',
    });
    expect(WINDOWS_SCRIPT).toContain('NotifyIcon');
  });

  it('执行器抛错也不向外抛', async () => {
    const n = new SystemNotifier('linux', async () => {
      throw new Error('boom');
    });
    await expect(n.notify('a', 'b')).resolves.toBeUndefined();
    expect(n.lastDelivered).toBe(false);
  });
});
