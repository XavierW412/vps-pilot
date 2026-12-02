import {
  addSecretValue,
  fetchHostKey,
  HostKeyMismatchError,
  type HostRecord,
  hostSecretKeys,
  planHostIds,
  Redactor,
  type SshTarget,
} from '@vps-pilot/core';
import { probeTarget, removeHostRecords } from '../../host-flow.js';
import { validators } from '../../prompts.js';
import { HttpError, type Router, requireString, safeMessage, type UiDeps } from '../types.js';
import { hostView } from './state.js';

/** 整数端口（1-65535），缺省用 fallback。 */
function parsePort(v: unknown, fallback: number): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  if (validators.port(String(n)) !== undefined) {
    throw new HttpError(400, 'E_BAD_REQUEST', '端口应为 1-65535 之间的整数');
  }
  return n;
}

export function registerHostRoutes(router: Router, deps: UiDeps): void {
  const { env } = deps;

  router.add('POST', '/api/hosts', async ({ body, json }) => {
    const b = await body();
    const id = requireString(b, 'id') as string;
    const address = (requireString(b, 'address') as string).trim();
    const username = (requireString(b, 'username', { optional: true }) ?? 'root').trim();
    const port = parsePort(b.port, 22);
    const password = requireString(b, 'password', { optional: true });
    const privateKey = requireString(b, 'privateKey', { optional: true });
    const provider = requireString(b, 'provider', { optional: true })?.trim() || undefined;
    const trust = requireString(b, 'trustFingerprint', { optional: true });

    // 请求里的密钥值登记进脱敏器：后端自己产生的错误信息不会带出它们
    const redactor = new Redactor();
    addSecretValue(redactor, 'sshPassword', password);
    addSecretValue(redactor, 'sshPrivateKey', privateKey);

    const idError = validators.id(id);
    if (idError) throw new HttpError(400, 'E_BAD_REQUEST', idError);
    if (env.hosts.get(id)) throw new HttpError(409, 'E_HOST_EXISTS', '这个主机名已经被使用');
    if (!password && !privateKey) {
      throw new HttpError(400, 'E_BAD_REQUEST', '需要填写密码或私钥');
    }

    // 密码优先；私钥内容只进密钥库（auth=vault-key），不记录文件路径
    const auth: HostRecord['auth'] = password ? 'password' : 'vault-key';

    // 第一阶段：用户还没确认指纹，只握手取指纹，绝不把密码 / 私钥发给服务器
    if (!trust) {
      let fingerprint: string;
      try {
        fingerprint = await (deps.fetchHostKey ?? fetchHostKey)({ host: address, port });
      } catch (err) {
        throw new HttpError(
          400,
          'E_SSH_CONNECT',
          `连接失败：${safeMessage(err, redactor)}（主机信息没有保存）`,
        );
      }
      throw new HttpError(
        409,
        'E_HOSTKEY_CONFIRM',
        '这是第一次连接这台主机，请核对它的指纹（可到 VPS 厂商控制台或服务器上核对）后确认信任',
        { fingerprint },
      );
    }

    // 第二阶段：带用户确认过的指纹做真正的连通测试；指纹不一致按指纹变化处理
    const target: SshTarget = {
      host: address,
      port,
      username,
      ...(password ? { password: password.trim() } : { privateKey }),
      knownHostKey: trust,
    };
    let probe: Awaited<ReturnType<typeof probeTarget>>;
    try {
      probe = await probeTarget(target, deps.connect);
    } catch (err) {
      if (err instanceof HostKeyMismatchError) {
        throw new HttpError(409, 'E_HOSTKEY_MISMATCH', '主机指纹与你确认的不一致，请重新连接确认');
      }
      throw new HttpError(
        400,
        'E_SSH_CONNECT',
        `连接失败：${safeMessage(err, redactor)}（主机信息没有保存）`,
      );
    }
    if (probe.hostKey !== trust) {
      throw new HttpError(409, 'E_HOSTKEY_MISMATCH', '主机指纹与你确认的不一致，请重新连接确认');
    }

    const host: HostRecord = {
      id,
      address,
      sshPort: port,
      username,
      auth,
      hostKey: probe.hostKey,
      provider,
      createdAt: new Date().toISOString(),
    };
    if (password) await env.vault.set(hostSecretKeys.sshPassword(id), password.trim());
    else await env.vault.set(hostSecretKeys.sshPrivateKey(id), privateKey as string);
    env.hosts.upsert(host);
    json(201, { host: hostView(host), os: probe.os, isRoot: probe.isRoot });
  });

  router.add('DELETE', '/api/hosts/:id', async ({ params, query, noContent }) => {
    const id = params.id as string;
    const host = env.hosts.get(id);
    if (!host) throw new HttpError(404, 'E_HOST_NOT_FOUND', `找不到主机：${id}`);
    // 正在运行的计划用着这台主机时不能删
    const active = deps.runs.activeRun();
    if (active) {
      const plan = env.plans.list().find((p) => p.name === active.plan);
      if (plan && planHostIds(plan).includes(id)) {
        throw new HttpError(409, 'E_RUN_ACTIVE', '这台主机正在被运行中的部署使用，请先中止运行');
      }
    }
    // 与 host remove 相同的限制：本工具管理的私钥是登录这台机器的唯一凭据，需要明确确认
    if (host.auth === 'vault-key' && query.get('confirm') !== '1') {
      throw new HttpError(
        409,
        'E_CONFIRM_REQUIRED',
        '这会删除登录这台机器的唯一私钥；如果已关闭密码登录，删除后将无法登录。建议先用 vps-pilot host export-key 导出私钥，确认后带 confirm=1 重试',
      );
    }
    await removeHostRecords(env, id);
    noContent();
  });
}
