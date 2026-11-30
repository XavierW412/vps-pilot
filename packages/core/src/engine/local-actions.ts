import { failed, outcome, sleep } from './context.js';
import { registerLocalAction } from './runner.js';

/**
 * 通用本地动作：用一个全新的 SSH 连接确认没有失联。
 * 用在防火墙等“可能导致失联”的步骤之后、取消自动回滚之前。
 */
registerLocalAction('ssh-recheck', async (ctx, _step, withParams) => {
  try {
    const fresh = await ctx.reconnect();
    const res = await fresh.exec('true', { timeoutMs: 15_000 });
    fresh.close();
    if (res.code !== 0) return failed('E_SSH_RECHECK', `新连接执行命令失败（退出码 ${res.code}）`);
    return outcome('ok');
  } catch (err) {
    const rollback = withParams.rollbackSec ?? '300';
    return failed(
      'E_SSH_RECHECK',
      `新的 SSH 连接失败：${err instanceof Error ? err.message : String(err)}。` +
        `VPS 上的自动回滚任务会在约 ${rollback} 秒内关闭防火墙，请稍后重试`,
    );
  }
});

/**
 * 系统更新后如果需要重启（事实 reboot_required=1），就重启并等待 SSH 恢复。
 * 用 systemd-run 延迟几秒触发，保证命令能正常返回；用 boot_id 判断确实重启过。
 */
registerLocalAction('reboot-if-required', async (ctx, step) => {
  if (ctx.state.facts.reboot_required !== '1') {
    return outcome('not_applicable', { log: ['不需要重启'] });
  }
  const shell = ctx.isRoot ? 'bash -s' : 'sudo -n bash -s';
  const before = await ctx.ssh.exec('cat /proc/sys/kernel/random/boot_id', { timeoutMs: 15_000 });
  const bootId = before.stdout.trim();
  ctx.ui.info('系统更新需要重启，正在重启 VPS 并等待恢复（通常 1–3 分钟）…');
  const res = await ctx.ssh.exec(shell, {
    stdin: 'systemd-run --quiet --on-active=3 /bin/systemctl reboot </dev/null\n',
    timeoutMs: 15_000,
  });
  if (res.code !== 0) {
    return failed('E_REBOOT', `安排重启失败：${ctx.redactor.redact(res.stdout + res.stderr)}`);
  }
  ctx.ssh.close();
  await sleep(20_000);

  const deadline = Date.now() + (step.timeoutSec - 30) * 1000;
  for (;;) {
    try {
      const ssh = await ctx.ensureConnected(15);
      const after = await ssh.exec('cat /proc/sys/kernel/random/boot_id; uname -r', {
        timeoutMs: 15_000,
      });
      const [newBootId, kernel] = after.stdout.trim().split('\n');
      if (newBootId && newBootId !== bootId) {
        return outcome('ok', {
          facts: { reboot_required: '0', kernel: kernel ?? '' },
          log: [`已重启，当前内核 ${kernel}`],
        });
      }
      // 连上了但还是旧系统：重启还没开始，再等一下
      ssh.close();
    } catch {
      // 还在重启中
    }
    if (Date.now() > deadline) {
      return failed(
        'E_REBOOT_TIMEOUT',
        '重启后在规定时间内没有恢复 SSH，请到厂商控制台查看 VPS 状态',
      );
    }
    await sleep(10_000);
  }
});
