import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tcpProbe, tlsProbe } from '../daemon/probe.js';
import { failed, outcome, type RunContext, secretsOfRole } from '../engine/context.js';
import { registerLocalAction, registerSchemeHooks } from '../engine/runner.js';
import { buildXuiCdnInbound, type CdnNode, MIHOMO_XHTTP_MIN_VERSION } from '../export/cdn.js';
import {
  buildClientExits,
  buildClientExitsFrom,
  type ClientEntrySpec,
  type ClientExitSpec,
  clientRulesFromLock,
  ENTRIES_FILE,
  type ExitSpec,
  entriesFileOf,
  entryName,
  mihomoConfigV2,
  relayExitName,
  renderOutputsReadme,
  singBoxConfigV2,
} from '../export/client.js';
import { buildXuiHysteria2Inbound, type Hysteria2Node } from '../export/hysteria2.js';
import { buildXuiRealityInbound, type RealityNode } from '../export/reality.js';
import { SHADOWROCKET_FILE, shadowrocketConfig } from '../export/shadowrocket.js';
import { isTruthy } from '../playbook/template.js';
import type { Vault } from '../secrets/vault.js';
import { deploySecretKey } from '../store/deployments.js';

export const SCHEME_ID = 'single-3xui';

/**
 * 面板访问信息（通过 SSH 隧道访问，面板只监听 VPS 的 127.0.0.1）。
 * schemeId：密钥所属的方案（默认 single-3xui；relay-landing 的落地机 / 中转自有节点用 relay-landing）。
 */
export async function panelAccess(vault: Vault, hostId: string, schemeId: string = SCHEME_ID) {
  const get = async (name: string) => {
    const v = await vault.get(deploySecretKey(hostId, schemeId, name));
    if (!v) throw new Error(`主机 ${hostId} 还没有部署 ${schemeId}（缺少 ${name}）`);
    return v;
  };
  return {
    port: Number(await get('panelPort')),
    basePath: await get('panelBasePath'),
    username: await get('panelUsername'),
    password: await get('panelPassword'),
  };
}

function secret(ctx: RunContext, name: string, role: string = ctx.role): string {
  const v = secretsOfRole(ctx, role)[name];
  if (!v) throw new Error(`缺少密钥：${name}（角色 ${role}）`);
  return v;
}

/**
 * 入站端口：优先 with.inboundPort（relay-landing 复用本方案的步骤时传入），没有再退回方案输入 inboundPort。
 * 都没有时返回 undefined。
 */
function inboundPortOf(
  ctx: RunContext,
  withParams: Record<string, string> = {},
): number | undefined {
  const raw = (withParams.inboundPort ?? ctx.state.inputs.inboundPort ?? '').trim();
  const n = Number(raw);
  return raw && Number.isInteger(n) && n > 0 ? n : undefined;
}

/** 客户端节点的连接参数（本地动作的 with 参数）。 */
export interface NodeParams {
  /** 客户端实际连接的地址；默认是当前角色主机的地址 */
  server?: string;
  /** 客户端实际连接的端口（经中转时是中转机的端口）；默认是入站端口 */
  port?: string;
  /** 出口角色：密钥（Reality 公钥、UUID、short id）取自该角色；默认是当前角色 */
  exitRole?: string;
  /** 节点名称；默认是输入 remark */
  name?: string;
}

/**
 * 生成客户端的 Reality 节点。server / port 是客户端连接的地址（中转机），
 * 密钥取自出口角色（落地机）；SNI、指纹来自方案输入。
 */
export function realityNode(
  ctx: RunContext,
  withParams: Record<string, string> = {},
  override: NodeParams = {},
): RealityNode {
  const exitRole = override.exitRole ?? withParams.exitRole ?? ctx.role;
  const portText = override.port ?? withParams.port;
  const port = portText ? Number(portText) : (inboundPortOf(ctx, withParams) ?? Number.NaN);
  return {
    name: override.name ?? (ctx.state.inputs.remark || 'vps-pilot-reality'),
    server: override.server ?? withParams.server ?? ctx.host.address,
    port,
    uuid: secret(ctx, 'clientUuid', exitRole),
    sni: ctx.state.inputs.realityTarget ?? '',
    publicKey: secret(ctx, 'realityPublicKey', exitRole),
    shortId: secret(ctx, 'realityShortId', exitRole),
    fingerprint: ctx.state.inputs.fingerprint || 'chrome',
  };
}

/** 方案是否声明支持 Hysteria2（capabilities.protocols）。 */
function hasHysteria2(ctx: RunContext): boolean {
  return ctx.scheme.def.capabilities.protocols.includes('hysteria2');
}

registerSchemeHooks(SCHEME_ID, {
  extraSecrets(ctx, withParams, step): Record<string, string> {
    // CDN 入站：VLESS + XHTTP + TLS（独立 UUID 和随机路径）；端口 / 域名来自 with（relay-landing 复用时同样传入）
    if (step.key === `${SCHEME_ID}/add-cdn-inbound`) {
      const cdnPort = Number(withParams.cdnPort);
      const hostname = withParams.cdnHostname;
      if (!Number.isInteger(cdnPort) || cdnPort <= 0 || !hostname) return {};
      const inbound = buildXuiCdnInbound({
        port: cdnPort,
        remark: `${ctx.state.inputs.remark || 'vps-pilot-reality'}-cdn`,
        uuid: secret(ctx, 'cdnClientUuid'),
        email: `vps-pilot-cdn-${cdnPort}`,
        hostname,
        path: `/${secret(ctx, 'cdnPath')}`,
      });
      return { cdnInboundJsonB64: Buffer.from(JSON.stringify(inbound)).toString('base64') };
    }
    // 入站端口来自步骤的 with.inboundPort；方案没有任何端口信息的步骤（例如 install-3xui）不需要入站 JSON
    const port = inboundPortOf(ctx, withParams);
    if (port === undefined) return {};
    // Hysteria2 入站：只有 add-hysteria2 步骤需要（含 hy2 密码，不带 Reality 私钥）
    if (step.key === `${SCHEME_ID}/add-hysteria2`) {
      const hy2 = buildXuiHysteria2Inbound({
        port,
        remark: `${ctx.state.inputs.remark || 'vps-pilot-reality'}-hy2`,
        password: secret(ctx, 'hy2Password'),
        email: `vps-pilot-hy2-${port}`,
        target: ctx.state.inputs.realityTarget ?? '',
      });
      return { hy2InboundJsonB64: Buffer.from(JSON.stringify(hy2)).toString('base64') };
    }
    const inbound = buildXuiRealityInbound({
      port,
      remark: ctx.state.inputs.remark || 'vps-pilot-reality',
      uuid: secret(ctx, 'clientUuid'),
      email: `vps-pilot-${port}`,
      target: ctx.state.inputs.realityTarget ?? '',
      privateKey: secret(ctx, 'realityPrivateKey'),
      publicKey: secret(ctx, 'realityPublicKey'),
      shortId: secret(ctx, 'realityShortId'),
      fingerprint: ctx.state.inputs.fingerprint || 'chrome',
    });
    return { inboundJsonB64: Buffer.from(JSON.stringify(inbound)).toString('base64') };
  },
});

/** Node 没有 QUIC 客户端，Hysteria2（UDP）无法从本机探测；在探测日志里写明。 */
export function udpProbeNote(ctx: RunContext): string[] {
  return hasHysteria2(ctx) ? ['Hysteria2（UDP）未从本机探测，服务端已确认在监听'] : [];
}

/**
 * 直连探测：和 client-probe 一样，但失败只给警告（不判部署失败）。
 * 本机网络不通（代理、回环、被墙）不等于落地机的直连入口不可用，
 * 所以这里只提示，让维护者自己决定要不要在云厂商安全组放行。
 */
export async function clientProbeDirect(
  ctx: RunContext,
  _step: unknown,
  withParams: Record<string, string>,
) {
  const node = realityNode(ctx, withParams);
  if (!Number.isInteger(node.port) || node.port <= 0) {
    return failed('E_CLIENT_PROBE', '缺少连接端口（with.port 或 with.inboundPort）');
  }
  const tcp = await tcpProbe(node.server, node.port, 8_000);
  if (tcp !== 'ok') {
    return outcome('ok', {
      facts: {},
      warnings: [
        `直连入口 ${node.server}:${node.port} 从本机连不通（${tcp}）：` +
          '可能是云厂商安全组没放行这个端口，也可能只是本机网络不通；客户端里这条入口不一定可用。',
      ],
      log: [],
    });
  }
  const tls = await tlsProbe(node.server, node.port, node.sni, 10_000);
  if (!tls.ok) {
    return outcome('ok', {
      facts: {},
      warnings: [`直连入口 ${node.server}:${node.port} 握手失败：${tls.detail}`],
      log: [],
    });
  }
  return outcome('ok', {
    facts: { client_probe_direct: 'ok' },
    warnings: [],
    log: [`直连入口端口 + TLS 可达（未验证 Reality 密钥；${tls.detail}）`],
  });
}

registerLocalAction('client-probe-direct', (ctx, step, withParams) =>
  clientProbeDirect(ctx, step, withParams),
);

registerLocalAction('client-probe', async (ctx, _step, withParams) => {
  const node = realityNode(ctx, withParams);
  if (!Number.isInteger(node.port) || node.port <= 0) {
    return failed('E_CLIENT_PROBE', '缺少连接端口（with.port 或 with.inboundPort）');
  }
  const tcp = await tcpProbe(node.server, node.port, 8_000);
  if (tcp === 'timeout') {
    return failed(
      'E_CLIENT_TCP_TIMEOUT',
      `从本机连接 ${node.server}:${node.port} 超时。常见原因：云厂商安全组未放行、端口被干扰。` +
        '（如果本机正开着全局代理 / TUN 模式，探测结果可能不准确）',
    );
  }
  if (tcp !== 'ok') {
    return failed('E_CLIENT_TCP_REFUSED', `从本机连接 ${node.server}:${node.port} 失败：${tcp}`);
  }
  const tls = await tlsProbe(node.server, node.port, node.sni, 10_000);
  if (!tls.ok) return failed('E_CLIENT_TLS_FAIL', tls.detail);
  return outcome('ok', {
    facts: { client_probe: 'ok' },
    log: [`端口 + TLS 可达（未验证 Reality 密钥；${tls.detail}）`, ...udpProbeNote(ctx)],
  });
});

/** export-reality 要导出的节点：主节点 + （可选）中转机自己的节点。 */
export function exportNodes(ctx: RunContext, withParams: Record<string, string>): RealityNode[] {
  const nodes = [realityNode(ctx, withParams)];
  // ownEnabled 为真时再加“中转机自己的节点”：端口取方案输入 ownPortInput，地址是 ownRole 的主机
  if (isTruthy(withParams.ownEnabled ?? 'false')) {
    const ownRole = withParams.ownRole;
    const ownPortInput = withParams.ownPortInput;
    const host = ownRole ? ctx.roleHosts[ownRole] : undefined;
    if (!ownRole || !ownPortInput || !host) {
      throw new Error('ownEnabled 需要同时给出 ownRole 和 ownPortInput（且角色有主机）');
    }
    nodes.push(
      realityNode(
        ctx,
        {},
        {
          server: host.address,
          port: ctx.state.inputs[ownPortInput],
          exitRole: ownRole,
          name: `${nodes[0]?.name}-own`,
        },
      ),
    );
  }
  return nodes;
}

/**
 * 一个出口的 Hysteria2 节点：端口与对应的 Reality 节点相同（UDP），导出时由 buildClientExits 统一命名。
 * 密码取自出口角色的密钥，证书指纹 / PEM / SNI 取自出口角色的事实（add-hysteria2 输出）；缺任何一项返回 undefined。
 */
export function hysteria2NodeFor(
  ctx: RunContext,
  reality: RealityNode,
  exitRole: string,
  hopPorts?: string,
) {
  const facts = ctx.state.facts[exitRole] ?? {};
  const pin = facts.hy2_pin_sha256;
  const certB64 = facts.hy2_cert_b64;
  const sni = facts.hy2_sni;
  const password = secretsOfRole(ctx, exitRole).hy2Password;
  if (!pin || !certB64 || !sni || !password) return undefined;
  const node: Hysteria2Node = {
    name: `${reality.name}-hy2`,
    server: reality.server,
    port: reality.port,
    password,
    sni,
    pinSHA256: pin,
    certPem: Buffer.from(certB64, 'base64').toString('utf8'),
    ...(hopPorts ? { hopPorts } : {}),
  };
  return node;
}

/**
 * CDN 备用入口节点（ cdnEnabled 为真时）：域名取自出口角色的事实 cdn_hostname，端口是方案输入 cdnPort，
 * UUID / 路径取自出口角色的密钥；缺任何一项返回 undefined。客户端里的名字由 buildClientExits 统一决定。
 */
export function cdnNodeFor(
  ctx: RunContext,
  withParams: Record<string, string>,
  baseName: string,
): CdnNode | undefined {
  if (!isTruthy(withParams.cdnEnabled ?? 'false')) return undefined;
  const exitRole = withParams.exitRole ?? ctx.role;
  const hostname = ctx.state.facts[exitRole]?.cdn_hostname;
  const port = Number(ctx.state.inputs.cdnPort);
  const sec = secretsOfRole(ctx, exitRole);
  if (!hostname || !Number.isInteger(port) || !sec.cdnClientUuid || !sec.cdnPath) return undefined;
  return {
    name: baseName,
    hostname,
    port,
    uuid: sec.cdnClientUuid,
    path: `/${sec.cdnPath}`,
    fingerprint: ctx.state.inputs.fingerprint || 'chrome',
  };
}

function ipv6Of(ctx: RunContext, role: string): string | undefined {
  const v6 = (ctx.state.facts[role]?.public_ipv6 ?? '').trim();
  return v6 || undefined;
}

/**
 * 多出口（1 中转 + N 落地机）的客户端配置：
 * 每个出口一组，组里有「经中转」「直连」（允许时）「IPv6 备用」（开启时）「CDN 备用」（开了时）几个入口；
 * 中转机自己的节点单独一组。
 */
export function multiExitSpecs(
  ctx: RunContext,
  withParams: Record<string, string>,
  warnings: string[] = [],
): ClientExitSpec[] {
  const exits = ctx.exits ?? [];
  const relayRole = ctx.relayRole;
  const relayHost = relayRole ? ctx.roleHosts[relayRole] : undefined;
  const landingPort = Number(ctx.state.inputs.landingPort);
  const specs: ClientExitSpec[] = [];

  const hopEnabled = isTruthy(ctx.features?.hy2PortHopping ?? 'false');
  const ipv6Enabled = isTruthy(withParams.ipv6Enabled ?? ctx.features?.ipv6 ?? 'false');

  for (const ex of exits) {
    const sec = secretsOfRole(ctx, ex.role);
    const host = ctx.roleHosts[ex.role];
    const entries: ClientExitSpec['entries'] = [];
    const exHop = hopEnabled ? ex.spec.hy2HopRange?.trim() || undefined : undefined;

    // 经中转：连中转机的转发端口，出口 IP 是这台落地机
    const relayPort = Number(ex.spec.relayPort);
    if (
      relayHost &&
      Number.isInteger(relayPort) &&
      relayPort > 0 &&
      sec.clientUuid &&
      sec.realityPublicKey &&
      sec.realityShortId
    ) {
      const reality = realityNode(
        ctx,
        {},
        {
          server: relayHost.address,
          port: ex.spec.relayPort,
          exitRole: ex.role,
          name: ex.spec.id,
        },
      );
      const hy2 = hysteria2NodeFor(ctx, reality, ex.role, exHop);
      entries.push({ kind: 'reality', label: '经中转', reality, hysteria2: hy2 });
    }

    // 直连：连落地机自己的地址和节点端口
    if (
      isTruthy(ex.spec.direct) &&
      host &&
      Number.isInteger(landingPort) &&
      landingPort > 0 &&
      sec.clientUuid &&
      sec.realityPublicKey &&
      sec.realityShortId
    ) {
      const reality = realityNode(
        ctx,
        {},
        {
          server: host.address,
          port: String(landingPort),
          exitRole: ex.role,
          name: ex.spec.id,
        },
      );
      const hy2 = hysteria2NodeFor(ctx, reality, ex.role, exHop);
      entries.push({ kind: 'reality', label: '直连', reality, hysteria2: hy2 });

      if (ipv6Enabled) {
        const v6 = ipv6Of(ctx, ex.role);
        if (v6) {
          const realityV6 = realityNode(
            ctx,
            {},
            {
              server: v6,
              port: String(landingPort),
              exitRole: ex.role,
              name: ex.spec.id,
            },
          );
          const hy2V6 = hysteria2NodeFor(ctx, realityV6, ex.role, exHop);
          entries.push({
            kind: 'reality',
            label: '直连 (IPv6)',
            backup: true,
            reality: realityV6,
            hysteria2: hy2V6,
          });
        } else {
          warnings.push(`出口 ${ex.spec.id} 开启了 IPv6 入口，但主机没有公网 IPv6，已跳过`);
        }
      }
    }

    // CDN 备用：不经中转，直接回源到这台落地机
    if (isTruthy(ex.spec.cdn)) {
      const cdn = cdnNodeFor(
        ctx,
        { ...withParams, exitRole: ex.role, cdnEnabled: 'true' },
        ex.spec.id,
      );
      if (cdn) entries.push({ kind: 'cdn', label: 'CDN 备用', cdn });
    }

    if (entries.length > 0) specs.push({ id: ex.spec.id, name: ex.spec.id, entries });
  }

  // 中转机自己的节点（出口 IP 是中转机）
  if (isTruthy(withParams.ownEnabled ?? 'false') && relayRole && relayHost) {
    const ownPort = Number(ctx.state.inputs[withParams.ownPortInput ?? 'relayOwnPort']);
    const ownSec = secretsOfRole(ctx, relayRole);
    if (
      Number.isInteger(ownPort) &&
      ownPort > 0 &&
      ownSec.clientUuid &&
      ownSec.realityPublicKey &&
      ownSec.realityShortId
    ) {
      const ownHop = hopEnabled ? ctx.planHy2HopRange?.trim() || undefined : undefined;
      const reality = realityNode(
        ctx,
        {},
        {
          server: relayHost.address,
          port: String(ownPort),
          exitRole: relayRole,
          name: relayHost.id,
        },
      );
      const hy2 = hysteria2NodeFor(ctx, reality, relayRole, ownHop);
      const ownEntries: ClientEntrySpec[] = [
        { kind: 'reality', label: '直连', reality, hysteria2: hy2 },
      ];
      if (ipv6Enabled) {
        const v6 = ipv6Of(ctx, relayRole);
        if (v6) {
          const realityV6 = realityNode(
            ctx,
            {},
            {
              server: v6,
              port: String(ownPort),
              exitRole: relayRole,
              name: relayHost.id,
            },
          );
          const hy2V6 = hysteria2NodeFor(ctx, realityV6, relayRole, ownHop);
          ownEntries.push({
            kind: 'reality',
            label: 'IPv6',
            backup: true,
            reality: realityV6,
            hysteria2: hy2V6,
          });
        } else {
          warnings.push(
            `中转自有节点 ${relayHost.id} 开启了 IPv6 入口，但主机没有公网 IPv6，已跳过`,
          );
        }
      }
      // 兜底防重名：避免中转自有节点组名与某个出口 id 冲突
      const usedIds = new Set(specs.map((s) => s.id));
      let ownId = relayHost.id;
      let ownName = relayHost.id;
      if (usedIds.has(ownId)) {
        ownId = `${relayHost.id}-own`;
        for (let n = 2; usedIds.has(ownId); n++) ownId = `${relayHost.id}-own-${n}`;
        ownName = relayExitName(relayHost.id);
      }
      specs.push({
        id: ownId,
        name: ownName,
        entries: ownEntries,
      });
    }
  }
  return specs;
}

/** 多出口的导出（写到输出目录，返回 ok）。 */
export async function exportMulti(ctx: RunContext, withParams: Record<string, string>) {
  const warnings: string[] = [];
  const specs = multiExitSpecs(ctx, withParams, warnings);
  if (!specs.length) return failed('E_EXPORT', '没有可导出的入口');
  const exits = buildClientExitsFrom(specs);
  const entries = exits.flatMap((e) => e.entries);
  if (!entries.length) return failed('E_EXPORT', '没有可导出的入口');
  const rules = clientRulesFromLock(ctx.scheme.lock);
  mkdirSync(ctx.outputsDir, { recursive: true });
  const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
  const files: Record<string, string> = {
    'share-links.txt': `${entries.map((x) => x.shareLink).join('\n')}\n`,
    [ENTRIES_FILE]: json(entriesFileOf(exits)),
    'mihomo.yaml': mihomoConfigV2(exits, { rules }),
    ...(exits.some((e) => e.entries.some((x) => x.singBox))
      ? { 'sing-box.json': singBoxConfigV2(exits, { rules }) }
      : {}),
    [SHADOWROCKET_FILE]: shadowrocketConfig(exits),
  };
  files['README.md'] = renderOutputsReadme(exits, [...Object.keys(files), 'README.md']);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(ctx.outputsDir, name), content, { mode: 0o600 });
  }
  for (const e of exits) {
    const kinds = e.entries.map((x) => x.name).join('、');
    warnings.push(`出口 ${e.name}：${kinds}`);
  }
  return outcome('ok', { facts: { exported_at: new Date().toISOString() }, warnings });
}

registerLocalAction('export-reality', async (ctx, _step, withParamsIn) => {
  // 计划里显式写了 exits（多出口格式，只有一个出口也算）：按出口分组导出
  // 直连 / CDN / 经中转 这些入口按每个出口自己的开关决定
  // 老格式的计划（没有 exits）走下面的老路径，命名保持不变
  if (ctx.explicitExits && (ctx.exits?.length ?? 0) > 0) {
    return exportMulti(ctx, withParamsIn);
  }
  // 一个出口（老格式）：从中转机与出口补齐连接参数
  let withParams = withParamsIn;
  if (ctx.exits?.length === 1) {
    const ex = ctx.exits[0] as NonNullable<typeof ctx.exits>[number];
    const relayHost = ctx.relayRole ? ctx.roleHosts[ctx.relayRole] : undefined;
    withParams = {
      ...withParams,
      server: withParams.server ?? relayHost?.address ?? '',
      port: withParams.port || ex.spec.relayPort,
      exitRole: withParams.exitRole ?? ex.role,
    };
  }
  const nodes = exportNodes(ctx, withParams);
  const primary = nodes[0] as RealityNode;
  if (nodes.some((n) => !n.sni || !Number.isInteger(n.port) || n.port <= 0)) {
    return failed('E_EXPORT', '缺少节点参数');
  }
  const base = primary.name;
  const cdnWanted = isTruthy(withParams.cdnEnabled ?? 'false');
  const cdnNode = cdnNodeFor(ctx, withParams, base);
  // 出口：第一个是主出口（单机 main / 中转方案的落地 landing），其后是中转自有节点（relay）
  const roles = [
    withParams.exitRole ?? ctx.role,
    ...(nodes.length > 1 ? [withParams.ownRole as string] : []),
  ];
  const missingHy2: string[] = [];
  const missingIpv6: string[] = [];
  const hopEnabled = isTruthy(ctx.features?.hy2PortHopping ?? 'false');
  const ipv6Enabled = isTruthy(withParams.ipv6Enabled ?? ctx.features?.ipv6 ?? 'false');
  const hopRange = hopEnabled ? ctx.planHy2HopRange?.trim() || undefined : undefined;
  const specs: ExitSpec[] = nodes.map((reality, i) => {
    const role = roles[i] as string;
    const hy2 = hasHysteria2(ctx) ? hysteria2NodeFor(ctx, reality, role, hopRange) : undefined;
    if (hasHysteria2(ctx) && !hy2) missingHy2.push(role);
    let ipv6: ExitSpec['ipv6'];
    // 非中转方案或中转自有节点（exitRole === connectRole）：可加 IPv6 直连备用入口
    if (ipv6Enabled && (i > 0 || !ctx.relayRole)) {
      const v6 = ipv6Of(ctx, role);
      if (v6) {
        const realityV6: RealityNode = { ...reality, server: v6 };
        const hy2V6 = hasHysteria2(ctx)
          ? hysteria2NodeFor(ctx, realityV6, role, hopRange)
          : undefined;
        ipv6 = { reality: realityV6, hysteria2: hy2V6 };
      } else {
        missingIpv6.push(role);
      }
    }
    return {
      id: role,
      name: i === 0 ? base : relayExitName(base),
      reality,
      hysteria2: hy2,
      ...(ipv6 ? { ipv6 } : {}),
      cdn: i === 0 ? cdnNode : undefined,
    };
  });
  const exits = buildClientExits(specs);
  const entries = exits.flatMap((e) => e.entries);
  const rules = clientRulesFromLock(ctx.scheme.lock);
  mkdirSync(ctx.outputsDir, { recursive: true });
  const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
  const files: Record<string, string> = {
    // share-links.txt：每行一个入口，顺序 = 出口顺序 × 入口顺序
    'share-links.txt': `${entries.map((x) => x.shareLink).join('\n')}\n`,
    [ENTRIES_FILE]: json(entriesFileOf(exits)),
    'mihomo.yaml': mihomoConfigV2(exits, { rules }),
    // sing-box 不支持 XHTTP：CDN 入口不在其中
    ...(exits.some((e) => e.entries.some((x) => x.singBox))
      ? { 'sing-box.json': singBoxConfigV2(exits, { rules }) }
      : {}),
    [SHADOWROCKET_FILE]: shadowrocketConfig(exits),
  };
  files['README.md'] = renderOutputsReadme(exits, [...Object.keys(files), 'README.md']);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(ctx.outputsDir, name), content, { mode: 0o600 });
  }
  const warnings = missingHy2.map(
    (role) => `没有找到角色 ${role} 的 Hysteria2 证书事实或密码，未导出该出口的 Hysteria2 节点`,
  );
  for (const role of missingIpv6) {
    warnings.push(`角色 ${role} 开启了 IPv6 入口，但主机没有公网 IPv6（public_ipv6），已跳过`);
  }
  if (cdnWanted && !cdnNode)
    warnings.push('没有找到 CDN 入口的域名事实或密钥，未导出 CDN 备用节点');
  if (cdnNode) {
    warnings.push(
      `${entryName(base, 'cdn')}：备用 / 慢速入口，导出到分享链接和 Mihomo（需要 ${MIHOMO_XHTTP_MIN_VERSION} 或更新）；sing-box 不支持 XHTTP，不导出`,
    );
  }
  return outcome('ok', { facts: { exported_at: new Date().toISOString() }, warnings });
});
