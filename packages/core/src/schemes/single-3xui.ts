import { mkdirSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { failed, outcome, type RunContext } from '../engine/context.js';
import { registerLocalAction, registerSchemeHooks } from '../engine/runner.js';
import {
  buildXuiRealityInbound,
  mihomoConfig,
  type RealityNode,
  singBoxOutbound,
  vlessShareLink,
} from '../export/reality.js';
import type { Vault } from '../secrets/vault.js';
import { deploySecretKey } from '../store/deployments.js';

export const SCHEME_ID = 'single-3xui';

/** 面板访问信息（通过 SSH 隧道访问，面板只监听 VPS 的 127.0.0.1）。 */
export async function panelAccess(vault: Vault, hostId: string) {
  const get = async (name: string) => {
    const v = await vault.get(deploySecretKey(hostId, SCHEME_ID, name));
    if (!v) throw new Error(`主机 ${hostId} 还没有部署 ${SCHEME_ID}（缺少 ${name}）`);
    return v;
  };
  return {
    port: Number(await get('panelPort')),
    basePath: await get('panelBasePath'),
    username: await get('panelUsername'),
    password: await get('panelPassword'),
  };
}

function secret(ctx: RunContext, name: string): string {
  const v = ctx.secrets[name];
  if (!v) throw new Error(`缺少密钥：${name}`);
  return v;
}

export function realityNode(ctx: RunContext): RealityNode {
  return {
    name: ctx.state.inputs.remark || 'vps-pilot-reality',
    server: ctx.host.address,
    port: Number(ctx.state.inputs.inboundPort),
    uuid: secret(ctx, 'clientUuid'),
    sni: ctx.state.inputs.realityTarget ?? '',
    publicKey: secret(ctx, 'realityPublicKey'),
    shortId: secret(ctx, 'realityShortId'),
    fingerprint: ctx.state.inputs.fingerprint || 'chrome',
  };
}

registerSchemeHooks(SCHEME_ID, {
  extraSecrets(ctx) {
    const port = Number(ctx.state.inputs.inboundPort);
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

registerLocalAction('client-probe', async (ctx) => {
  const node = realityNode(ctx);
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
  return outcome('ok', { facts: { client_probe: 'ok' }, log: [tls.detail] });
});

registerLocalAction('export-reality', async (ctx) => {
  const node = realityNode(ctx);
  if (!node.sni || !node.port) return failed('E_EXPORT', '缺少节点参数');
  mkdirSync(ctx.outputsDir, { recursive: true });
  const link = vlessShareLink(node);
  const files = {
    'share-link.txt': `${link}\n`,
    'mihomo.yaml': mihomoConfig([node]),
    'sing-box-outbound.json': `${JSON.stringify(singBoxOutbound(node), null, 2)}\n`,
  };
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(ctx.outputsDir, name), content, { mode: 0o600 });
  }
  return outcome('ok', { facts: { exported_at: new Date().toISOString() } });
});
