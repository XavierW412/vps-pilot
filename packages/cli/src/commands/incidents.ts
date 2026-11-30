import * as p from '@clack/prompts';
import type { Command } from 'commander';
import pc from 'picocolors';
import { stringify } from 'yaml';
import type { Env } from '../env.js';

export function registerIncidentCommands(program: Command, getEnv: () => Promise<Env>): void {
  const cmd = program.command('incidents').description('查看错题本（失败记录与修复方法）');

  cmd
    .command('list', { isDefault: true })
    .description('列出本地错题')
    .action(async () => {
      const env = await getEnv();
      const list = env.incidents.list();
      if (!list.length) {
        p.log.info('错题本是空的');
        return;
      }
      for (const i of list) {
        const mark = i.resolved ? pc.green('已解决') : pc.red('未解决');
        p.log.message(
          `${pc.bold(i.id)}  ${mark}  ×${i.occurrences}  ${i.step.key}  ${i.errorCode}\n` +
            pc.dim(`  ${i.rootCause || i.signature}`),
        );
      }
      p.log.info(
        `错题文件目录：${env.dir}/incidents（复盘后把有价值的整理进剧本，见 docs/incident-spec.md）`,
      );
    });

  cmd
    .command('show <id>')
    .description('查看错题详情')
    .action(async (id: string) => {
      const env = await getEnv();
      const i = env.incidents.get(id);
      if (!i) throw new Error(`找不到错题：${id}`);
      process.stdout.write(stringify(i));
    });
}
