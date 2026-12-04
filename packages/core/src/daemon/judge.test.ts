import { describe, expect, it } from 'vitest';
import { consecutiveFailures, type JudgeTarget, judgeGroup, type ResultKind } from './judge.js';

const hist = (...kinds: ResultKind[]) =>
  kinds.map((kind, i) => ({ at: `2026-01-01T00:0${i}:00Z`, kind, detail: '' }));
const t = (id: string, kind: JudgeTarget['kind'], ...kinds: ResultKind[]): JudgeTarget => ({
  id,
  kind,
  history: hist(...kinds),
});

describe('judgeGroup', () => {
  it('全部正常 → ok（含 reality 时注明仅验证端口 + TLS；不含 reality 时全部正常）', () => {
    const j = judgeGroup([t('r', 'reality', 'ok', 'ok'), t('s', 'ssh', 'ok')]);
    expect(j.status).toBe('ok');
    expect(j.reason).toContain('端口 + TLS 可达');
    expect(j.reason).toContain('未验证 Reality 密钥');
    expect(j.reason).not.toContain('节点可用');

    const noReality = judgeGroup([t('c', 'cdn', 'ok', 'ok'), t('s', 'ssh', 'ok')]);
    expect(noReality.status).toBe('ok');
    expect(noReality.reason).toBe('全部正常');
  });

  it('单次失败不报（阈值 2）', () => {
    const j = judgeGroup([t('r', 'reality', 'ok', 'timeout'), t('s', 'ssh', 'ok', 'timeout')]);
    expect(j.status).toBe('ok');
    expect(j.targets.r).toBe('flaky');
  });

  it('只有一次历史且失败：不报', () => {
    expect(judgeGroup([t('r', 'reality', 'timeout'), t('s', 'ssh', 'timeout')]).status).toBe('ok');
  });

  it('连续失败 → 单个入口失败是 degraded', () => {
    const j = judgeGroup([t('r', 'reality', 'timeout', 'timeout'), t('s', 'ssh', 'ok', 'ok')]);
    expect(j.status).toBe('degraded');
  });

  it('直连和 SSH 都连续超时、CDN 通 → blocked_suspected', () => {
    const j = judgeGroup([
      t('r', 'reality', 'timeout', 'timeout'),
      t('s', 'ssh', 'timeout', 'timeout'),
      t('c', 'cdn', 'ok', 'ok'),
    ]);
    expect(j.status).toBe('blocked_suspected');
    expect(j.reason).toContain('疑似被墙');
  });

  it('CDN 只失败一次（抖动）仍算通', () => {
    const j = judgeGroup([
      t('r', 'reality', 'timeout', 'timeout'),
      t('s', 'ssh', 'timeout', 'timeout'),
      t('c', 'cdn', 'ok', 'error'),
    ]);
    expect(j.status).toBe('blocked_suspected');
  });

  it('没有 CDN → down，并说明无法区分宕机和被墙', () => {
    const j = judgeGroup([
      t('r', 'reality', 'timeout', 'timeout'),
      t('s', 'ssh', 'timeout', 'timeout'),
    ]);
    expect(j.status).toBe('down');
    expect(j.reason).toContain('无法区分宕机和被墙');
  });

  it('CDN 也不通 → down（不是被墙）', () => {
    const j = judgeGroup([
      t('r', 'reality', 'timeout', 'timeout'),
      t('s', 'ssh', 'timeout', 'timeout'),
      t('c', 'cdn', 'timeout', 'timeout'),
    ]);
    expect(j.status).toBe('down');
  });

  it('直连被拒绝（非超时）+ CDN 通 → down，不是被墙', () => {
    const j = judgeGroup([
      t('r', 'reality', 'refused', 'refused'),
      t('s', 'ssh', 'timeout', 'timeout'),
      t('c', 'cdn', 'ok', 'ok'),
    ]);
    expect(j.status).toBe('down');
    expect(j.reason).toContain('服务可能没有运行');
  });

  it('只有 SSH 通、Reality 不通 → degraded', () => {
    const j = judgeGroup([t('r', 'reality', 'error', 'error'), t('s', 'ssh', 'ok', 'ok')]);
    expect(j.status).toBe('degraded');
  });

  it('Hysteria2 不参与判断', () => {
    const j = judgeGroup([
      t('r', 'reality', 'ok', 'ok'),
      t('h', 'hysteria2', 'skipped', 'skipped'),
    ]);
    expect(j.status).toBe('ok');
    expect(j.targets.h).toBe('skipped');
  });

  it('没有任何结果 → unknown', () => {
    expect(judgeGroup([t('r', 'reality')]).status).toBe('unknown');
    expect(judgeGroup([t('h', 'hysteria2', 'skipped')]).status).toBe('unknown');
  });

  it('阈值可配置', () => {
    const ts = [t('r', 'reality', 'timeout', 'timeout'), t('s', 'ssh', 'timeout', 'timeout')];
    expect(judgeGroup(ts, 3).status).toBe('ok');
    expect(judgeGroup(ts, 1).status).toBe('down');
  });

  it('恢复后重新计数', () => {
    expect(consecutiveFailures(hist('timeout', 'ok', 'timeout'))).toBe(1);
  });
});
