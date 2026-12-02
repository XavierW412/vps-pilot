/**
 * 桌面通知（跨平台）。所有外部命令都用参数数组传递，不经 shell；
 * 通知失败 / 没有通知程序时不报错，只返回 false（由调用方把记录写进 notifications.jsonl）。
 */
import { spawn } from 'node:child_process';

export interface Notifier {
  /** 发送桌面通知；失败时不抛错 */
  notify(title: string, body: string): Promise<void>;
  /** 最近一次是否真的弹出了（可选；没有则视为已发送） */
  readonly lastDelivered?: boolean;
}

export interface SpawnResult {
  /** 进程退出码；无法启动（命令不存在）时为 null */
  code: number | null;
  error?: string;
}

/** 可注入的进程执行器（测试用）：env 会合并到当前环境变量上。 */
export type SpawnFn = (
  cmd: string,
  args: string[],
  env?: Record<string, string>,
) => Promise<SpawnResult>;

export const defaultSpawn: SpawnFn = (cmd, args, env) =>
  new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, {
        stdio: 'ignore',
        windowsHide: true,
        env: env ? { ...process.env, ...env } : process.env,
        timeout: 30_000,
      });
      child.once('error', (err) => resolve({ code: null, error: err.message }));
      child.once('close', (code) => resolve({ code }));
    } catch (err) {
      resolve({ code: null, error: err instanceof Error ? err.message : String(err) });
    }
  });

/** 去掉控制字符（换行等），避免破坏通知文本；保留可见字符。 */
const flatten = (s: string) =>
  Array.from(s, (c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c))
    .join('')
    .replace(/ {2,}/g, ' ')
    .trim();

/** AppleScript 字符串字面量里只需要转义反斜杠和双引号。 */
export function appleScriptString(s: string): string {
  return `"${flatten(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function macosScript(title: string, body: string): string {
  return `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}`;
}

/** Windows：标题和正文通过环境变量传入，脚本文本是固定的（不拼接任何用户内容）。 */
export const WINDOWS_TITLE_ENV = 'VPS_PILOT_NOTIFY_TITLE';
export const WINDOWS_BODY_ENV = 'VPS_PILOT_NOTIFY_BODY';
export const WINDOWS_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '$n = New-Object System.Windows.Forms.NotifyIcon',
  '$n.Icon = [System.Drawing.SystemIcons]::Warning',
  '$n.Visible = $true',
  `$n.ShowBalloonTip(10000, $env:${WINDOWS_TITLE_ENV}, $env:${WINDOWS_BODY_ENV}, [System.Windows.Forms.ToolTipIcon]::Warning)`,
  'Start-Sleep -Seconds 8',
  '$n.Dispose()',
].join('; ');

export class SystemNotifier implements Notifier {
  /** 最近一次是否成功弹出（给调用方写 delivered 用） */
  lastDelivered = false;

  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly run: SpawnFn = defaultSpawn,
  ) {}

  async notify(title: string, body: string): Promise<void> {
    let r: SpawnResult;
    try {
      switch (this.platform) {
        case 'darwin':
          r = await this.run('osascript', ['-e', macosScript(title, body)]);
          break;
        case 'win32':
          r = await this.run(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT],
            { [WINDOWS_TITLE_ENV]: flatten(title), [WINDOWS_BODY_ENV]: flatten(body) },
          );
          break;
        default:
          // 没有 notify-send（无桌面环境的服务器等）时 code 为 null：跳过
          r = await this.run('notify-send', [
            '--app-name=vps-pilot',
            '--',
            flatten(title),
            flatten(body),
          ]);
      }
    } catch {
      this.lastDelivered = false;
      return;
    }
    this.lastDelivered = r.code === 0;
  }
}
