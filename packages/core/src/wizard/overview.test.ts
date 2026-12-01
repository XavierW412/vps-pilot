import { describe, expect, it } from 'vitest';
import type { Conflict } from '../plan/conflicts.js';
import { type Plan, PlanSchema } from '../plan/types.js';
import { loadScheme } from '../playbook/loader.js';
import type { LoadedScheme } from '../playbook/types.js';
import type { HostRecord } from '../store/hosts.js';
import { deployedByUs } from './deployed.js';
import { buildOverview } from './overview.js';

const single = loadScheme('single-3xui');
const host: HostRecord = {
  id: 'h1',
  address: '1.2.3.4',
  sshPort: 22,
  username: 'root',
  auth: 'password',
  createdAt: '2026-01-01T00:00:00Z',
};
const hosts = { h1: host };

const plan = (over: Record<string, unknown> = {}): Plan =>
  PlanSchema.parse({
    schemaVersion: 1,
    name: 'p',
    scheme: 'single-3xui',
    hosts: { main: 'h1' },
    systemState: { h1: 'fresh' },
    ...over,
  });

describe('buildOverview', () => {
  it('when 静态求值：disablePassword=false 时没有 sshd-harden；改端口才有 ssh-port', () => {
    const keys = (p: Plan) =>
      buildOverview(p, single, hosts).hosts[0]?.steps.map((s) => s.key) ?? [];
    expect(keys(plan())).toContain('common/sshd-harden/disable-password');
    expect(
      keys(plan({ security: { disablePassword: false } })).some((k) => k.includes('sshd-harden')),
    ).toBe(false);
    expect(keys(plan()).some((k) => k.includes('ssh-port'))).toBe(false);
    expect(keys(plan({ security: { sshPort: 2222 } })).some((k) => k.includes('ssh-port'))).toBe(
      true,
    );
    expect(
      keys(plan({ security: { fail2ban: false } })).some((k) => k.includes('common/security')),
    ).toBe(false);
    expect(
      keys(plan({ security: { sshKeyLogin: false, disablePassword: false } })).some((k) =>
        k.includes('ssh-key'),
      ),
    ).toBe(false);
  });

  it('dangerous 步骤标注为有自动回滚保护', () => {
    const o = buildOverview(plan({ security: { sshPort: 2222 } }), single, hosts);
    const steps = o.hosts[0]?.steps ?? [];
    const dangerous = steps.filter((s) => s.risk === 'dangerous');
    expect(dangerous.length).toBeGreaterThan(0);
    expect(dangerous.every((s) => s.protected)).toBe(true);
    expect(steps.filter((s) => s.risk !== 'dangerous').every((s) => !s.protected)).toBe(true);
  });

  it('估时：缺省 30 秒；单机各步骤相加', () => {
    const o = buildOverview(plan(), single, hosts);
    const expected = (o.hosts[0]?.steps ?? []).reduce((sum, s) => {
      const step = single.steps.find((x) => x.key === s.key) as { estimateSec?: number };
      return sum + (step.estimateSec ?? 30);
    }, 0);
    expect(o.hosts[0]?.estimateSec).toBe(expected);
    expect(o.estimateSec).toBe(expected);
    expect(o.hosts[0]).toMatchObject({
      role: 'main',
      hostId: 'h1',
      address: '1.2.3.4',
      systemState: 'fresh',
    });
  });

  it('估时：stage 之间相加，同一 stage 内各角色取最大', () => {
    const mk = (id: string, sec: number | undefined, whenRaw?: string) => ({
      key: id,
      title: id,
      kind: 'remote' as const,
      risk: 'normal' as const,
      timeoutSec: 1,
      osAdapter: false,
      withRaw: {},
      whenRaw,
      estimateSec: sec,
      origin: { id: 'x', version: '1' },
    });
    const fake = {
      def: { id: 'fake', hosts: ['a', 'b'], inputs: {} },
      lock: {},
      stages: [
        { id: 's1', on: ['a', 'b'], steps: [mk('a1', 10), mk('a2', 20)] },
        { id: 's2', on: ['a'], steps: [mk('only-a', undefined)] },
        { id: 's3', on: 'local', steps: [mk('loc', 5)] },
        { id: 's4', on: ['b'], whenRaw: '${security.firewall}', steps: [mk('fw', 1000)] },
        { id: 's5', on: ['a'], steps: [mk('maybe', 7, '${facts.x}')] },
      ],
    } as unknown as LoadedScheme;
    const p = PlanSchema.parse({
      schemaVersion: 1,
      name: 'p',
      scheme: 'fake',
      hosts: { a: 'h1', b: 'h2' },
      systemState: { h1: 'fresh', h2: 'fresh' },
    });
    const o = buildOverview(p, fake, { h1: host, h2: { ...host, id: 'h2' } });
    // s1: a=30、b=30 → 30；s2: 30；s3: 5；s4 被 firewall=false 排除；s5 可能执行 7
    expect(o.estimateSec).toBe(30 + 30 + 5 + 7);
    const a = o.hosts.find((h) => h.role === 'a');
    expect(a?.estimateSec).toBe(30 + 30 + 5 + 7);
    expect(a?.steps.find((s) => s.key === 'maybe')?.maybe).toBe(true);
    expect(a?.steps.find((s) => s.key === 'a1')?.maybe).toBe(false);
    expect(o.hosts.find((h) => h.role === 'b')?.steps.map((s) => s.key)).toEqual(['a1', 'a2']);
  });

  it('userActions', () => {
    const o = buildOverview(
      plan({ security: { sshPort: 2222 }, systemState: { h1: 'existing' } }),
      single,
      hosts,
    );
    expect(o.userActions.join('\n')).toContain('TCP 2222');
    expect(o.userActions.join('\n')).toContain('host export-key h1');
    expect(o.userActions.join('\n')).toContain('已做加强备份');
    const none = buildOverview(plan({ security: { disablePassword: false } }), single, hosts);
    expect(none.userActions).toEqual([]);
  });

  it('blocking：error 级冲突或预检失败；warn 不阻塞', () => {
    const c = (severity: 'error' | 'warn'): Conflict => ({
      role: 'main',
      hostId: 'h1',
      severity,
      code: 'X',
      message: 'm',
    });
    expect(buildOverview(plan(), single, hosts).blocking).toBe(false);
    expect(buildOverview(plan(), single, hosts, [c('warn')]).blocking).toBe(false);
    expect(buildOverview(plan(), single, hosts, [c('warn'), c('error')]).blocking).toBe(true);
    const o = buildOverview(
      plan(),
      single,
      hosts,
      [],
      [{ role: 'main', step: 'connect', message: '超时' }],
    );
    expect(o.blocking).toBe(true);
    expect(o.preflightFailures).toHaveLength(1);
  });
});

describe('deployedByUs', () => {
  it('同方案且 completedAt 才算；未完成或别的方案不算', () => {
    const state = (over: Record<string, unknown>) =>
      ({ schemeId: 'single-3xui', completedAt: '2026-01-01', ...over }) as never;
    const mk = (s: unknown) => ({ load: () => s as never });
    expect(deployedByUs(plan(), single, mk(state({})))).toEqual({ main: true });
    expect(deployedByUs(plan(), single, mk(state({ completedAt: undefined })))).toEqual({
      main: false,
    });
    expect(deployedByUs(plan(), single, mk(state({ schemeId: 'other' })))).toEqual({ main: false });
    expect(deployedByUs(plan(), single, mk(null))).toEqual({ main: false });
  });
});
