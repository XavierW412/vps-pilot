import { resolveInputs } from '../playbook/inputs.js';
import type { LoadedScheme } from '../playbook/types.js';
import type { Plan } from './types.js';

export interface Conflict {
  role: string;
  hostId: string;
  severity: 'error' | 'warn';
  code: string;
  message: string;
  suggestion?: string;
}

/** 方案 → 要监听公网端口的（角色，输入名）。未知方案不检查端口。 */
const SCHEME_PORTS: Record<string, Array<{ role: string; input: string }>> = {
  'single-3xui': [{ role: 'main', input: 'inboundPort' }],
  'relay-landing': [
    { role: 'relay', input: 'relayPort' },
    { role: 'landing', input: 'landingPort' },
  ],
};

/** ss 里的进程名是内核截断的 comm（例如 3x-ui 的 xray 显示为 xray-linux-amd6），所以按前缀匹配 */
const PROXY_OWNER_RE = /^(xray|x-ui|sing-box)/;
const isProxyOwner = (owner: string | undefined): boolean =>
  owner !== undefined && PROXY_OWNER_RE.test(owner);

function parseOwners(raw: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of (raw ?? '').split(',')) {
    const i = part.indexOf(':');
    if (i > 0) m.set(part.slice(0, i).trim(), part.slice(i + 1).trim() || '?');
  }
  return m;
}

function parsePorts(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * 根据预检得到的事实检测部署计划与机器现状的冲突。
 * 某个角色没有事实（预检失败）时不报冲突，由调用方处理。
 */
export interface ConflictOptions {
  /** 角色 → 这台机器上已有本工具之前完成的同方案部署（重跑时 3x-ui 与节点端口是自己的，不算冲突） */
  deployedByUs?: Record<string, boolean>;
}

export function detectConflicts(
  plan: Plan,
  scheme: LoadedScheme,
  facts: Record<string, Record<string, string>>,
  opts: ConflictOptions = {},
): Conflict[] {
  const out: Conflict[] = [];
  let inputs: Record<string, string>;
  try {
    inputs = resolveInputs(scheme, plan.inputs);
  } catch {
    inputs = { ...plan.inputs };
  }

  for (const role of scheme.def.hosts) {
    const f = facts[role];
    const hostId = plan.hosts[role];
    if (!f || !hostId) continue;
    const add = (c: Omit<Conflict, 'role' | 'hostId'>) => out.push({ role, hostId, ...c });
    const ports = parsePorts(f.inv_tcp_ports);
    const owners = parseOwners(f.inv_tcp_owners);
    // 本工具自己装的：本地记录的已完成部署，或远端的安装标记（不受续跑 / --only 影响）
    const ours = Boolean(opts.deployedByUs?.[role]) || f.inv_3xui_ours === '1';

    // 方案端口
    for (const { role: r, input } of SCHEME_PORTS[scheme.def.id] ?? []) {
      if (r !== role) continue;
      const port = inputs[input];
      if (!port || !ports.has(port)) continue;
      const owner = owners.get(port);
      if (ours && isProxyOwner(owner)) continue;
      const who = owner && owner !== '?' ? `（占用者：${owner}）` : '';
      const proxy = isProxyOwner(owner) ? '，它看起来是已有的代理服务' : '';
      add({
        severity: 'error',
        code: 'E_PORT_IN_USE',
        message: `节点要监听的端口 ${port} 已被占用${who}${proxy}`,
        suggestion: '在向导里换一个端口',
      });
    }

    // 新的 SSH 端口
    const sshPort = plan.security.sshPort;
    if (sshPort !== 22 && ports.has(String(sshPort))) {
      const owner = owners.get(String(sshPort));
      // socket 激活时监听者显示为 systemd；之前已改过端口时这正是 sshd 自己
      const isSshd = owner === 'sshd' || owner === 'systemd' || String(sshPort) === f.ssh_port;
      if (!isSshd) {
        const who = owner && owner !== '?' ? `（占用者：${owner}）` : '';
        add({
          severity: owner === undefined || owner === '?' ? 'warn' : 'error',
          code: 'E_SSH_PORT_IN_USE',
          message: `新的 SSH 端口 ${sshPort} 已被占用${who}`,
          suggestion: '换一个未被占用的 SSH 端口',
        });
      }
    }

    if (f.inv_3xui === '1' && !ours) {
      add({
        severity: 'error',
        code: 'E_EXISTING_3XUI',
        message:
          '这台机器上已经安装了 3x-ui。当前版本不支持接管或替换已有的 3x-ui（以免覆盖已有节点）',
        suggestion: '先自行备份并卸载 3x-ui，或换一台机器 / 重装系统',
      });
    }

    if (f.inv_xray === '1' || f.inv_singbox === '1') {
      const names = [f.inv_xray === '1' ? 'xray' : '', f.inv_singbox === '1' ? 'sing-box' : '']
        .filter(Boolean)
        .join('、');
      add({
        severity: 'warn',
        code: 'W_EXISTING_PROXY',
        message: `检测到独立安装的代理程序（${names}），可能与新节点争用端口或资源；本工具不会改动它`,
      });
    }

    const web = (f.inv_web ?? '').trim();
    if (web) {
      add({
        severity: 'warn',
        code: 'W_WEB_SERVER',
        message: `检测到正在运行的 Web 服务（${web.split(',').filter(Boolean).join('、')}），本工具不会改动它`,
      });
    }

    if (f.inv_ufw === 'active' && !plan.security.firewall) {
      add({
        severity: 'warn',
        code: 'W_UFW_ACTIVE',
        message:
          'ufw 已开启，本工具不会关闭它；会为节点端口和新的 SSH 端口添加放行规则' +
          (plan.security.sshPort !== 22 ? '。改 SSH 端口后会删除旧端口（例如 22）的放行规则' : ''),
      });
    }

    if (f.inv_docker === '1' && (plan.security.firewall || f.inv_ufw === 'active')) {
      add({
        severity: 'warn',
        code: 'W_DOCKER_FIREWALL',
        message: '检测到 Docker：Docker 发布的端口会绕过 ufw，防火墙规则可能对容器端口不生效',
      });
    }

    if (plan.systemState[hostId] === 'fresh' && !ours) {
      const present: string[] = (
        [
          ['inv_3xui', '3x-ui'],
          ['inv_xray', 'xray'],
          ['inv_singbox', 'sing-box'],
          ['inv_docker', 'Docker'],
        ] as const
      )
        .filter(([k]) => f[k] === '1')
        .map(([, n]) => n);
      if (web) present.push(`Web 服务（${web}）`);
      if (present.length) {
        add({
          severity: 'warn',
          code: 'W_NOT_FRESH',
          message: `你选择了“刚重装的系统”，但机器上已有：${present.join('、')}`,
          suggestion: '看起来不是刚重装的系统，建议选择“不重装”以先做加强备份',
        });
      }
    }
  }
  return out;
}
