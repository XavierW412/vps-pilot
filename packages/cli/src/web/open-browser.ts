import { spawn } from 'node:child_process';

/** 只允许打开本服务自己的地址（Token 是 base64url，没有 shell 特殊字符）。 */
const LOCAL_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/(?:auth\?token=[A-Za-z0-9_-]+)?$/;

/** 各平台打开浏览器的命令（纯函数，便于测试）。URL 作为独立参数传给 spawn，不拼进 shell 字符串。 */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { cmd: string; args: string[] } {
  if (!LOCAL_URL.test(url)) throw new Error('只能打开本机界面地址');
  if (platform === 'win32') return { cmd: 'cmd', args: ['/c', 'start', '', url] };
  if (platform === 'darwin') return { cmd: 'open', args: [url] };
  return { cmd: 'xdg-open', args: [url] };
}

/** 用系统浏览器打开地址；失败（没有桌面环境等）返回 false，由调用方提示用户手动打开。 */
export function openBrowser(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    let target: { cmd: string; args: string[] };
    try {
      target = browserCommand(url);
    } catch {
      resolve(false);
      return;
    }
    try {
      const child = spawn(target.cmd, target.args, { stdio: 'ignore', detached: true });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
