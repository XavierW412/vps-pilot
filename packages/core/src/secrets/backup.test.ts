import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  collectFiles,
  createBackup,
  missingCriticalFiles,
  openBackup,
  readBackupFile,
  restoreFiles,
  writeBackupFile,
} from './backup.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vp-backup-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function seed(): void {
  mkdirSync(join(dir, 'deployments', 'lisa', 'single-3xui', 'outputs'), { recursive: true });
  writeFileSync(join(dir, 'hosts.json'), '{"hosts":[]}');
  writeFileSync(join(dir, 'master.key'), 'BASE64-KEY');
  writeFileSync(join(dir, 'vault.json'), '{"cipher":"aes-256-gcm"}');
  writeFileSync(
    join(dir, 'deployments', 'lisa', 'single-3xui', 'outputs', 'mihomo.yaml'),
    'proxies: []',
  );
  // 运行日志不进备份
  mkdirSync(join(dir, 'deployments', 'lisa', 'single-3xui', 'logs'), { recursive: true });
  writeFileSync(
    join(dir, 'deployments', 'lisa', 'single-3xui', 'logs', 'run.log'),
    'x'.repeat(100),
  );
}

describe('备份 / 还原', () => {
  it('收集数据目录里的文件（跳过运行日志）', () => {
    seed();
    const files = collectFiles(dir);
    expect(files['hosts.json']).toBeTruthy();
    expect(files['master.key']).toBeTruthy();
    expect(files['deployments/lisa/single-3xui/outputs/mihomo.yaml']).toBeTruthy();
    expect(Object.keys(files).some((f) => f.includes('/logs/'))).toBe(false);
  });

  it('备份用口令加密：文件里没有明文，口令不对解不开', async () => {
    seed();
    const backup = await createBackup(dir, '正确的口令');
    const raw = JSON.stringify(backup);
    expect(raw).not.toContain('BASE64-KEY');
    expect(raw).not.toContain('hosts.json');
    const files = await openBackup(backup, '正确的口令');
    expect(Buffer.from(files['master.key'] as string, 'base64').toString('utf8')).toBe(
      'BASE64-KEY',
    );
    await expect(openBackup(backup, '错的口令')).rejects.toThrow(/口令不对/);
  });

  it('备份文件写到磁盘再读回来，一样能解开', async () => {
    seed();
    const backup = await createBackup(dir, 'pw-123456');
    const file = join(dir, 'backup.json');
    writeBackupFile(file, backup);
    const again = readBackupFile(file);
    const files = await openBackup(again, 'pw-123456');
    expect(Object.keys(files)).toContain('vault.json');
  });

  it('还原：写回文件，原来���数据目录留一份安全网', async () => {
    seed();
    const backup = await createBackup(dir, 'pw');
    const files = await openBackup(backup, 'pw');
    const target = join(dir, 'restored');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'old.txt'), '旧数据');
    const safety = `${target}.before-restore`;
    const r = restoreFiles(files, target, { safetyCopy: safety });
    expect(r.restored).toContain('master.key');
    expect(existsSync(join(target, 'master.key'))).toBe(true);
    expect(readFileSync(join(target, 'master.key'), 'utf8')).toBe('BASE64-KEY');
    expect(existsSync(safety)).toBe(true);
  });

  it('关键文件缺失时能看出来', async () => {
    const missing = missingCriticalFiles({ 'vault.json': 'x' });
    expect(missing).toEqual(['master.key']);
    expect(missingCriticalFiles({ 'master.key': 'x', 'vault.json': 'y' })).toEqual([]);
  });

  it('备份里有非法路径就拒绝还原', async () => {
    const backup = await createBackup(dir, 'pw');
    const files = await openBackup(backup, 'pw');
    files['../evil.txt'] = 'eA==';
    expect(() => restoreFiles(files, join(dir, 'out'))).toThrow(/非法路径/);
    expect(existsSync(join(dir, 'evil.txt'))).toBe(false);
  });
});
