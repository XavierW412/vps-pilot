import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { failed, outcome, type RunContext, secretsOfRole } from '../engine/context.js';
import { registerLocalAction, registerSchemeHooks } from '../engine/runner.js';
import {
  buildXuiCdnInbound,
  type CdnNode,
  cdnNodeName,
  MIHOMO_XHTTP_MIN_VERSION,
  mihomoCdnProxy,
  vlessXhttpShareLink,
} from '../export/cdn.js';
import {
  buildXuiHysteria2Inbound,
  type Hysteria2Node,
  hysteria2ShareLink,
  mihomoHysteria2Proxy,
  singBoxHysteria2Outbound,
} from '../export/hysteria2.js';
import {
  buildXuiRealityInbound,
  mihomoConfig,
  type RealityNode,
  singBoxOutbound,
  vlessShareLink,
} from '../export/reality.js';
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

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = netConnect({ host, port });
    const done = (r: string) => {
      socket.destroy();
      resolve(r);
    };
    socket.setTimeout(timeoutMs, () => done('timeout'));
    socket.once('connect', () => done('ok'));
    socket.once('error', (err: NodeJS.ErrnoException) => done(err.code ?? err.message));
  });
}

/**
 * Reality 对未认证的连接会转发到伪装目标，所以用 SNI=目标 做一次普通 TLS 握手，
 * 应该拿到目标网站的真实证书。这能同时证明：端口可达、xray 在工作、Reality 配置的目标正确。
 */
function tlsProbe(
  host: string,
  port: number,
  sni: string,
  timeoutMs: number,
): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    const socket = tlsConnect({
      host,
      port,
      servername: sni,
      ALPNProtocols: ['h2', 'http/1.1'],
      rejectUnauthorized: false,
    });
    const done = (r: { ok: boolean; detail: string }) => {
      socket.destroy();
      resolve(r);
    };
    socket.setTimeout(timeoutMs, () => done({ ok: false, detail: 'TLS 握手超时' }));
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      const identityErr = checkServerIdentity(sni, cert);
      if (identityErr) {
        done({ ok: false, detail: `证书与伪装目标不匹配：${identityErr.message}` });
      } else if (!socket.authorized) {
        done({ ok: false, detail: `证书链不受信任：${String(socket.authorizationError)}` });
      } else {
        done({ ok: true, detail: `握手成功，ALPN=${socket.alpnProtocol || '无'}` });
      }
    });
    socket.once('error', (err) => done({ ok: false, detail: err.message }));
  });
}

/** Node 没有 QUIC 客户端，Hysteria2（UDP）无法从本机探测；在探测日志里写明。 */
export function udpProbeNote(ctx: RunContext): string[] {
  return hasHysteria2(ctx) ? ['Hysteria2（UDP）未从本机探测，服务端已确认在监听'] : [];
}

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
  return outcome('ok', { facts: { client_probe: 'ok' }, log: [tls.detail, ...udpProbeNote(ctx)] });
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
 * 一个出口的 Hysteria2 节点：端口与对应的 Reality 节点相同（UDP），名字加 -hy2 后缀。
 * 密码取自出口角色的密钥，证书指纹 / PEM / SNI 取自出口角色的事实（add-hysteria2 输出）；缺任何一项返回 undefined。
 */
export function hysteria2NodeFor(ctx: RunContext, reality: RealityNode, exitRole: string) {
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
  };
  return node;
}

/** 与 exportNodes 对应的 Hysteria2 节点（方案声明了 hysteria2 才导出）；缺事实的出口记入 missing。 */
export function exportHysteria2Nodes(
  ctx: RunContext,
  withParams: Record<string, string>,
): { nodes: Hysteria2Node[]; missing: string[] } {
  const out: { nodes: Hysteria2Node[]; missing: string[] } = { nodes: [], missing: [] };
  if (!hasHysteria2(ctx)) return out;
  const reals = exportNodes(ctx, withParams);
  const roles = [
    withParams.exitRole ?? ctx.role,
    ...(reals.length > 1 ? [withParams.ownRole as string] : []),
  ];
  reals.forEach((r, i) => {
    const role = roles[i] as string;
    const n = hysteria2NodeFor(ctx, r, role);
    if (n) out.nodes.push(n);
    else out.missing.push(role);
  });
  return out;
}

/**
 * CDN 备用入口节点（ cdnEnabled 为真时）：域名取自出口角色的事实 cdn_hostname，端口是方案输入 cdnPort，
 * UUID / 路径取自出口角色的密钥；缺任何一项返回 undefined。名字加 -cdn 后缀。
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
  return { name: baseName, hostname, port, uuid: sec.cdnClientUuid, path: `/${sec.cdnPath}` };
}

registerLocalAction('export-reality', async (ctx, _step, withParams) => {
  const nodes = exportNodes(ctx, withParams);
  const primary = nodes[0] as RealityNode;
  if (nodes.some((n) => !n.sni || !Number.isInteger(n.port) || n.port <= 0)) {
    return failed('E_EXPORT', '缺少节点参数');
  }
  const hy2 = exportHysteria2Nodes(ctx, withParams);
  const cdnWanted = isTruthy(withParams.cdnEnabled ?? 'false');
  const cdnNode = cdnNodeFor(ctx, withParams, primary.name);
  mkdirSync(ctx.outputsDir, { recursive: true });
  // 有 Hysteria2 节点时一定走多节点文件格式
  const multi = nodes.length > 1 || hy2.nodes.length > 0 || cdnNode !== undefined;
  const files: Record<string, string> = {
    // share-link.txt 始终是主节点（CLI 用它显示链接和二维码）
    'share-link.txt': `${vlessShareLink(primary)}\n`,
    'mihomo.yaml': mihomoConfig(nodes, hy2.nodes.map(mihomoHysteria2Proxy), {
      backupProxies: cdnNode ? [mihomoCdnProxy(cdnNode)] : [],
      notes: cdnNode
        ? [
            `CDN 备用节点（${cdnNodeName(cdnNode)}）使用 XHTTP，需要 Mihomo ${MIHOMO_XHTTP_MIN_VERSION} 或更新；它不参与自动测速组`,
          ]
        : [],
    }),
    'sing-box-outbound.json': `${JSON.stringify(singBoxOutbound(primary), null, 2)}\n`,
  };
  if (multi) {
    const links = [
      ...nodes.map(vlessShareLink),
      ...hy2.nodes.map(hysteria2ShareLink),
      // CDN 入口：分享链接 + Mihomo；sing-box 不支持 XHTTP，不导出（见 export/cdn.ts）
      ...(cdnNode ? [vlessXhttpShareLink(cdnNode)] : []),
    ];
    const outbounds = [...nodes.map(singBoxOutbound), ...hy2.nodes.map(singBoxHysteria2Outbound)];
    files['share-links.txt'] = `${links.join('\n')}\n`;
    files['sing-box-outbounds.json'] = `${JSON.stringify(outbounds, null, 2)}\n`;
  }
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(ctx.outputsDir, name), content, { mode: 0o600 });
  }
  // 上次是多节点、这次只有一个：清掉过期的多节点文件
  if (!multi) {
    for (const name of ['share-links.txt', 'sing-box-outbounds.json']) {
      rmSync(join(ctx.outputsDir, name), { force: true });
    }
  }
  const warnings = hy2.missing.map(
    (role) => `没有找到角色 ${role} 的 Hysteria2 证书事实或密码，未导出该出口的 Hysteria2 节点`,
  );
  if (cdnWanted && !cdnNode)
    warnings.push('没有找到 CDN 入口的域名事实或密钥，未导出 CDN 备用节点');
  if (cdnNode) {
    warnings.push(
      `${cdnNodeName(cdnNode)}：备用 / 慢速入口，导出到分享链接和 Mihomo（需要 ${MIHOMO_XHTTP_MIN_VERSION} 或更新）；sing-box 不支持 XHTTP，不导出`,
    );
  }
  return outcome('ok', { facts: { exported_at: new Date().toISOString() }, warnings });
});
