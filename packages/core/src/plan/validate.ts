import { layoutFor } from '../engine/roles.js';
import type { LoadedScheme } from '../playbook/types.js';
import type { HostStore } from '../store/hosts.js';
import {
  CLOUDFLARE_HTTPS_PORTS,
  hopRangesOverlap,
  mainRole,
  nodePortUses,
  type ParsedHopRange,
  parseHopRange,
  portInHopRange,
  resolvePlanInputs,
} from './ports.js';
import { type Plan, SCHEME_BY_TOPOLOGY, schemeForTopology, sshPortFor } from './types.js';

/** 校验部署计划与方案、主机库是否一致；返回中文错误列表（空 = 合法）。 */
export function validatePlan(
  plan: Plan,
  scheme: LoadedScheme,
  hosts: Pick<HostStore, 'get'>,
): string[] {
  const errors: string[] = [];

  if (plan.scheme !== scheme.def.id) {
    errors.push(`计划的方案（${plan.scheme}）与加载的方案（${scheme.def.id}）不一致`);
  }

  // 角色展开：单机 = main；中转 = relay + 每个出口（多出口时落地机各有角色）
  let layout: ReturnType<typeof layoutFor>;
  try {
    layout = layoutFor(plan);
  } catch (err) {
    // 展开不了（例如计划里没有中转机）：给出可读的错误，而不是抛异常
    errors.push(err instanceof Error ? err.message : String(err));
    layout = { roles: [], groups: {}, hosts: {}, exits: [] };
  }
  const roles = Object.keys(layout.hosts);
  for (const r of scheme.def.hosts) {
    // 角色组（landing）在多出口时展开成多个具体角色，只要有一个出口就有主机
    const group = layout.groups[r];
    if (!group?.length) errors.push(`缺少角色的主机：${r}`);
  }
  for (const r of roles) {
    // 角色是否被方案认可：方案直接声明的角色，或某个角色组展开出来的具体角色
    const schemeRoles = new Set(scheme.def.hosts);
    const fromGroup = Object.entries(layout.groups).some(
      ([group, members]) => schemeRoles.has(group) && members.includes(r),
    );
    if (!schemeRoles.has(r) && !fromGroup) errors.push(`方案没有这个角色：${r}`);
  }

  const byHost = new Map<string, string>();
  for (const [role, id] of Object.entries(layout.hosts)) {
    if (!hosts.get(id)) errors.push(`找不到主机：${id}（角色 ${role}）`);
    const prev = byHost.get(id);
    if (prev !== undefined) errors.push(`主机 ${id} 不能同时担任两个角色：${prev}、${role}`);
    else byHost.set(id, role);
  }

  const hostIds = new Set(Object.values(layout.hosts));
  for (const id of hostIds) {
    if (!(id in plan.systemState)) errors.push(`缺少主机的系统状态（fresh / existing）：${id}`);
  }
  for (const id of Object.keys(plan.systemState)) {
    if (!hostIds.has(id)) errors.push(`系统状态里有计划之外的主机：${id}`);
  }

  // 拓扑与方案一致（自定义方案只检查角色数）
  const wantRoles = plan.topology === 'relay' ? 2 : 1;
  if (scheme.def.hosts.length !== wantRoles) {
    errors.push(
      `拓扑 ${plan.topology} 需要 ${wantRoles} 台主机，但方案 ${scheme.def.id} 有 ${scheme.def.hosts.length} 个角色`,
    );
  }
  // 出口（中转方案的落地机）：id 不重复、主机不与中转机重复、转发端口不重复
  if (plan.exits?.length) {
    if (plan.topology !== 'relay') errors.push('只有中转方案才能有多个出口');
    if (!plan.hosts.relay) errors.push('多出口的计划里缺少中转机（hosts.relay）');
    const seenId = new Set<string>();
    const seenPort = new Map<string, string>();
    for (const e of plan.exits) {
      if (seenId.has(e.id)) errors.push(`出口 id 重复：${e.id}`);
      seenId.add(e.id);
      const port = Number(e.relayPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        errors.push(`出口 ${e.id} 的中转端口不合法：${e.relayPort}`);
      }
      const prev = seenPort.get(e.relayPort);
      if (prev) errors.push(`出口 ${e.id} 和 ${prev} 用了同一个中转端口：${e.relayPort}`);
      else seenPort.set(e.relayPort, e.id);
      if (e.host === plan.hosts.relay) {
        errors.push(`出口 ${e.id} 的落地机不能是中转机自己`);
      }
      if (plan.features.relayOwnNode && plan.hosts.relay && e.id === plan.hosts.relay) {
        errors.push(
          `开启“中转机自己的节点”时，出口 id 不能与中转机主机名（${plan.hosts.relay}）相同`,
        );
      }
      if (!plan.systemState[e.host]) {
        errors.push(`缺少主机的系统状态（fresh / existing）：${e.host}`);
      }
      if (e.cdn === 'true') {
        if (!plan.features.cdn) {
          errors.push(`出口 ${e.id} 开了 CDN 备用入口，但计划里 features.cdn 没有打开`);
        }
        if (!plan.cdn?.domain) {
          errors.push(`出口 ${e.id} 开了 CDN 备用入口，需要填写域名（cdn.domain）`);
        }
      }
    }
    if (plan.cdn?.subdomain && plan.exits.filter((x) => x.cdn === 'true').length > 1) {
      errors.push(
        '多个出口都开 CDN 时不能固定子域名（cdn.subdomain）：每个出口会拿到同一个域名，第二个必然冲突；' +
          '请留空让工具按出口随机生成',
      );
    }
    if (plan.hosts.landing) errors.push('计划里同时写了 hosts.landing 和 exits，请只写一种');
  }
  if (
    Object.values(SCHEME_BY_TOPOLOGY).includes(plan.scheme) &&
    plan.scheme !== schemeForTopology(plan.topology)
  ) {
    errors.push(
      `拓扑 ${plan.topology} 对应的方案是 ${schemeForTopology(plan.topology)}，但计划写的是 ${plan.scheme}`,
    );
  }
  if (plan.features.relayOwnNode && plan.topology !== 'relay') {
    errors.push('“中转机自己的节点”只能用于中转 + 落地');
  }
  for (const f of ['cdn', 'relayOwnNode', 'hy2PortHopping', 'ipv6'] as const) {
    if (plan.features[f] && !scheme.def.capabilities.features.includes(f)) {
      errors.push(`方案 ${scheme.def.id} 暂不支持可选配置 ${f}（下一版提供）`);
    }
  }
  if (plan.features.cdn && !plan.cdn?.domain) {
    errors.push('开启 CDN 备用入口需要填写域名（cdn.domain）');
  }

  const sec = plan.security;
  if (sec.disablePassword && !sec.sshKeyLogin) {
    errors.push('禁用密码登录需要先开启密钥登录');
  }
  for (const id of Object.keys(sec.sshPorts ?? {})) {
    if (!hostIds.has(id)) errors.push(`sshPorts 里有计划之外的主机：${id}`);
  }
  if (!sec.sshKeyLogin && [...hostIds].some((id) => sshPortFor(sec, id) !== 22)) {
    errors.push('修改 SSH 端口需要开启密钥登录（改端口流程依赖密钥连接）');
  }

  // 每台机器上的端口（SSH + 节点）互不相同
  let resolved: Record<string, string> = { ...plan.inputs };
  try {
    resolved = resolvePlanInputs(plan, scheme, plan.inputs);
  } catch {
    // 缺值 / 非法值在下面单独报告；这里用已有的值尽量检查
  }
  const uses = nodePortUses(plan, scheme, resolved);
  for (const id of hostIds) {
    const sshPort = sshPortFor(sec, id);
    const mine = uses.filter((u) => u.hostId === id);
    for (const u of mine) {
      if (u.port === sshPort) errors.push(`SSH 端口不能与节点端口相同（${sshPort}，主机 ${id}）`);
    }
    const byPort = new Map<number, string[]>();
    for (const u of mine) byPort.set(u.port, [...(byPort.get(u.port) ?? []), u.input]);
    for (const [port, names] of byPort) {
      if (names.length > 1) {
        errors.push(`主机 ${id} 上的端口 ${port} 被多个用途占用：${names.join('、')}`);
      }
    }
  }
  if (plan.features.cdn && 'cdnPort' in scheme.def.inputs) {
    const raw = (resolved.cdnPort ?? '').trim();
    const n = Number(raw);
    if (raw && Number.isInteger(n) && !CLOUDFLARE_HTTPS_PORTS.includes(n)) {
      errors.push(
        `CDN 回源端口 ${n} 不是 Cloudflare 支持的 HTTPS 端口（${CLOUDFLARE_HTTPS_PORTS.join(' / ')}）`,
      );
    }
  }

  // Hysteria2 端口跳跃区间校验（格式、范围、宽度，以及与同机单端口 / 其他跳跃区间不重叠）
  const hopUses: Array<{ hostId: string; label: string; range: ParsedHopRange }> = [];
  if (plan.hy2HopRange !== undefined && plan.hy2HopRange.trim() !== '') {
    const parsed = parseHopRange(plan.hy2HopRange);
    if (!parsed) {
      errors.push(
        `Hysteria2 端口跳跃区间不合法：${plan.hy2HopRange}（格式须为 start-end，范围 20000–59999，宽度 10–10000）`,
      );
    } else {
      const hid = plan.topology === 'relay' ? plan.hosts.relay : plan.hosts[mainRole(plan)];
      if (hid) hopUses.push({ hostId: hid, label: 'hy2HopRange', range: parsed });
    }
  }
  for (const ex of plan.exits ?? []) {
    if (ex.hy2HopRange !== undefined && ex.hy2HopRange.trim() !== '') {
      const parsed = parseHopRange(ex.hy2HopRange);
      if (!parsed) {
        errors.push(
          `出口 ${ex.id} 的 Hysteria2 端口跳跃区间不合法：${ex.hy2HopRange}（格式须为 start-end，范围 20000–59999，宽度 10–10000）`,
        );
      } else {
        if (plan.hosts.relay) {
          hopUses.push({
            hostId: plan.hosts.relay,
            label: `exits.${ex.id}.hy2HopRange`,
            range: parsed,
          });
        }
        if (ex.direct === 'true') {
          hopUses.push({ hostId: ex.host, label: `exits.${ex.id}.hy2HopRange`, range: parsed });
        }
      }
    }
  }
  for (const id of hostIds) {
    const sshPort = sshPortFor(sec, id);
    const minePorts = uses.filter((u) => u.hostId === id);
    const mineHops = hopUses.filter((h) => h.hostId === id);
    for (let i = 0; i < mineHops.length; i++) {
      const h = mineHops[i] as (typeof mineHops)[number];
      if (portInHopRange(sshPort, h.range)) {
        errors.push(
          `主机 ${id} 上的 SSH 端口 ${sshPort} 与跳跃区间 ${h.range.text}（${h.label}）重叠`,
        );
      }
      for (const u of minePorts) {
        if (portInHopRange(u.port, h.range)) {
          errors.push(
            `主机 ${id} 上的端口 ${u.port}（${u.input}）与跳跃区间 ${h.range.text}（${h.label}）重叠`,
          );
        }
      }
      for (let j = i + 1; j < mineHops.length; j++) {
        const h2 = mineHops[j] as (typeof mineHops)[number];
        if (hopRangesOverlap(h.range, h2.range)) {
          errors.push(
            `主机 ${id} 上的跳跃区间 ${h.range.text}（${h.label}）与 ${h2.range.text}（${h2.label}）重叠`,
          );
        }
      }
    }
  }

  for (const k of Object.keys(plan.inputs)) {
    if (!(k in scheme.def.inputs)) errors.push(`方案没有这个输入：${k}`);
  }
  try {
    resolvePlanInputs(plan, scheme, plan.inputs);
  } catch (e) {
    errors.push((e as Error).message);
  }

  return errors;
}
