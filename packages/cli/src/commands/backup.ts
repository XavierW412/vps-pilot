import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import {
  backupSize,
  createBackup,
  missingCriticalFiles,
  openBackup,
  readBackupFile,
  restoreFiles,
  writeBackupFile,
} from '@vps-pilot/core';
import type { Command } from 'commander';
import pc from 'picocolors';
import type { Env } from '../env.js';
import { askConfirm, askPassword } from '../prompts.js';

/** 主密钥文件名（与 core 的 secrets/vault.ts 一致）。 */
const MASTER_KEY_FILE = 'master.key';

/** 口令来源：环境变量 > 文件 > 交互输入。 */
async function readPassphrase(
  o: { passphraseFile?: string },
  message: string,
  confirmAgain = false,
): Promise<string> {
  const fromEnv = process.env.VPS_PILOT_BACKUP_PASSPHRASE;
  if (fromEnv) return fromEnv;
  if (o.passphraseFile) {
    if (!existsSync(o.passphraseFile)) throw new Error(`口令文件不存在：${o.passphraseFile}`);
    return readFileSync(o.passphraseFile, 'utf8').trim();
  }
  const first = await askPassword(message);
  if (!confirmAgain) return first;
  const again = await askPassword('再输一次（确认没有打错）');
  if (first !== again) throw new Error('两次输入的口令不一样');
  return first;
}

export function registerBackupCommands(program: Command, getEnv: () => Promise<Env>): void {
  program
    .command('backup <文件>')
    .description('把主机、计划、部署记录和密钥库打包成一个用口令加密的备份文件（换电脑用）')
    .option('--passphrase-file <文件>', '从文件读口令（不给就交互输入）')
    .action(async (file: string, o: { passphraseFile?: string }) => {
      const env = await getEnv();
      const passphrase = await readPassphrase(o, '备份口令（恢复时要用，请记牢）', true);
      const backup = await createBackup(env.dir, passphrase);
      writeBackupFile(file, backup);
      p.log.success(`备份已生成：${pc.cyan(file)}（${Math.round(backupSize(backup) / 1024)} KB）`);
      p.log.info('把这个文件和口令分开保管：文件可以放网盘，口令放密码管理器。');
    });

  program
    .command('restore <文件>')
    .description('从备份文件恢复（换电脑 / 数据目录丢了时用）')
    .option('-y, --yes', '不再确认')
    .option('--passphrase-file <文件>', '从文件读口令（不给就交互输入）')
    .action(async (file: string, o: { yes?: boolean; passphraseFile?: string }) => {
      const env = await getEnv();
      if (!existsSync(file)) throw new Error(`备份文件不存在：${file}`);
      const backup = readBackupFile(file);
      const passphrase = await readPassphrase(o, '备份口令');
      const files = await openBackup(backup, passphrase);
      const missing = missingCriticalFiles(files);
      if (missing.length) {
        p.log.warn(`备份里缺少关键文件：${missing.join('、')}（还原后密钥库可能解不开）`);
      }
      p.note(
        [
          `备份时间：${backup.createdAt}`,
          `文件数：${Object.keys(files).length}`,
          ...Object.keys(files)
            .filter((f) => f === 'master.key' || f === 'vault.json' || f === 'hosts.json')
            .map((f) => `包含：${f}`),
        ].join('\n'),
        '备份内容',
      );
      if (!o.yes && !(await askConfirm('用这个备份覆盖当前数据目录？', false))) {
        p.log.info('已取消');
        return;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const safetyCopy = `${env.dir}.before-restore-${stamp}`;
      const result = restoreFiles(files, env.dir, { safetyCopy });
      p.log.success(`已还原 ${result.restored.length} 个文件到 ${env.dir}`);
      if (result.safetyCopy) p.log.info(`原来的数据目录备份在：${result.safetyCopy}`);
      p.log.info('请重新运行 vps-pilot（当前进程的密钥库是旧的）。');
    });

  const vault = program.command('vault').description('密钥库相关');
  vault
    .command('show-key')
    .description('打印主密钥（存进密码管理器；换电脑恢复时用得上）')
    .option('-y, --yes', '不再确认')
    .action(async (o: { yes?: boolean }) => {
      const env = await getEnv();
      const path = join(env.dir, MASTER_KEY_FILE);
      if (!existsSync(path)) throw new Error(`找不到主密钥文件：${path}`);
      const key = readFileSync(path, 'utf8').trim();
      p.log.warn('主密钥等于所有密钥的总钥匙：拿到它就能解开这个数据目录里的全部凭据。');
      if (!o.yes && !(await askConfirm('把主密钥显示在屏幕上？', false))) {
        p.log.info('已取消');
        return;
      }
      p.log.message(`主密钥（${path}）：\n${key}`);
    });
}
