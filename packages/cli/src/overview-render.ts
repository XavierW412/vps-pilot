import type { Conflict, Overview } from '@vps-pilot/core';
import pc from 'picocolors';

export function formatDuration(sec: number): string {
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function conflictLine(c: Conflict): string {
  const tag = c.severity === 'error' ? pc.red('错误') : pc.yellow('警告');
  const color = c.severity === 'error' ? pc.red : pc.yellow;
  const where = `${c.hostId}（${c.role}）`;
  const lines = [`${tag} ${color(`${where}：${c.message}`)}`];
  if (c.suggestion) lines.push(`     ${pc.dim(`建议：${c.suggestion}`)}`);
  return lines.join('\n');
}

/** 总览页文本（纯函数）：每台主机的步骤、自动回滚保护、预计时间、需要你做的事、冲突。 */
export function renderOverview(o: Overview): string {
  const out: string[] = [];
  for (const h of o.hosts) {
    const state = h.systemState === 'existing' ? '不重装（先备份）' : '刚重装';
    out.push(
      pc.bold(`${h.hostId}（${h.role}）${h.address}`) +
        `  ${pc.dim(`${state}，约 ${formatDuration(h.estimateSec)}`)}`,
    );
    for (const [i, s] of h.steps.entries()) {
      const shield = s.protected ? ` ${pc.yellow('🛡 自动回滚保护')}` : '';
      const maybe = s.maybe ? pc.dim('（视现状而定）') : '';
      out.push(`  ${String(i + 1).padStart(2)}. ${s.title}${maybe}${shield}`);
    }
    out.push('');
  }
  out.push(`预计总耗时：${pc.bold(formatDuration(o.estimateSec))}（实际取决于网络和机器）`);
  if (o.userActions.length) {
    out.push('', pc.bold('需要你做的事：'));
    for (const a of o.userActions) out.push(`  - ${a}`);
  }
  if (o.preflightFailures.length) {
    out.push('', pc.red(pc.bold('预检失败的主机（无法确认现状，不能执行）：')));
    for (const f of o.preflightFailures) {
      out.push(pc.red(`  - ${f.role}（${f.step}）：${f.message}`));
    }
  }
  if (o.conflicts.length) {
    out.push('', pc.bold('与机器现状的冲突：'));
    for (const c of o.conflicts) out.push(`  ${conflictLine(c)}`);
  }
  if (o.blocking) {
    out.push(
      '',
      pc.red(
        '存在必须先解决的问题，不能执行。请修改计划后重试：重新运行 vps-pilot new，或手改 plans/<名称>.yaml。',
      ),
    );
  }
  return out.join('\n');
}
