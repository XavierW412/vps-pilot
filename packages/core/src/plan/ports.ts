import { exitRoleName } from '../engine/roles.js';
import { resolveInputs } from '../playbook/inputs.js';
import type { LoadedScheme } from '../playbook/types.js';
import { randomPort } from '../util/random.js';
import { type Plan, sshPortFor } from './types.js';

/** 节点端口（Reality TCP + Hysteria2 UDP 共用端口号）的随机范围；写在 scheme.yaml 的 random 里，这里只用于文档与测试。 */
export const NODE_PORT_MIN = 20000;
export const NODE_PORT_MAX = 29999;

/** CDN 回源端口的随机候选（Cloudflare 代理 HTTPS 流量支持的端口）。 */
export const CDN_PORT_CHOICES = [2053, 2083, 2087, 2096, 8443];

/** Cloudflare 能代理的 HTTPS 端口全集（用户自己填写 cdnPort 时的合法范围）。 */
export const CLOUDFLARE_HTTPS_PORTS = [443, 2053, 2083, 2087, 2096, 8443];

/** Hysteria2 端口跳跃的合法范围、默认自动分配区间与宽度限制。 */
export const HOP_RANGE_MIN = 20000;
export const HOP_RANGE_MAX = 59999;
export const HOP_ALLOC_MIN = 30000;
export const HOP_ALLOC_MAX = 39999;
export const HOP_ALLOC_STEP = 1000;
export const HOP_WIDTH_MIN = 10;
export const HOP_WIDTH_MAX = 10000;

export interface ParsedHopRange {
  start: number;
  end: number;
  text: string;
}

/** 解析并校验 Hysteria2 端口跳跃区间（如 "30000-30999"）；不合法返回 undefined。 */
export function parseHopRange(raw: string | undefined): ParsedHopRange | undefined {
  const trimmed = (raw ?? '').trim();
  const m = /^(\d+)-(\d+)$/.exec(trimmed);
  if (!m) return undefined;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return undefined;
  if (start < HOP_RANGE_MIN || end > HOP_RANGE_MAX || start >= end) return undefined;
  const width = end - start + 1;
  if (width < HOP_WIDTH_MIN || width > HOP_WIDTH_MAX) return undefined;
  return { start, end, text: `${start}-${end}` };
}

export function hopRangesOverlap(a: ParsedHopRange, b: ParsedHopRange): boolean {
  return a.start <= b.end && b.start <= a.end;
}

export function portInHopRange(port: number, r: ParsedHopRange): boolean {
  return port >= r.start && port <= r.end;
}

type PlanShape = Pick<Plan, 'topology' | 'features' | 'hosts' | 'exits'>;

/** 方案里一个端口输入占用哪台机器的端口。 */
export interface PortSlot {
  input: string;
  role: string;
  /** 角色对应的主机 id（计划里没有该角色时为空） */
  hostId?: string;
  /** 当前拓扑 / 可选配置下是否真的会监听 */
  applicable: boolean;
  /** 只需要对 Cloudflare 开放（CDN 回源） */
  cloudflareOnly?: boolean;
  /** 写死的端口（不是方案输入，例如每个出口在中转机上的转发端口） */
  port?: number;
}

/** 单机拓扑的角色：计划里的第一个角色（single-3xui 为 main）。 */
export function mainRole(plan: Pick<Plan, 'hosts'>): string {
  return Object.keys(plan.hosts)[0] ?? 'main';
}

/**
 * 端口输入 → 机器。按拓扑与可选配置决定；
 * 传入方案时，方案里没有被上面覆盖的 port 输入按“第一个角色、始终监听”处理（兼容自定义方案）。
 */
export function portSlots(plan: PlanShape, scheme?: Pick<LoadedScheme, 'def'>): PortSlot[] {
  const slot = (
    input: string,
    role: string,
    applicable: boolean,
    cloudflareOnly = false,
    hostId?: string,
    port?: number,
  ): PortSlot => ({
    input,
    role,
    hostId: hostId ?? plan.hosts[role],
    applicable,
    ...(cloudflareOnly ? { cloudflareOnly } : {}),
    ...(port === undefined ? {} : { port }),
  });
  let slots: PortSlot[];
  const exits = plan.exits ?? [];
  if (plan.topology === 'relay' && exits.length) {
    // 多出口：每个落地机有自己的节点端口与（可选）CDN 回源端口；中转机上有各出口的转发端口
    slots = [
      slot('relayOwnPort', 'relay', plan.features.relayOwnNode),
      // 各出口在中转机上的转发端口：也要登记，才能查出"和 SSH 端口撞了""两个出口撞了"
      ...exits.map((e) =>
        slot(
          `exits.${e.id}.relayPort`,
          'relay',
          true,
          false,
          plan.hosts.relay,
          Number(e.relayPort),
        ),
      ),
      ...exits.map((e) =>
        slot('landingPort', exitRoleName(e.id, exits.length, true), true, false, e.host),
      ),
      // CDN 回源端口：所有落地机用同一个端口号（在不同的机器上），每个开 CDN 的出口各登记一个，
      // 这样它和该机上的其它端口（落地机节点端口、SSH 端口）的冲突都能查出来；
      // 没有任何出口开 CDN 时放一个不适用槽位，避免下面被当作自定义方案端口误判为必填
      ...(exits.some((e) => e.cdn === 'true')
        ? exits
            .filter((e) => e.cdn === 'true')
            .map((e) => slot('cdnPort', exitRoleName(e.id, exits.length, true), true, true, e.host))
        : [slot('cdnPort', 'landing', false, true)]),
    ];
  } else if (plan.topology === 'relay') {
    slots = [
      slot('relayPort', 'relay', true),
      slot('landingPort', 'landing', true),
      slot('relayOwnPort', 'relay', plan.features.relayOwnNode),
      slot('cdnPort', 'landing', plan.features.cdn, true),
    ];
  } else {
    const main = mainRole(plan);
    slots = [slot('inboundPort', main, true), slot('cdnPort', main, plan.features.cdn, true)];
  }
  if (scheme) {
    const first = scheme.def.hosts[0] ?? mainRole(plan);
    // 多出口时中转端口在每个出口里（exits[].relayPort），全局的 relayPort 用不到
    const skip = new Set(plan.topology === 'relay' && exits.length ? ['relayPort'] : []);
    for (const [name, def] of Object.entries(scheme.def.inputs)) {
      if (skip.has(name)) continue;
      if (def.type === 'port' && !slots.some((s) => s.input === name)) {
        slots.push(slot(name, first, true));
      }
    }
  }
  return slots;
}

/** 某台主机上要监听的节点端口（已解析的输入里有合法值的、当前会监听的）。 */
export interface NodePortUse {
  role: string;
  hostId: string;
  input: string;
  port: number;
}

export function nodePortUses(
  plan: PlanShape,
  scheme: LoadedScheme,
  inputs: Record<string, string>,
) {
  const out: NodePortUse[] = [];
  for (const s of portSlots(plan, scheme)) {
    if (!s.applicable || !s.hostId) continue;
    // 写死的端口（例如每个出口在中转机上的转发端口）不在方案输入里
    if (s.port !== undefined) {
      if (Number.isInteger(s.port) && s.port > 0)
        out.push({ role: s.role, hostId: s.hostId, input: s.input, port: s.port });
      continue;
    }
    if (!(s.input in scheme.def.inputs)) continue;
    const n = Number((inputs[s.input] ?? '').trim());
    if (Number.isInteger(n) && n > 0)
      out.push({ role: s.role, hostId: s.hostId, input: s.input, port: n });
  }
  return out;
}

/** 当前拓扑和可选配置下用不到的随机 / 候选端口输入名（缺值不算错）。 */
export function inapplicablePortInputs(plan: PlanShape, scheme: LoadedScheme): string[] {
  const slots = portSlots(plan, scheme);
  return Object.entries(scheme.def.inputs)
    .filter(([, def]) => def.type === 'port' && (def.random || def.choices))
    .map(([name]) => name)
    .filter((name) => !slots.find((s) => s.input === name)?.applicable);
}

/** 解析计划的方案输入：只要求当前会用到的随机端口有值。 */
export function resolvePlanInputs(
  plan: PlanShape,
  scheme: LoadedScheme,
  given: Record<string, string>,
): Record<string, string> {
  return resolveInputs(scheme, given, inapplicablePortInputs(plan, scheme));
}

export interface AllocateContext {
  /** 返回 [min, max] 内的整数（含两端）；默认密码学随机，测试注入固定序列 */
  random?: (min: number, max: number) => number;
  /**
   * 同主机同方案上次部署状态里的 inputs：缺失的端口先用上次的值（已部署的机器重跑不换端口），
   * 用户显式填写的优先；没有上次值才随机。
   */
  previous?: Record<string, string>;
}

export interface AllocateResult {
  plan: Plan;
  /** 本次补上的输入（名称 → 端口）：沿用上次部署的值，或新随机的 */
  allocated: Record<string, string>;
}

/**
 * 为计划里缺失的 random / choices 端口输入分配端口；用户已填的保留。
 * 同一台主机上的所有端口（含该主机的 SSH 端口和用户已填的端口）互不相同：
 * 冲突时在范围内顺延（random 到 max 后回绕到 min，choices 按列表顺序循环），所以结果由随机数唯一决定。
 */
export function allocatePorts(
  plan: Plan,
  scheme: LoadedScheme,
  ctx: AllocateContext = {},
): AllocateResult {
  const rng = ctx.random ?? randomPort;
  const slots = portSlots(plan, scheme);
  const inputs = { ...plan.inputs };
  const takenBy = new Map<string, Set<number>>();
  const keyOf = (s: PortSlot) => s.hostId ?? s.role;
  const takenFor = (s: PortSlot): Set<number> => {
    let set = takenBy.get(keyOf(s));
    if (!set) {
      set = new Set();
      if (s.hostId) set.add(sshPortFor(plan.security, s.hostId));
      takenBy.set(keyOf(s), set);
    }
    return set;
  };
  // 先登记用户已填的端口与固定端口槽位（例如 exits[].relayPort）
  for (const s of slots) {
    if (!s.applicable) continue;
    if (s.port !== undefined) {
      if (Number.isInteger(s.port) && s.port > 0) takenFor(s).add(s.port);
      continue;
    }
    const n = Number((inputs[s.input] ?? '').trim());
    if (Number.isInteger(n) && n > 0) takenFor(s).add(n);
  }
  // 登记已指定的 Hysteria2 端口跳跃区间，避免后续随机端口落入跳跃区间
  const takenRangesByHost = new Map<string, ParsedHopRange[]>();
  const addTakenRange = (hostId: string | undefined, r: ParsedHopRange) => {
    if (!hostId) return;
    takenRangesByHost.set(hostId, [...(takenRangesByHost.get(hostId) ?? []), r]);
  };
  const parsedPlanHop = plan.features.hy2PortHopping ? parseHopRange(plan.hy2HopRange) : undefined;
  if (parsedPlanHop) {
    if (plan.topology === 'single') {
      addTakenRange(plan.hosts[mainRole(plan)], parsedPlanHop);
    } else if (plan.topology === 'relay') {
      addTakenRange(plan.hosts.relay, parsedPlanHop);
    }
  }
  if (plan.features.hy2PortHopping && plan.topology === 'relay' && plan.exits?.length) {
    for (const ex of plan.exits) {
      const r = parseHopRange(ex.hy2HopRange);
      if (!r) continue;
      addTakenRange(plan.hosts.relay, r);
      if (ex.direct === 'true') addTakenRange(ex.host, r);
    }
  }
  const isPortTakenOnSlots = (matched: PortSlot[], port: number): boolean =>
    matched.some((s) => {
      if (takenFor(s).has(port)) return true;
      if (!s.hostId) return false;
      return (takenRangesByHost.get(s.hostId) ?? []).some((r) => portInHopRange(port, r));
    });

  const slotsFor = (name: string) => slots.filter((x) => x.input === name && x.applicable);
  const markTaken = (matched: PortSlot[], port: number) => {
    for (const s of matched) takenFor(s).add(port);
  };

  const allocated: Record<string, string> = {};
  // 先沿用上次部署的端口（只填缺的）
  for (const [name, def] of Object.entries(scheme.def.inputs)) {
    if (def.type !== 'port' || !(def.random || def.choices)) continue;
    if ((inputs[name] ?? '').trim()) continue;
    const matched = slotsFor(name);
    const prev = (ctx.previous?.[name] ?? '').trim();
    const n = Number(prev);
    if (!matched.length || !prev || !Number.isInteger(n) || n < 1 || n > 65535) continue;
    if (isPortTakenOnSlots(matched, n)) continue;
    markTaken(matched, n);
    inputs[name] = prev;
    allocated[name] = prev;
  }
  for (const [name, def] of Object.entries(scheme.def.inputs)) {
    if (def.type !== 'port' || !(def.random || def.choices)) continue;
    if ((inputs[name] ?? '').trim()) continue;
    const matched = slotsFor(name);
    if (!matched.length) continue;
    // 共享输入（如多出口的 landingPort / cdnPort）：合并所有对应主机的已用端口后再选
    const taken = new Set<number>();
    const ranges: ParsedHopRange[] = [];
    for (const s of matched) {
      for (const p of takenFor(s)) taken.add(p);
      if (s.hostId) ranges.push(...(takenRangesByHost.get(s.hostId) ?? []));
    }
    const portBusy = (p: number) => taken.has(p) || ranges.some((r) => portInHopRange(p, r));
    let port: number | undefined;
    if (def.random) {
      const { min, max } = def.random;
      let p = rng(min, max);
      for (let i = 0; i <= max - min; i++) {
        if (!portBusy(p)) {
          port = p;
          break;
        }
        p = p >= max ? min : p + 1;
      }
    } else if (def.choices) {
      const list = def.choices.map(Number);
      const start = rng(0, list.length - 1);
      for (let i = 0; i < list.length; i++) {
        const p = list[(start + i) % list.length] as number;
        if (!portBusy(p)) {
          port = p;
          break;
        }
      }
    }
    if (port === undefined) throw new Error(`没有可用的端口：${def.title}（${name}）`);
    markTaken(matched, port);
    inputs[name] = String(port);
    allocated[name] = String(port);
  }

  // 为开启 Hysteria2 端口跳跃且尚未指定区间的目标分配 30000–39999 内连续 1000 端口段
  let nextPlan: Plan = { ...plan, inputs };
  if (plan.features.hy2PortHopping) {
    const pickHopRange = (hostIds: Array<string | undefined>): string => {
      const hosts = [...new Set(hostIds.filter((h): h is string => Boolean(h)))];
      const candidates: ParsedHopRange[] = [];
      for (
        let start = HOP_ALLOC_MIN;
        start + HOP_ALLOC_STEP - 1 <= HOP_ALLOC_MAX;
        start += HOP_ALLOC_STEP
      ) {
        candidates.push({
          start,
          end: start + HOP_ALLOC_STEP - 1,
          text: `${start}-${start + HOP_ALLOC_STEP - 1}`,
        });
      }
      const startIdx = rng(0, candidates.length - 1);
      for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[(startIdx + i) % candidates.length] as ParsedHopRange;
        const busy = hosts.some((hid) => {
          const singlePorts = takenBy.get(hid);
          if (singlePorts && [...singlePorts].some((p) => portInHopRange(p, cand))) return true;
          const ranges = takenRangesByHost.get(hid) ?? [];
          return ranges.some((r) => hopRangesOverlap(r, cand));
        });
        if (!busy) {
          for (const hid of hosts) addTakenRange(hid, cand);
          return cand.text;
        }
      }
      throw new Error('没有可用的 Hysteria2 端口跳跃区间（30000–39999）');
    };

    if (plan.topology === 'relay' && plan.exits?.length) {
      const relayHostId = plan.hosts.relay;
      const exits = plan.exits.map((ex) => {
        if ((ex.hy2HopRange ?? '').trim()) return ex;
        const range = pickHopRange([relayHostId, ex.direct === 'true' ? ex.host : undefined]);
        allocated[`exits.${ex.id}.hy2HopRange`] = range;
        return { ...ex, hy2HopRange: range };
      });
      nextPlan = { ...nextPlan, exits };
      if (plan.features.relayOwnNode && !(plan.hy2HopRange ?? '').trim()) {
        const range = pickHopRange([relayHostId]);
        nextPlan = { ...nextPlan, hy2HopRange: range };
        allocated.hy2HopRange = range;
      }
    } else if (!(plan.hy2HopRange ?? '').trim()) {
      const hostId = plan.topology === 'relay' ? plan.hosts.relay : plan.hosts[mainRole(plan)];
      const range = pickHopRange([hostId]);
      nextPlan = { ...nextPlan, hy2HopRange: range };
      allocated.hy2HopRange = range;
    }
  }

  return { plan: nextPlan, allocated };
}

/** 计划里还缺值、且当前会用到的 random / choices 端口输入名。 */
export function missingPortInputs(plan: Plan, scheme: LoadedScheme): string[] {
  const skip = new Set(inapplicablePortInputs(plan, scheme));
  return Object.entries(scheme.def.inputs)
    .filter(
      ([name, def]) =>
        def.type === 'port' &&
        (def.random || def.choices) &&
        !skip.has(name) &&
        !(plan.inputs[name] ?? '').trim(),
    )
    .map(([name]) => name);
}
