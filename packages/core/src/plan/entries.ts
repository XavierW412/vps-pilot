import { exitRoleName, layoutFor } from '../engine/roles.js';
import { mainRole } from './ports.js';
import { type Plan, sshPortFor } from './types.js';

/**
 * 入口：客户端连接节点的一种方式。入口按计划的拓扑与可选配置自动添加，用户不直接选。
 * 每个出口（出口 IP 所在的机器）都有 Reality(TCP) + Hysteria2(UDP，端口号与 Reality 相同)；
 * 开启 cdn 时再加一个 CDN(XHTTP + TLS) 入口。
 */
export interface Entry {
  /** 例如 'landing-reality-via-relay' */
  id: string;
  /** 出口在哪台机器（出口 IP） */
  exitRole: string;
  /** 客户端连哪台机器；CDN 入口为 'cdn' */
  connectRole: string | 'cdn';
  protocol: 'reality' | 'hysteria2' | 'cdn-xhttp';
  transport: 'tcp' | 'udp';
  /** 客户端连接端口对应的输入名（CDN 入口为 cdnPort，客户端连接端口与回源端口相同） */
  portInput: string;
  /** 出口机上实际监听的端口（经中转时与 portInput 不同） */
  serverPortInput?: string;
  /** 写死的端口（多出口时每个出口的中转端口不是方案输入） */
  portValue?: string;
  /** 可选：Hysteria2 端口跳跃区间（例如 "30000-30999"） */
  hopRange?: string;
  /** 中文名称，例如“Reality（经中转）” */
  label: string;
}

export function entriesFor(
  plan: Pick<Plan, 'topology' | 'features' | 'hosts' | 'exits' | 'hy2HopRange'>,
  /** 方案声明支持的协议（scheme.capabilities.protocols）；不传表示不过滤 */
  protocols?: readonly Entry['protocol'][],
): Entry[] {
  return allEntries(plan).filter((e) => !protocols || protocols.includes(e.protocol));
}

function allEntries(
  plan: Pick<Plan, 'topology' | 'features' | 'hosts' | 'exits' | 'hy2HopRange'>,
): Entry[] {
  const out: Entry[] = [];
  const exits = plan.exits ?? [];
  const hopOn = Boolean(plan.features.hy2PortHopping);
  if (plan.topology === 'relay' && exits.length) {
    // 多出口：每个落地机一组入口（经中转 / 直连 / CDN 备用），外加中转机自己的节点
    const total = exits.length;
    for (const ex of exits) {
      const role = exitRoleName(ex.id, total, true);
      const exHop = hopOn ? ex.hy2HopRange?.trim() || undefined : undefined;
      out.push(
        {
          id: `${ex.id}-reality-via-relay`,
          exitRole: role,
          connectRole: 'relay',
          protocol: 'reality',
          transport: 'tcp',
          portInput: 'relayPort',
          portValue: ex.relayPort,
          serverPortInput: 'landingPort',
          label: 'Reality（经中转）',
        },
        {
          id: `${ex.id}-hysteria2-via-relay`,
          exitRole: role,
          connectRole: 'relay',
          protocol: 'hysteria2',
          transport: 'udp',
          portInput: 'relayPort',
          portValue: ex.relayPort,
          serverPortInput: 'landingPort',
          ...(exHop ? { hopRange: exHop } : {}),
          label: 'Hysteria2（经中转）',
        },
      );
      if (ex.direct === 'true') {
        out.push(
          {
            id: `${ex.id}-reality-direct`,
            exitRole: role,
            connectRole: role,
            protocol: 'reality',
            transport: 'tcp',
            portInput: 'landingPort',
            label: 'Reality（直连）',
          },
          {
            id: `${ex.id}-hysteria2-direct`,
            exitRole: role,
            connectRole: role,
            protocol: 'hysteria2',
            transport: 'udp',
            portInput: 'landingPort',
            ...(exHop ? { hopRange: exHop } : {}),
            label: 'Hysteria2（直连）',
          },
        );
      }
      if (ex.cdn === 'true') {
        out.push({
          id: `${ex.id}-cdn-xhttp`,
          exitRole: role,
          connectRole: 'cdn',
          protocol: 'cdn-xhttp',
          transport: 'tcp',
          portInput: 'cdnPort',
          label: 'CDN XHTTP（落地机备用入口，不经中转）',
        });
      }
    }
    if (plan.features.relayOwnNode) {
      const ownHop = hopOn ? plan.hy2HopRange?.trim() || undefined : undefined;
      out.push(
        {
          id: 'relay-reality-own',
          exitRole: 'relay',
          connectRole: 'relay',
          protocol: 'reality',
          transport: 'tcp',
          portInput: 'relayOwnPort',
          label: 'Reality（中转机自己的节点）',
        },
        {
          id: 'relay-hysteria2-own',
          exitRole: 'relay',
          connectRole: 'relay',
          protocol: 'hysteria2',
          transport: 'udp',
          portInput: 'relayOwnPort',
          ...(ownHop ? { hopRange: ownHop } : {}),
          label: 'Hysteria2（中转机自己的节点）',
        },
      );
    }
    return out;
  }
  if (plan.topology === 'relay') {
    const planHop = hopOn ? plan.hy2HopRange?.trim() || undefined : undefined;
    out.push(
      {
        id: 'landing-reality-via-relay',
        exitRole: 'landing',
        connectRole: 'relay',
        protocol: 'reality',
        transport: 'tcp',
        portInput: 'relayPort',
        serverPortInput: 'landingPort',
        label: 'Reality（经中转）',
      },
      {
        id: 'landing-hysteria2-via-relay',
        exitRole: 'landing',
        connectRole: 'relay',
        protocol: 'hysteria2',
        transport: 'udp',
        portInput: 'relayPort',
        serverPortInput: 'landingPort',
        ...(planHop ? { hopRange: planHop } : {}),
        label: 'Hysteria2（经中转）',
      },
    );
    if (plan.features.cdn) {
      out.push({
        id: 'landing-cdn-xhttp',
        exitRole: 'landing',
        connectRole: 'cdn',
        protocol: 'cdn-xhttp',
        transport: 'tcp',
        portInput: 'cdnPort',
        label: 'CDN XHTTP（落地机备用入口，不经中转）',
      });
    }
    if (plan.features.relayOwnNode) {
      out.push(
        {
          id: 'relay-reality-own',
          exitRole: 'relay',
          connectRole: 'relay',
          protocol: 'reality',
          transport: 'tcp',
          portInput: 'relayOwnPort',
          label: 'Reality（中转机自己的节点）',
        },
        {
          id: 'relay-hysteria2-own',
          exitRole: 'relay',
          connectRole: 'relay',
          protocol: 'hysteria2',
          transport: 'udp',
          portInput: 'relayOwnPort',
          ...(planHop ? { hopRange: planHop } : {}),
          label: 'Hysteria2（中转机自己的节点）',
        },
      );
    }
    return out;
  }

  const main = mainRole(plan);
  const singleHop = hopOn ? plan.hy2HopRange?.trim() || undefined : undefined;
  out.push(
    {
      id: 'main-reality',
      exitRole: main,
      connectRole: main,
      protocol: 'reality',
      transport: 'tcp',
      portInput: 'inboundPort',
      label: 'Reality（直连）',
    },
    {
      id: 'main-hysteria2',
      exitRole: main,
      connectRole: main,
      protocol: 'hysteria2',
      transport: 'udp',
      portInput: 'inboundPort',
      ...(singleHop ? { hopRange: singleHop } : {}),
      label: 'Hysteria2（直连）',
    },
  );
  if (plan.features.cdn) {
    out.push({
      id: 'main-cdn-xhttp',
      exitRole: main,
      connectRole: 'cdn',
      protocol: 'cdn-xhttp',
      transport: 'tcp',
      portInput: 'cdnPort',
      label: 'CDN XHTTP（备用入口）',
    });
  }
  return out;
}

export interface RolePorts {
  tcp: number[];
  udp: number[];
  /** tcp 里只需要对 Cloudflare 开放的端口（CDN 回源） */
  cloudflareOnly: number[];
  /** 需放行的 UDP 端口跳跃区间（例如 ["30000-30999"]）；仅在启用 Hysteria2 端口跳跃时出现 */
  udpRanges?: string[];
}

/**
 * 每台机器需要在云厂商安全组放行的端口（含 SSH），TCP 与 UDP 分开，升序去重。
 * inputs 是已解析的方案输入；缺值的端口被忽略。
 */
export function openPorts(
  plan: Pick<Plan, 'topology' | 'features' | 'hosts' | 'security' | 'exits' | 'hy2HopRange'>,
  inputs: Record<string, string>,
  protocols?: readonly Entry['protocol'][],
): Record<string, RolePorts> {
  const layout = layoutFor(plan as Plan);
  const out: Record<
    string,
    { tcp: Set<number>; udp: Set<number>; cf: Set<number>; ranges: Set<string> }
  > = {};
  for (const role of layout.roles) {
    const set = {
      tcp: new Set<number>(),
      udp: new Set<number>(),
      cf: new Set<number>(),
      ranges: new Set<string>(),
    };
    set.tcp.add(sshPortFor(plan.security, layout.hosts[role] as string));
    out[role] = set;
  }
  const port = (input: string | undefined): number | undefined => {
    const n = Number((input ? inputs[input] : '') ?? '');
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const add = (role: string, transport: 'tcp' | 'udp', p: number | undefined, cf = false) => {
    const set = out[role];
    if (!set || p === undefined) return;
    set[transport].add(p);
    if (cf) set.cf.add(p);
  };
  for (const e of entriesFor(plan, protocols)) {
    const cdn = e.connectRole === 'cdn';
    // 出口机上实际监听的端口
    add(e.exitRole, e.transport, port(e.serverPortInput ?? e.portInput), cdn);
    // 经中转时，客户端连接的那台机器监听对外端口（多出口时每个出口自己的转发端口）
    if (!cdn && e.connectRole !== e.exitRole) {
      add(e.connectRole, e.transport, e.portValue ? Number(e.portValue) : port(e.portInput));
    }
    // 端口跳跃仅在客户端直接连到的机器（单机 / 中转机 / 允许直连的落地机）上开放 UDP 端口段
    if (e.hopRange && e.connectRole !== 'cdn') {
      out[e.connectRole]?.ranges.add(e.hopRange);
    }
  }
  const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b);
  return Object.fromEntries(
    Object.entries(out).map(([role, s]) => [
      role,
      {
        tcp: sorted(s.tcp),
        udp: sorted(s.udp),
        cloudflareOnly: sorted(s.cf),
        ...(s.ranges.size ? { udpRanges: [...s.ranges].sort() } : {}),
      },
    ]),
  );
}
