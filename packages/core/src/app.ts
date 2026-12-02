import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 应用名。改名时只改这里（以及 package.json 的 name / bin）。 */
export const APP_NAME = 'vps-pilot';
/** CLI 版本（与 packages/cli/package.json 保持一致）。 */
export const APP_VERSION = '0.1.0';
export const APP_REPO_URL = 'https://github.com/vps-pilot/vps-pilot';
/** 上报 / 更新提示服务的默认地址。服务端部署后填写；未设置时上报和更新检查直接跳过。 */
export const APP_TELEMETRY_ENDPOINT: string | undefined = undefined;

/**
 * 本地数据目录（跨平台）：
 * - Windows: %APPDATA%\vps-pilot
 * - macOS:   ~/Library/Application Support/vps-pilot
 * - Linux:   $XDG_CONFIG_HOME/vps-pilot 或 ~/.config/vps-pilot
 * 可用环境变量 VPS_PILOT_HOME 覆盖（测试和便携使用）。
 */
export function dataDir(): string {
  const override = process.env.VPS_PILOT_HOME;
  if (override) return resolve(override);
  const home = homedir();
  switch (process.platform) {
    case 'win32':
      return join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), APP_NAME);
    case 'darwin':
      return join(home, 'Library', 'Application Support', APP_NAME);
    default:
      return join(process.env.XDG_CONFIG_HOME ?? join(home, '.config'), APP_NAME);
  }
}

function findUp(marker: string, from: string): string | null {
  let dir = from;
  for (;;) {
    if (existsSync(join(dir, marker))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** 仓库（或安装包）根目录：包含 playbooks/versions.lock.yaml 的目录。 */
export function resourceRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = findUp(join('playbooks', 'versions.lock.yaml'), here);
  if (!root) throw new Error('找不到 playbooks 目录（可用 VPS_PILOT_PLAYBOOKS 指定）');
  return root;
}

export function playbooksDir(): string {
  return process.env.VPS_PILOT_PLAYBOOKS
    ? resolve(process.env.VPS_PILOT_PLAYBOOKS)
    : join(resourceRoot(), 'playbooks');
}

/** 随仓库发布的知识库（平台知识 + 已整理的错题）。 */
export function knowledgeDir(): string {
  return join(dirname(playbooksDir()), 'knowledge');
}
