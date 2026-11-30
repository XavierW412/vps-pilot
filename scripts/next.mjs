// 打印“下一步提示”：当前里程碑、已完成、接下来、待合并的 PR、需要你做的事、继续开发时说的话。
// 数据来自 docs/status.yaml，加上 git 当前状态。用法：pnpm next
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const s = parse(readFileSync(new URL('../docs/status.yaml', import.meta.url), 'utf8'));

function git(...args) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

const branch = git('branch', '--show-current');
const dirty = git('status', '--porcelain').split('\n').filter(Boolean).length;
const list = (items) => (items?.length ? items.map((x) => `  - ${x}`).join('\n') : '  （无）');

console.log(`
━━━━━━━━━━━━━━━━ 下一步提示 ━━━━━━━━━━━━━━━━
当前：${s.milestone} ${s.milestoneTitle}（${s.phase}）　状态更新于 ${s.updatedAt}
Git：分支 ${branch || '未知'}${dirty ? `，有 ${dirty} 个未提交的改动` : '，工作区干净'}

已完成：
${list(s.done)}

接下来：
${list(s.next)}

待你合并的 PR：
${list(s.openPRs)}

需要你做的：
${list(s.maintainerTodo)}

继续开发：模型选 ${s.recommendedModel}，然后说：
  ${s.resumePrompt}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`);
