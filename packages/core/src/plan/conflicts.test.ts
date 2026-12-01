import { describe, expect, it } from 'vitest';
import { loadScheme } from '../playbook/loader.js';
import type { LoadedScheme } from '../playbook/types.js';
import { detectConflicts, otherSchemeConflicts } from './conflicts.js';
import { type Plan, PlanSchema } from './types.js';

const single = loadScheme('single-3xui');
const relay = {
  def: {
    id: 'relay-landing',
    hosts: ['relay', 'landing'],
    inputs: {
      relayPort: { type: 'port', title: '中转端口', default: '443' },
      landingPort: { type: 'port', title: '落地端口', default: '8443' },
    },
  },
} as unknown as LoadedScheme;

const plan = (over: Record<string, unknown> = {}): Plan =>
  PlanSchema.parse({
    schemaVersion: 2,
    topology: 'single',
    name: 'p',
    scheme: 'single-3xui',
    hosts: { main: 'h1' },
    systemState: { h1: 'existing' },
    inputs: { inboundPort: '443', cdnPort: '2053' },
    ...over,
  });

const codes = (p: Plan, facts: Record<string, string>, s: LoadedScheme = single) =>
  detectConflicts(p, s, { main: facts }).map((c) => c.code);

describe('detectConflicts', () => {
  it('干净的机器没有冲突；没有事实的角色不报', () => {
    expect(codes(plan(), { inv_tcp_ports: '22', inv_tcp_owners: '22:sshd' })).toEqual([]);
    expect(detectConflicts(plan(), single, {})).toEqual([]);
  });

  it('E_PORT_IN_USE：默认端口 443 被占用；换端口后不触发', () => {
    const f = { inv_tcp_ports: '22,443', inv_tcp_owners: '22:sshd,443:nginx' };
    const c = detectConflicts(plan(), single, { main: f });
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({
      code: 'E_PORT_IN_USE',
      severity: 'error',
      role: 'main',
      hostId: 'h1',
      suggestion: '在向导里换一个端口',
    });
    expect(c[0]?.message).toContain('nginx');
    expect(codes(plan({ inputs: { inboundPort: '8443' } }), f)).toEqual([]);
  });

  it('E_PORT_IN_USE：占用者是 xray 时说明是已有代理', () => {
    const c = detectConflicts(plan(), single, {
      main: { inv_tcp_ports: '443', inv_tcp_owners: '443:xray' },
    });
    expect(c[0]?.message).toContain('代理');
  });

  it('代理进程名按前缀匹配（ss 里是截断的 comm，如 xray-linux-amd6）', () => {
    const facts = { inv_tcp_ports: '443', inv_tcp_owners: '443:xray-linux-amd6' };
    const c = detectConflicts(plan(), single, { main: facts });
    expect(c.map((x) => x.code)).toEqual(['E_PORT_IN_USE']);
    expect(c[0]?.message).toContain('已有的代理服务');
    expect(
      detectConflicts(plan(), single, { main: facts }, { deployedByUs: { main: true } }),
    ).toEqual([]);
    const arm = { inv_tcp_ports: '443', inv_tcp_owners: '443:xray-linux-arm6' };
    expect(
      detectConflicts(plan(), single, { main: arm }, { deployedByUs: { main: true } }),
    ).toEqual([]);
  });

  it('relay-landing：按角色检查各自的端口', () => {
    const p = plan({
      topology: 'relay',
      scheme: 'relay-landing',
      hosts: { relay: 'h1', landing: 'h2' },
      inputs: {},
    });
    const c = detectConflicts(p, relay, {
      relay: { inv_tcp_ports: '8443' },
      landing: { inv_tcp_ports: '8443' },
    });
    expect(c.map((x) => `${x.role}:${x.code}`)).toEqual(['landing:E_PORT_IN_USE']);
    const c2 = detectConflicts(p, relay, { relay: { inv_tcp_ports: '443' }, landing: {} });
    expect(c2.map((x) => `${x.role}:${x.code}`)).toEqual(['relay:E_PORT_IN_USE']);
  });

  it('方案没有对应的端口输入时不检查端口', () => {
    const other = { def: { ...single.def, id: 'unknown', inputs: {} } } as unknown as LoadedScheme;
    expect(codes(plan(), { inv_tcp_ports: '443' }, other)).toEqual([]);
  });

  it('E_SSH_PORT_IN_USE：新端口被非 sshd 占用才触发', () => {
    const p = plan({ security: { sshPort: 2222 } });
    expect(codes(p, { inv_tcp_ports: '2222', inv_tcp_owners: '2222:nginx' })).toEqual([
      'E_SSH_PORT_IN_USE',
    ]);
    expect(codes(p, { inv_tcp_ports: '2222', inv_tcp_owners: '2222:sshd' })).toEqual([]);
    expect(codes(p, { inv_tcp_ports: '22' })).toEqual([]);
    expect(codes(plan(), { inv_tcp_ports: '22', inv_tcp_owners: '22:nginx' })).toEqual([]);
    // socket 激活的 sshd 显示为 systemd；已改过端口（事实 ssh_port）时也是自己
    expect(codes(p, { inv_tcp_ports: '2222', inv_tcp_owners: '2222:systemd' })).toEqual([]);
    expect(codes(p, { inv_tcp_ports: '2222', inv_tcp_owners: '2222:?', ssh_port: '2222' })).toEqual(
      [],
    );
    // 拿不到进程名时只警告
    const unknown = detectConflicts(p, single, {
      main: { inv_tcp_ports: '2222', inv_tcp_owners: '2222:?' },
    });
    expect(unknown.map((x) => `${x.code}:${x.severity}`)).toEqual(['E_SSH_PORT_IN_USE:warn']);
  });

  it('E_EXISTING_3XUI', () => {
    const c = detectConflicts(plan(), single, { main: { inv_3xui: '1' } });
    expect(c.map((x) => x.code)).toEqual(['E_EXISTING_3XUI']);
    expect(c[0]?.severity).toBe('error');
    expect(codes(plan(), { inv_3xui: '0' })).toEqual([]);
  });

  it('远端安装标记 inv_3xui_ours=1：等同本工具部署过（不依赖本地记录）', () => {
    const facts = {
      main: {
        inv_3xui: '1',
        inv_3xui_ours: '1',
        inv_tcp_ports: '443',
        inv_tcp_owners: '443:xray-linux-amd6',
      },
    };
    expect(detectConflicts(plan({ systemState: { h1: 'fresh' } }), single, facts)).toEqual([]);
    // 标记为 0 时仍然报
    const foreign = { main: { ...facts.main, inv_3xui_ours: '0' } };
    expect(detectConflicts(plan(), single, foreign).map((x) => x.code)).toEqual([
      'E_PORT_IN_USE',
      'E_EXISTING_3XUI',
    ]);
    // 别的程序占用节点端口仍然报
    const nginx = { main: { ...facts.main, inv_tcp_owners: '443:nginx' } };
    expect(detectConflicts(plan(), single, nginx).map((x) => x.code)).toEqual(['E_PORT_IN_USE']);
  });

  it('本工具之前部署过：自己的 3x-ui 和节点端口不算冲突', () => {
    const facts = {
      main: { inv_3xui: '1', inv_tcp_ports: '443', inv_tcp_owners: '443:xray' },
    };
    const before = detectConflicts(plan(), single, facts).map((x) => x.code);
    expect(before).toContain('E_EXISTING_3XUI');
    expect(before).toContain('E_PORT_IN_USE');
    const after = detectConflicts(plan(), single, facts, { deployedByUs: { main: true } });
    expect(after.map((x) => x.code)).toEqual([]);
    // 别的程序占用节点端口仍然报
    const nginx = detectConflicts(
      plan(),
      single,
      { main: { inv_tcp_ports: '443', inv_tcp_owners: '443:nginx' } },
      { deployedByUs: { main: true } },
    );
    expect(nginx.map((x) => x.code)).toEqual(['E_PORT_IN_USE']);
  });

  it('W_EXISTING_PROXY：xray 或 sing-box', () => {
    expect(codes(plan(), { inv_xray: '1' })).toEqual(['W_EXISTING_PROXY']);
    expect(codes(plan(), { inv_singbox: '1' })).toEqual(['W_EXISTING_PROXY']);
    expect(codes(plan(), { inv_xray: '0', inv_singbox: '0' })).toEqual([]);
  });

  it('W_WEB_SERVER：列出名字', () => {
    const c = detectConflicts(plan(), single, { main: { inv_web: 'nginx,caddy' } });
    expect(c.map((x) => x.code)).toEqual(['W_WEB_SERVER']);
    expect(c[0]?.message).toContain('nginx、caddy');
    expect(codes(plan(), { inv_web: '' })).toEqual([]);
  });

  it('W_UFW_ACTIVE：ufw 开启且不管理防火墙', () => {
    const c = detectConflicts(plan(), single, { main: { inv_ufw: 'active' } });
    expect(c.map((x) => x.code)).toEqual(['W_UFW_ACTIVE']);
    expect(c[0]?.message).toBe(
      'ufw 已开启，本工具不会关闭它；会为节点端口和新的 SSH 端口添加放行规则',
    );
    const moved = detectConflicts(plan({ security: { sshPort: 2222 } }), single, {
      main: { inv_ufw: 'active' },
    });
    expect(moved[0]?.message).toBe(
      'ufw 已开启，本工具不会关闭它；会为节点端口和新的 SSH 端口添加放行规则。改 SSH 端口后会删除旧端口（例如 22）的放行规则',
    );
    expect(codes(plan({ security: { firewall: true } }), { inv_ufw: 'active' })).toEqual([]);
    expect(codes(plan(), { inv_ufw: 'inactive' })).toEqual([]);
  });

  it('W_DOCKER_FIREWALL：docker 且（开防火墙或 ufw active）', () => {
    expect(codes(plan({ security: { firewall: true } }), { inv_docker: '1' })).toEqual([
      'W_DOCKER_FIREWALL',
    ]);
    expect(codes(plan(), { inv_docker: '1', inv_ufw: 'active' })).toEqual([
      'W_UFW_ACTIVE',
      'W_DOCKER_FIREWALL',
    ]);
    expect(codes(plan(), { inv_docker: '1' })).toEqual([]);
    expect(codes(plan({ security: { firewall: true } }), { inv_docker: '0' })).toEqual([]);
  });

  it('W_NOT_FRESH：选了 fresh 但有残留；existing 不触发', () => {
    const fresh = plan({ systemState: { h1: 'fresh' } });
    expect(codes(fresh, { inv_docker: '1' })).toEqual(['W_NOT_FRESH']);
    expect(codes(fresh, { inv_web: 'nginx' })).toContain('W_NOT_FRESH');
    expect(codes(fresh, { inv_xray: '1' })).toContain('W_NOT_FRESH');
    expect(codes(fresh, {})).toEqual([]);
    expect(codes(plan(), { inv_docker: '1' })).toEqual([]);
  });
});

describe('otherSchemeConflicts', () => {
  it('主机已部署过其他方案：error 级 E_OTHER_SCHEME_DEPLOYED，建议先 reset；没有则无冲突', () => {
    const p = plan();
    const c = otherSchemeConflicts(p, single, { main: ['relay-landing'] });
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({
      role: 'main',
      hostId: 'h1',
      severity: 'error',
      code: 'E_OTHER_SCHEME_DEPLOYED',
    });
    expect(c[0]?.suggestion).toContain('vps-pilot reset h1');
    expect(otherSchemeConflicts(p, single, { main: [] })).toEqual([]);
    expect(otherSchemeConflicts(p, single, {})).toEqual([]);
  });
});
