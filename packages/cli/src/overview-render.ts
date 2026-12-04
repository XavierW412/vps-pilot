import type { Conflict, Overview, OverviewEntry, OverviewOpenPorts } from '@vps-pilot/core';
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

function entryLine(e: OverviewEntry): string {
  const where = e.port
    ? `${e.connectAddress || e.connectRole}:${e.port}`
    : `${e.connectAddress || e.connectRole}（端口未定）`;
  return `  ${e.label}  ${pc.cyan(where)}  ${e.transport.toUpperCase()}`;
}

/** 某台机器要放行的端口，例如 `TCP 12345, 2053（2053 只需对 Cloudflare 开放）`。 */
export function openPortsLines(o: OverviewOpenPorts): string[] {
  const cf = new Set(o.cloudflareOnly);
  const fmt = (ports: number[]) => ports.join(', ');
  const lines = [`  ${o.hostId}（${o.role}）${o.address}`];
  const tcp = `    TCP ${fmt(o.tcp)}`;
  lines.push(
    o.cloudflareOnly.length
      ? `${tcp}${pc.dim(`（${fmt(o.tcp.filter((p) => cf.has(p)))} 只需对 Cloudflare 开放）`)}`
      : tcp,
  );
  if (o.udp.length) lines.push(`    UDP ${fmt(o.udp)}`);
  if (o.udpRanges?.length) {
    lines.push(`    UDP 端口跳跃段 ${o.udpRanges.join(', ')}`);
  }
  return lines;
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
  if (o.entries.length) {
    out.push('', pc.bold('入口（按你的选择自动添加）：'));
    for (const e of o.entries) out.push(entryLine(e));
  }
  if (o.openPorts.length) {
    out.push('', pc.bold('需要在云厂商安全组放行的端口：'));
    for (const h of o.openPorts) out.push(...openPortsLines(h));
  }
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
