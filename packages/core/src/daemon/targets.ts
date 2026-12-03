/**
 * 巡检目标：读取所有已部署计划的输出目录里的 entries.json（不读密钥库），
 * 从分享链接解析出 host / port / sni（链接里的 UUID、密码等凭据一律丢弃，不进入目标）。
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { type EntryKind, readEntriesFile } from '../export/client.js';
import { DeploymentStore, PLANS_DIR } from '../store/deployments.js';
import type { HostStore } from '../store/hosts.js';
import type { TargetKind } from './judge.js';

export interface ProbeTarget {
  /** 稳定 id：`<组>|<类型>|<host>:<port>` */
  id: string;
  /** 组（一个出口）：`<计划名>/<出口 id>`；没有对应出口的主机 SSH 端口为 `ssh/<主机 id>` */
  group: string;
  groupName: string;
  kind: TargetKind;
  /** 给人看的名字，如“Reality”“SSH 端口”“CDN 备用” */
  label: string;
  host: string;
  port: number;
  /** TLS SNI：Reality 为伪装目标，CDN 为域名 */
  sni?: string;
}

export interface ParsedShareLink {
  scheme: string;
  host: string;
  port: number;
  sni?: string;
}

/** 解析 vless:// / hysteria2:// 分享链接，只取地址、端口和 sni（不保留用户信息）。解析失败返回 undefined。 */
export function parseShareLink(link: string): ParsedShareLink | undefined {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return undefined;
  }
  const scheme = url.protocol.replace(/:$/, '');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  const sni = url.searchParams.get('sni') || undefined;
  return { scheme, host, port, ...(sni ? { sni } : {}) };
}

const KIND_LABELS: Record<EntryKind, string> = {
  reality: 'Reality',
  hysteria2: 'Hysteria2（UDP，本机无法检测）',
  cdn: 'CDN 备用',
};

const targetId = (group: string, kind: TargetKind, host: string, port: number) =>
  `${group}|${kind}|${host}:${port}`;

/** 一个部署记录的 entries.json 转成目标。planKey 用来区分不同计划里同名的出口。 */
export function targetsFromEntries(
  planKey: string,
  exits: ReadonlyArray<{
    id: string;
    name: string;
    entries: ReadonlyArray<{ kind: string; shareLink: string }>;
  }>,
): ProbeTarget[] {
  const out: ProbeTarget[] = [];
  for (const exit of exits) {
    const group = `${planKey}/${exit.id}`;
    for (const e of exit.entries) {
      if (e.kind !== 'reality' && e.kind !== 'cdn' && e.kind !== 'hysteria2') continue;
      const parsed = parseShareLink(e.shareLink);
      if (!parsed) continue;
      const kind = e.kind as EntryKind;
      out.push({
        id: targetId(group, kind, parsed.host, parsed.port),
        group,
        groupName: exit.name,
        kind,
        label: KIND_LABELS[kind],
        host: parsed.host,
        port: parsed.port,
        // Reality 没有 sni 参数时退回地址本身；CDN 的 SNI 就是域名
        sni: kind === 'cdn' ? (parsed.sni ?? parsed.host) : parsed.sni,
      });
    }
  }
  return out;
}

/** 所有已部署计划的 outputs 目录（单机：deployments/<主机>/<方案>；多主机：deployments/_plans/<计划名>）。 */
export function collectDeployedTargets(dataDir: string, hosts: HostStore): ProbeTarget[] {
  const store = new DeploymentStore(dataDir);
  const root = join(dataDir, 'deployments');
  if (!existsSync(root)) return [];

  const refs: Array<{
    key: string;
    outputs: string;
    load: () => ReturnType<DeploymentStore['load']>;
  }> = [];
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    if (dir.name === PLANS_DIR) {
      for (const plan of readdirSync(join(root, dir.name), { withFileTypes: true })) {
        if (plan.isDirectory()) {
          refs.push({
            key: plan.name,
            outputs: store.outputsDir({ planName: plan.name }),
            load: () => store.load({ planName: plan.name }),
          });
        }
      }
    } else {
      for (const scheme of readdirSync(join(root, dir.name), { withFileTypes: true })) {
        if (scheme.isDirectory()) {
          refs.push({
            key: `${dir.name}/${scheme.name}`,
            outputs: store.outputsDir(dir.name, scheme.name),
            load: () => store.load(dir.name, scheme.name),
          });
        }
      }
    }
  }

  const out: ProbeTarget[] = [];
  const sshSeen = new Set<string>();
  for (const ref of refs) {
    let state: ReturnType<DeploymentStore['load']>;
    try {
      state = ref.load();
    } catch {
      continue; // 损坏的状态文件
    }
    if (!state) continue; // reset 后状态被清掉：不再巡检
    const entries = readEntriesFile(ref.outputs);
    if (!entries) continue;

    const planTargets = targetsFromEntries(ref.key, entries.exits);
    out.push(...planTargets);

    // 每台主机的 SSH 端口：归入对应出口组（单机 / 老中转用角色名，多出口落地机为 landing:<id>，中转自有节点为 hostId），否则自成一组
    for (const [role, hostId] of Object.entries(state.hosts)) {
      if (sshSeen.has(hostId)) continue;
      const host = hosts.get(hostId);
      if (!host) continue;
      sshSeen.add(hostId);
      const exitGroup =
        entries.exits.find((e) => e.id === role || role === `landing:${e.id}`) ??
        entries.exits.find((e) => e.id === hostId);
      const group = exitGroup ? `${ref.key}/${exitGroup.id}` : `ssh/${hostId}`;
      out.push({
        id: targetId(group, 'ssh', host.address, host.sshPort),
        group,
        groupName: exitGroup?.name ?? hostId,
        kind: 'ssh',
        label: `SSH 端口（${hostId}）`,
        host: host.address,
        port: host.sshPort,
      });
    }
  }
  return out;
}
