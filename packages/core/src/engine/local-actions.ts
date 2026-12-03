import ssh2 from 'ssh2';
import { deliveryDir, deliveryNameFor, exportKeyToBundle } from '../delivery/bundle.js';
import { addSecretValue } from '../secrets/redact.js';
import type { SshLike, SshTarget } from '../ssh/client.js';
import { type HostRecord, hostSecretKeys, sshTargetFor } from '../store/hosts.js';
import { failed, outcome, type RunContext, sleep } from './context.js';
import { registerLocalAction } from './runner.js';

// ssh2 是 CommonJS 包，Node 的 ESM 只识别出部分命名导出（没有 utils），所以从默认导出里取
const { utils } = ssh2;

/**
 * 通用本地动作：用一个全新的 SSH 连接确认没有失联。
 * 用在防火墙等“可能导致失联”的步骤之后、取消自动回滚之前。
 */
registerLocalAction('ssh-recheck', async (ctx, _step, withParams) => {
  try {
    const fresh = await ctx.reconnect();
    const res = await fresh.exec('true', { timeoutMs: 15_000 });
    fresh.close();
    if (res.code !== 0) return failed('E_SSH_RECHECK', `新连接执行命令失败（退出码 ${res.code}）`);
    return outcome('ok');
  } catch (err) {
    const rollback = withParams.rollbackSec ?? '300';
    return failed(
      'E_SSH_RECHECK',
      `新的 SSH 连接失败：${err instanceof Error ? err.message : String(err)}。` +
        `VPS 上的自动回滚任务会在约 ${rollback} 秒内恢复之前的配置，请稍后重试`,
    );
  }
});

/**
 * 系统更新后如果需要重启（事实 reboot_required=1），就重启并等待 SSH 恢复。
 * 用 systemd-run 延迟几秒触发，保证命令能正常返回；用 boot_id 判断确实重启过。
 */
registerLocalAction('reboot-if-required', async (ctx, step) => {
  if (ctx.facts.reboot_required !== '1') {
    return outcome('not_applicable', { log: ['不需要重启'] });
  }
  const shell = ctx.isRoot ? 'bash -s' : 'sudo -n bash -s';
  const before = await ctx.ssh.exec('cat /proc/sys/kernel/random/boot_id', { timeoutMs: 15_000 });
  const bootId = before.stdout.trim();
  ctx.ui.info('系统更新需要重启，正在重启 VPS 并等待恢复（通常 1–3 分钟）…');
  const res = await ctx.ssh.exec(shell, {
    stdin: 'systemd-run --quiet --on-active=3 /bin/systemctl reboot </dev/null\n',
    timeoutMs: 15_000,
  });
  if (res.code !== 0) {
    return failed('E_REBOOT', `安排重启失败：${ctx.redactor.redact(res.stdout + res.stderr)}`);
  }
  ctx.ssh.close();
  await sleep(20_000);

  const deadline = Date.now() + (step.timeoutSec - 30) * 1000;
  for (;;) {
    try {
      const ssh = await ctx.ensureConnected(15);
      const after = await ssh.exec('cat /proc/sys/kernel/random/boot_id; uname -r', {
        timeoutMs: 15_000,
      });
      const [newBootId, kernel] = after.stdout.trim().split('\n');
      if (newBootId && newBootId !== bootId) {
        return outcome('ok', {
          facts: { reboot_required: '0', kernel: kernel ?? '' },
          log: [`已重启，当前内核 ${kernel}`],
        });
      }
      // 连上了但还是旧系统：重启还没开始，再等一下
      ssh.close();
    } catch {
      // 还在重启中
    }
    if (Date.now() > deadline) {
      return failed(
        'E_REBOOT_TIMEOUT',
        '重启后在规定时间内没有恢复 SSH，请到厂商控制台查看 VPS 状态',
      );
    }
    await sleep(10_000);
  }
});

/** 更新主机记录（基于库里最新的记录），并同步 ctx.host 与 ctx.roleHosts。 */
function updateHost(ctx: RunContext, patch: Partial<HostRecord>): HostRecord {
  const updated: HostRecord = { ...ctx.hosts.require(ctx.host.id), ...patch };
  ctx.hosts.upsert(updated);
  ctx.host = updated;
  ctx.roleHosts[ctx.role] = updated;
  return updated;
}

/** 让本角色的公钥可被占位符还原（公钥不是秘密，保持和其他密钥一致）；私钥只脱敏。 */
function registerKeyPair(ctx: RunContext, privateKey: string, publicKey: string): void {
  // 私钥逐行登记：单独引用某一行时也要能打码
  addSecretValue(ctx.redactor, `sshPrivateKey.${ctx.role}`, privateKey);
  ctx.secrets.sshPublicKey = publicKey;
  ctx.revealer.add('sshPublicKey', publicKey);
}

/** 用一个新连接执行 true，确认能登录；结束后关闭。 */
async function probeLogin(ctx: RunContext, target: SshTarget): Promise<void> {
  let conn: SshLike | undefined;
  try {
    conn = await ctx.connectWith(target);
    const res = await conn.exec('true', { timeoutMs: 15_000 });
    if (res.code !== 0) throw new Error(`命令退出码 ${res.code}`);
  } finally {
    conn?.close();
  }
}

export type KeyPairGenerator = (comment: string) => { private: string; public: string };

const defaultKeyGen: KeyPairGenerator = (comment) =>
  utils.generateKeyPairSync('ed25519', { comment });

/**
 * 生成 ed25519 密钥对并立即用 parseKey 自检（ssh2 约 0.5% 概率生成无法解析的私钥）；
 * 解析失败或推不出公钥就重新生成，最多 maxTries 次。
 */
export function generateValidKeyPair(
  comment: string,
  gen: KeyPairGenerator = defaultKeyGen,
  maxTries = 10,
): { private: string; public: string } {
  for (let i = 0; i < maxTries; i++) {
    const pair = gen(comment);
    const parsed = utils.parseKey(pair.private);
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (key && !(key instanceof Error)) {
      try {
        key.getPublicSSH();
        return pair;
      } catch {
        // 推不出公钥：重新生成
      }
    }
  }
  throw new Error(`生成的 SSH 私钥连续 ${maxTries} 次无法解析`);
}

/**
 * 在本机生成这台主机专用的 ed25519 密钥对，保存到密钥库；库里已有就沿用。
 * 私钥只注册到脱敏器；公钥作为 SECRET_SSH_PUBLIC_KEY 交给 install-key.sh。
 */
registerLocalAction('ssh-keygen', async (ctx) => {
  const id = ctx.host.id;
  const existingPriv = await ctx.vault.get(hostSecretKeys.sshPrivateKey(id));
  const existingPub = await ctx.vault.get(hostSecretKeys.sshPublicKey(id));
  if (existingPriv && existingPub) {
    registerKeyPair(ctx, existingPriv, existingPub);
    return outcome('satisfied', { log: ['密钥库里已有这台主机的 SSH 密钥，沿用'] });
  }
  if (existingPriv) {
    // 有私钥没公钥：从私钥推出公钥补回，不重新生成（否则会丢掉已经装到 VPS 上的密钥）
    const parsed = utils.parseKey(existingPriv);
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!key || key instanceof Error) {
      return failed('E_SSH_KEYGEN', '密钥库里的 SSH 私钥无法解析，无法推出公钥');
    }
    const comment = key.comment ? ` ${key.comment}` : ` vps-pilot@${id}`;
    const publicKey = `${key.type} ${key.getPublicSSH().toString('base64')}${comment}`;
    await ctx.vault.set(hostSecretKeys.sshPublicKey(id), publicKey);
    registerKeyPair(ctx, existingPriv, publicKey);
    return outcome('satisfied', { log: ['已从库里的私钥推出公钥并补回密钥库'] });
  }
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  let pair: { private: string; public: string };
  try {
    pair = generateValidKeyPair(`vps-pilot@${id}-${date}`);
  } catch (err) {
    return failed('E_SSH_KEYGEN', err instanceof Error ? err.message : String(err));
  }
  const publicKey = pair.public.trim();
  await ctx.vault.setMany({
    [hostSecretKeys.sshPrivateKey(id)]: pair.private,
    [hostSecretKeys.sshPublicKey(id)]: publicKey,
  });
  registerKeyPair(ctx, pair.private, publicKey);
  return outcome('ok', { log: ['已生成 ed25519 密钥对，私钥保存在本地密钥库'] });
});

/**
 * 关密码登录之前先把私钥交付出去（并校验能解析）。
 * 否则密码一关，私钥就只剩本地密钥库：机器一旦登不上（或本地数据目录丢了）就再也拿不回来。
 */
function deliverPrivateKey(ctx: RunContext, privateKey: string): string | undefined {
  const dir = deliveryDir(deliveryNameFor(ctx.state));
  const parsed = utils.parseKey(privateKey);
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key || key instanceof Error) {
    throw new Error('私钥无法解析，没有导出（也没有关闭密码登录）');
  }
  const publicKey = ctx.secrets.sshPublicKey;
  const path = exportKeyToBundle(dir, ctx.host.id, privateKey, publicKey);
  return path;
}
/** 用库里的私钥新建连接验证，成功后把主机记录切换为密钥登录（密码仍留在密钥库）。 */
registerLocalAction('ssh-key-switch', async (ctx) => {
  const latest = ctx.hosts.require(ctx.host.id);
  const privateKey = await ctx.vault.get(hostSecretKeys.sshPrivateKey(latest.id));
  if (!privateKey) {
    return failed(
      'E_SSH_KEY_LOGIN',
      `主机 ${latest.id} 缺少 SSH 私钥（密钥库），请重跑 ssh-key 模块`,
    );
  }
  const target: SshTarget = {
    host: latest.address,
    port: latest.sshPort,
    username: latest.username,
    knownHostKey: latest.hostKey,
    privateKey,
  };
  try {
    await probeLogin(ctx, target);
  } catch (err) {
    return failed(
      'E_SSH_KEY_LOGIN',
      `用密钥登录失败：${err instanceof Error ? err.message : String(err)}。` +
        '公钥可能没有装好，或 sshd 关闭了公钥登录',
    );
  }
  // 交付私钥（下一步才会关闭密码登录）：写不出去或写坏了就停在这里
  let delivered = '';
  try {
    delivered = deliverPrivateKey(ctx, privateKey) ?? '';
  } catch (err) {
    return failed(
      'E_SSH_KEY_EXPORT',
      `私钥没能导出到交付包：${err instanceof Error ? err.message : String(err)}。` +
        '没有关闭密码登录，先解决这个再继续（例如检查主目录是否可写）',
    );
  }
  if (latest.auth === 'vault-key') {
    return outcome('satisfied', {
      facts: { ssh_key_verified: '1' },
      log: ['已是密钥登录，验证通过', `私钥已导出：${delivered}`],
    });
  }
  updateHost(ctx, { auth: 'vault-key' });
  return outcome('ok', {
    facts: { ssh_key_verified: '1' },
    log: ['密钥登录验证通过，已切换为密钥登录（密码仍保留在密钥库）', `私钥已导出：${delivered}`],
  });
});

/** 中途断开（握手前连接丢失、被重置等）：多半是本机网络 / 代理的问题，而不是端口没放行。 */
function isMidDisconnect(message: string): boolean {
  return /connection lost|before handshake|ECONNRESET|socket hang up|ended unexpectedly/i.test(
    message,
  );
}

/**
 * 从本机连一次新的 SSH 端口（参数 newPort）。连不上时最多尝试 attempts 次（默认 3），
 * 每次间隔 retryDelayMs 毫秒（默认 3000；测试里传小值）。
 * 超时 / 拒绝通常是云厂商安全组没放行；中途断开多半是本机网络或代理。
 * 失败时旧端口仍开着，不修改主机记录。
 */
registerLocalAction('ssh-port-probe', async (ctx, _step, withParams) => {
  const port = Number(withParams.newPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 22) {
    return failed('E_SSH_PORT_INVALID', `新端口不合法：${withParams.newPort ?? '(未提供)'}`);
  }
  const attempts = Math.max(1, Number(withParams.attempts ?? 3) || 3);
  const delayMs = withParams.retryDelayMs !== undefined ? Number(withParams.retryDelayMs) : 3000;
  const latest = ctx.hosts.require(ctx.host.id);
  const target = { ...(await sshTargetFor(latest, ctx.vault)), port };
  const errors: string[] = [];
  for (let i = 1; i <= attempts; i++) {
    try {
      await probeLogin(ctx, target);
      break;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      ctx.log(`新端口 ${port} 第 ${i}/${attempts} 次连接失败：${errors.at(-1)}`);
      if (i < attempts) await sleep(delayMs);
    }
  }
  if (errors.length >= attempts) {
    const last = errors.at(-1) as string;
    const allMid = errors.every(isMidDisconnect);
    const advice = allMid
      ? `连接在握手前被中途断开了 ${attempts} 次：本机网络或代理可能中断了到新端口的连接，` +
        `可以稍后用 --resume 重试；如果厂商有安全组，也请确认放行 TCP ${port}`
      : `新端口还连不上；请到云厂商安全组放行 TCP ${port} 后用 --resume 继续`;
    return failed(
      'E_SSH_PORT_BLOCKED',
      `从本机连不上新端口 ${port}（尝试 ${attempts} 次，最后一次：${last}）。` +
        `当前连接用的端口未被关闭（关闭旧端口在后面的步骤，且有自动回滚）。${advice}`,
    );
  }
  if (latest.sshPort === port) {
    return outcome('satisfied', {
      facts: { ssh_port_verified: '1' },
      log: [`主机记录已是端口 ${port}，连通`],
    });
  }
  updateHost(ctx, { sshPort: port });
  return outcome('ok', {
    facts: { ssh_port_verified: '1' },
    log: [`新端口 ${port} 连通，已更新主机记录`],
  });
});
