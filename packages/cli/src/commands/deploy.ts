import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import {
  allocatePorts,
  type DeploymentState,
  defaultSshPort,
  ENTRIES_FILE,
  entriesFromOutputs,
  type InputDef,
  LEGACY_SECURITY,
  type LoadedScheme,
  listSchemes,
  loadScheme,
  Orchestrator,
  PlanSchema,
  portInputValues,
  type RecoveryEntry,
  type RecoveryVerdict,
  type RunResult,
  readEntriesFile,
  recommendedSecurity,
  refFor,
  type SchemeDef,
  type Security,
  SecuritySchema,
  sshPortFor,
  targetKeyForOutputs,
} from '@vps-pilot/core';
import { type Command, InvalidArgumentError } from 'commander';
import pc from 'picocolors';
import QRCode from 'qrcode';
import { buildBundleForState } from '../delivery.js';
import type { Env } from '../env.js';
import { clearHostDeployments } from '../plan-flow.js';
import { askConfirm, askSelect, askText, validators } from '../prompts.js';
import { CliUi } from '../ui.js';
import { uploadInBackground } from '../upload.js';
import { addHostInteractive } from './host.js';
import { autoSyncSubscription } from './sub.js';

async function askInput(def: InputDef): Promise<string> {
  const message = def.description ? `${def.title}\n${pc.dim(def.description)}` : def.title;
  switch (def.type) {
    case 'boolean':
      return String(await askConfirm(message, def.default === 'true'));
    case 'enum':
      return askSelect(
        message,
        (def.options ?? []).map((o) => ({ value: o, label: o })),
        def.default,
      );
    case 'port':
      return askText(message, { initial: def.default, validate: validators.port });
    default: {
      if (def.suggestions?.length) {
        const choice = await askSelect(
          message,
          [
            ...def.suggestions.map((s) => ({ value: s, label: s })),
            { value: '__custom__', label: '自己填写…' },
          ],
          def.default,
        );
        if (choice !== '__custom__') return choice;
      }
      return askText(def.title, { initial: def.default, validate: validators.required });
    }
  }
}

async function collectInputs(
  scheme: SchemeDef,
  useDefaults: boolean,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, def] of Object.entries(scheme.inputs)) {
    // 随机 / 候选端口不询问：稍后自动分配（-i inboundPort=443 可指定）
    if (def.type === 'port' && (def.random || def.choices)) continue;
    out[name] = useDefaults && def.default !== undefined ? def.default : await askInput(def);
  }
  return out;
}

export interface PrintOutputsOptions {
  /** 终端二维码；默认 true */
  qr?: boolean;
  /** 只输出 entries.json 的内容（JSON） */
  json?: boolean;
}

const KIND_LABEL: Record<string, string> = {
  reality: 'VLESS + Reality（TCP）',
  hysteria2: 'Hysteria2（UDP）',
  cdn: 'VLESS + XHTTP + TLS（经 Cloudflare）',
};

/** 输出目录里是否有可显示的客户端配置（新版 entries.json / share-links.txt 或旧版 share-link.txt）。 */
export function hasOutputs(outputsDir: string): boolean {
  return (
    existsSync(join(outputsDir, ENTRIES_FILE)) ||
    existsSync(join(outputsDir, 'share-links.txt')) ||
    existsSync(join(outputsDir, 'share-link.txt'))
  );
}

async function qrBlock(link: string): Promise<string> {
  return `${await QRCode.toString(link, { type: 'terminal', small: true })}\n`;
}

/**
 * 显示客户端配置。新版（有 entries.json）按出口分组列出每个入口；
 * 旧版输出目录（只有 share-link(s).txt）回退到逐条列出链接。
 */
export async function printOutputs(
  outputsDir: string,
  title = '客户端配置',
  opts: PrintOutputsOptions = {},
): Promise<void> {
  const qr = opts.qr ?? true;
  const entries = readEntriesFile(outputsDir);
  if (opts.json) {
    if (!entries) {
      // 写到 stderr，按 JSON 解析 stdout 的脚本不会读到提示文字
      process.stderr.write(
        existsSync(join(outputsDir, 'share-link.txt'))
          ? '这个输出目录是旧版格式，没有 entries.json；请重新运行部署计划的导出步骤\n'
          : '还没有导出的客户端配置\n',
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
    return;
  }
  const linkFile = join(outputsDir, 'share-link.txt');
  const multiFile = join(outputsDir, 'share-links.txt');
  const hasMulti = existsSync(multiFile);
  if (!entries && !hasMulti && !existsSync(linkFile)) {
    p.log.warn('还没有导出的客户端配置');
    return;
  }
  const singBoxFull = join(outputsDir, 'sing-box.json');
  const shadowrocketConf = join(outputsDir, 'shadowrocket.conf');
  const legacySingBox = join(
    outputsDir,
    hasMulti || entries ? 'sing-box-outbounds.json' : 'sing-box-outbound.json',
  );
  const fileLines = [
    `${pc.bold('Mihomo / Clash Meta 配置')}：${join(outputsDir, 'mihomo.yaml')}`,
    existsSync(singBoxFull)
      ? `${pc.bold('sing-box 完整配置')}：${singBoxFull}`
      : `${pc.bold('sing-box 出站片段')}：${legacySingBox}`,
    ...(existsSync(shadowrocketConf)
      ? [`${pc.bold('Shadowrocket 配置')}：${shadowrocketConf}`]
      : []),
    ...(hasMulti ? [`${pc.bold('分享链接文件')}：${multiFile}`] : []),
  ];
  if (!entries) {
    // 旧版：share-links.txt 每行一个，逐条列出并各给二维码
    const links = readFileSync(hasMulti ? multiFile : linkFile, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    p.note(
      [
        `${pc.bold('分享链接')}（v2rayN / v2rayNG / Shadowrocket / NekoBox 等可直接导入）：`,
        ...links.map((l, i) => (links.length > 1 ? `${i + 1}. ${l}` : l)),
        '',
        ...fileLines,
      ].join('\n'),
      title,
    );
    if (qr) for (const l of links) process.stdout.write(await qrBlock(l));
    return;
  }
  const lines: string[] = [
    `${pc.bold('分享链接')}（v2rayN / v2rayNG / Shadowrocket / NekoBox 等可直接导入；客户端里手动选择出口和入口）：`,
  ];
  for (const exit of entries.exits) {
    lines.push('', `${pc.bold(`出口：${exit.name}`)}`);
    for (const x of exit.entries) {
      const tag = x.backup ? pc.yellow('（备用 / 慢速）') : '';
      lines.push(
        `  ${pc.cyan(x.name)}  ${pc.dim(KIND_LABEL[x.kind] ?? x.kind)}${tag}`,
        `  ${x.shareLink}`,
      );
    }
  }
  lines.push('', ...fileLines);
  p.note(lines.join('\n'), title);
  if (qr) {
    for (const exit of entries.exits) {
      for (const x of exit.entries) {
        process.stdout.write(`${x.name}\n${await qrBlock(x.shareLink)}`);
      }
    }
  }
}

/** show 的查找结果：输出目录，以及找不到时的提示。 */
export type ShowTarget = { dir: string; via: 'plan' | 'host' } | { dir?: undefined; hint: string };

/**
 * `show <名称>` 的查找顺序：
 * 1. 先按计划名（读该计划的部署输出目录；单主机计划与主机 + 方案目录相同）；
 * 2. 找不到计划再按主机名（旧行为，方案由 --scheme 指定）；
 * 3. 中转 + 落地的主机按主机名查不到单机输出时，提示改用计划名。
 */
export function resolveShowTarget(
  env: Pick<Env, 'plans' | 'hosts' | 'deployments'>,
  name: string,
  schemeId: string,
): ShowTarget {
  // 名字不符合计划名格式、计划文件损坏、方案已不存在：都回退到按主机名查找
  try {
    const plan = env.plans.load(name);
    if (plan) {
      return {
        dir: env.deployments.outputsDir(refFor(plan, loadScheme(plan.scheme))),
        via: 'plan',
      };
    }
  } catch {
    // 继续按主机名查找
  }
  if (!env.hosts.get(name)) {
    return { hint: `找不到名为 ${name} 的计划或主机（用 vps-pilot plan list / host list 查看）` };
  }
  const dir = env.deployments.outputsDir(name, schemeId);
  if (!hasOutputs(dir)) {
    const plans = env.deployments
      .listPlanStates('relay-landing')
      .filter((st) => Object.values(st.hosts).includes(name))
      .map((st) => st.planName);
    if (plans.length) {
      return {
        hint: `这台主机没有单机部署的配置；它属于中转 + 落地计划，请用：${plans.map((n) => pc.cyan(`vps-pilot show ${n}`)).join(' / ')}`,
      };
    }
  }
  return { dir, via: 'host' };
}

/** `show` 用的部署状态：按计划名或主机名找。 */
export function resolveShowState(
  env: Pick<Env, 'plans' | 'deployments'>,
  name: string,
  schemeId: string,
  via: 'plan' | 'host',
): DeploymentState | null {
  try {
    if (via === 'plan') {
      const plan = env.plans.load(name);
      if (!plan) return null;
      return env.deployments.load(refFor(plan, loadScheme(plan.scheme)));
    }
    return env.deployments.load(name, schemeId);
  } catch {
    return null;
  }
}

/** 端口表：每台主机的 SSH 端口 + 客户端要连的入口端口。 */
export function portTableLines(
  env: Pick<Env, 'hosts'>,
  state: DeploymentState | null,
  outputsDir: string,
): string[] {
  const lines: string[] = [];
  if (state) {
    for (const [role, id] of Object.entries(state.hosts)) {
      const host = env.hosts.get(id);
      if (!host) continue;
      lines.push(`${host.id}（${role}）SSH 端口 ${host.sshPort}  ${host.username}@${host.address}`);
    }
  }
  for (const e of entriesFromOutputs(outputsDir)) {
    lines.push(
      `${e.name}：${e.server ?? ''}:${e.port ?? ''}  ${KIND_LABEL[e.kind] ?? e.kind}` +
        `${e.backup ? '（备用 / 慢速）' : ''}`,
    );
  }
  return lines;
}

export interface DeployCliOptions {
  host?: string;
  scheme?: string;
  yes?: boolean;
  verbose?: boolean;
  defaults?: boolean;
  agent?: boolean;
  /** 从中断处继续（不再询问） */
  resume?: boolean;
  /** 重新开始（不再询问） */
  fresh?: boolean;
  from?: string;
  only?: string;
  /** key=value，覆盖方案输入 */
  input?: string[];
  /** --keep-password：不关闭密码登录 */
  keepPassword?: boolean;
  /** --no-ssh-key 时为 false：不切换密钥登录（同时不关闭密码） */
  sshKey?: boolean;
  /** --ssh-port：指定 SSH 端口（22 表示不改）；不指定时新部署用随机高位端口 */
  sshPort?: number;
  /** 用户是否在命令行显式传了 --keep-password / --no-ssh-key / --ssh-port（用 getOptionValueSource 判断） */
  securityExplicit?: boolean;
}

/** 没指定 --ssh-port 时用来决定默认端口的现状。 */
export interface SshPortContext {
  /** 主机记录里的端口（≠ 22 说明已改过，沿用） */
  hostPort?: number;
  /** 该主机同方案上次部署状态里的端口 */
  previousPort?: number;
  /** 节点端口（方案 port 类型输入的取值），随机端口要避开 */
  taken?: number[];
}

/**
 * deploy 的 --keep-password / --no-ssh-key / --ssh-port 映射为计划的安全选项。
 * 没指定端口时按顺序取：主机记录端口 ≠ 22 → 上次部署的端口 → 随机高位端口；
 * 关闭密钥登录时端口强制 22。
 */
export function securityFromOptions(
  o: { keepPassword?: boolean; sshKey?: boolean; sshPort?: number },
  port: SshPortContext = {},
): Security {
  const security: Security = recommendedSecurity();
  security.sshPort =
    o.sshPort ??
    defaultSshPort({
      hostPorts: [port.hostPort ?? 22],
      previousPort: port.previousPort,
      taken: port.taken,
      random: security.sshPort,
    });
  if (o.keepPassword) security.disablePassword = false;
  if (o.sshKey === false) {
    security.sshKeyLogin = false;
    security.disablePassword = false;
    security.sshPort = 22;
  }
  return security;
}

/**
 * 续跑（resume / --from / --only）且用户没有显式传安全参数时，沿用上次的安全选项；
 * 否则按命令行参数，没指定端口时按 securityFromOptions 的顺序取默认值
 * （上次部署的端口也会沿用，不会把已改过端口的机器再改一次）。
 */
export function resolveSecurity(
  o: { keepPassword?: boolean; sshKey?: boolean; sshPort?: number },
  explicit: boolean,
  continuing: boolean,
  previous: { security: Security } | null,
  port: Omit<SshPortContext, 'previousPort'> = {},
): Security {
  if (continuing && !explicit && previous) return SecuritySchema.parse(previous.security);
  return securityFromOptions(o, { ...port, previousPort: previous?.security.sshPort });
}

/** 把安全选项还原成 deploy 的命令行参数（用于失败后打印的续跑命令）。 */
export function securityArgs(
  security: Pick<Security, 'sshKeyLogin' | 'disablePassword' | 'sshPort'>,
): string {
  if (!security.sshKeyLogin) return ' --no-ssh-key';
  const port = ` --ssh-port ${security.sshPort}`;
  if (!security.disablePassword) return ` --keep-password${port}`;
  return port;
}

/** --ssh-port 的解析与校验。 */
export function parseSshPort(v: string): number {
  const n = Number(v.trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new InvalidArgumentError('请输入 1-65535 之间的端口（22 表示不改）');
  }
  return n;
}

function parseInputs(pairs: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new Error(`--input 格式应为 key=value：${pair}`);
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

/** Ctrl+C：第一次让编排器保存进度后停下，第二次强制退出。 */
export function abortOnSigint(): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  let count = 0;
  const handler = () => {
    count++;
    if (count === 1) {
      p.log.warn('收到中断：当前步骤结束后保存进度并停止（再按一次 Ctrl+C 强制退出）');
      controller.abort();
    } else {
      process.exit(130);
    }
  };
  process.on('SIGINT', handler);
  return { signal: controller.signal, dispose: () => process.off('SIGINT', handler) };
}

/** deploy 快捷方式（单机、不开可选配置）：为缺失的随机端口输入分配端口，避开该主机的 SSH 端口。 */
export function allocateDeployPorts(
  scheme: LoadedScheme,
  hostId: string,
  security: Security,
  inputs: Record<string, string>,
  /** 同主机同方案上次部署的 inputs：缺的端口先沿用它（重跑不换端口），用户显式值优先 */
  previous?: Record<string, string>,
  random?: (min: number, max: number) => number,
): { inputs: Record<string, string>; allocated: Record<string, string> } {
  const draft = PlanSchema.parse({
    schemaVersion: 2,
    name: 'deploy',
    topology: 'single',
    scheme: scheme.def.id,
    hosts: { [scheme.def.hosts[0] as string]: hostId },
    systemState: { [hostId]: 'fresh' },
    security,
    inputs,
  });
  const r = allocatePorts(draft, scheme, { random, previous });
  return { inputs: r.plan.inputs, allocated: r.allocated };
}

export async function deployInteractive(env: Env, opts: DeployCliOptions): Promise<void> {
  let hostId = opts.host;
  if (!hostId) {
    const hosts = env.hosts.list();
    const choice = await askSelect('部署到哪台主机？', [
      ...hosts.map((h) => ({ value: h.id, label: h.id, hint: `${h.username}@${h.address}` })),
      { value: '__new__', label: '添加新主机…' },
    ]);
    hostId = choice === '__new__' ? (await addHostInteractive(env)).id : choice;
  }
  const host = env.hosts.require(hostId);

  const schemes = listSchemes().filter((s) => s.id !== 'reset');
  const schemeId =
    opts.scheme ??
    (schemes.length === 1
      ? (schemes[0] as SchemeDef).id
      : await askSelect(
          '选择方案',
          schemes.map((s) => ({ value: s.id, label: s.title })),
        ));
  const scheme = loadScheme(schemeId);
  if (scheme.def.hosts.length !== 1) {
    throw new Error(
      `deploy 只支持单机方案；${scheme.def.title} 需要 ${scheme.def.hosts.length} 台主机，请用 vps-pilot new`,
    );
  }
  p.log.info(`方案：${scheme.def.title}  ${pc.dim(`v${scheme.def.version}`)}`);

  const overrides = parseInputs(opts.input);
  const previous = env.deployments.load(host.id, schemeId);
  const partial = Boolean(opts.from || opts.only);
  let resume = Boolean(opts.resume);
  if (!partial && !opts.resume && !opts.fresh && previous && !previous.completedAt) {
    resume = await askConfirm(
      `这台主机上有一次未完成的部署（${previous.updatedAt}），从中断处继续？`,
      true,
    );
  }
  let inputs: Record<string, string>;
  if ((resume || partial) && previous) {
    inputs = { ...previous.inputs, ...overrides };
  } else {
    const missing = Object.fromEntries(
      Object.entries(scheme.def.inputs).filter(([k]) => overrides[k] === undefined),
    );
    inputs = {
      ...(await collectInputs({ ...scheme.def, inputs: missing }, Boolean(opts.defaults))),
      ...overrides,
    };
  }

  const isReset = schemeId === 'reset';
  const taken = portInputValues(scheme, inputs);
  // reset 不计算 / 不随机安全选项：固定用不改端口的值
  const security: Security = isReset
    ? { ...LEGACY_SECURITY }
    : resolveSecurity(
        opts,
        Boolean(opts.securityExplicit),
        (resume || partial) && Boolean(previous),
        previous,
        { hostPort: host.sshPort, taken },
      );
  if (!isReset && security.sshPort !== 22 && taken.includes(security.sshPort)) {
    throw new Error(`SSH 端口不能与节点端口相同（${security.sshPort}），请换一个 --ssh-port`);
  }

  // 新部署：缺失的随机端口在这里分配（续跑沿用上次的 inputs）；用户用 -i 指定的保留
  if (!isReset && !((resume || partial) && previous)) {
    const r = allocateDeployPorts(scheme, host.id, security, inputs, previous?.inputs);
    inputs = r.inputs;
    if (Object.keys(r.allocated).length) {
      p.log.info(
        `已分配端口（沿用上次部署的，没有则随机）：${Object.entries(r.allocated)
          .map(([k, v]) => `${k}=${v}`)
          .join('、')}（-i 名称=端口 可指定）`,
      );
    }
  }

  if (!isReset) {
    const others = env.deployments.otherSchemesOn(host.id, schemeId);
    if (others.length) {
      throw new Error(
        `主机 ${host.id} 已部署过其他方案（${others.join('、')}），直接部署 ${schemeId} 会改掉原来的面板凭据和节点配置。先运行 vps-pilot reset ${host.id}`,
      );
    }
  }

  const noAgent = opts.agent === false;
  if (noAgent) {
    p.log.info('开发模式：失败时不调用排错 agent，保留现场');
  } else if (!env.providers.active()) {
    p.log.warn('没有配置模型供应商：步骤失败时不会自动排错。可以先用 `provider add` 配置。');
  }

  const range = opts.only
    ? `只执行 ${opts.only}`
    : opts.from
      ? `从 ${opts.from} 开始`
      : resume
        ? '从中断处继续'
        : '完整执行';
  p.note(
    scheme.steps
      .map((s, i) => `${String(i + 1).padStart(2)}. ${s.title} ${pc.dim(s.key)}`)
      .join('\n'),
    `将在 ${host.id}（${host.address}）上执行：${range}`,
  );
  if (!opts.yes && !(await askConfirm('开始部署？', true))) return;

  const ui = new CliUi(Boolean(opts.verbose), Boolean(opts.yes));
  const orchestrator = new Orchestrator({
    vault: env.vault,
    hosts: env.hosts,
    deployments: env.deployments,
    incidents: env.incidents,
    ui,
    agent: noAgent ? async () => null : () => env.agent(),
  });
  const abort = abortOnSigint();
  let result: Awaited<ReturnType<Orchestrator['deploy']>>;
  try {
    result = await orchestrator.deploy({
      hostId: host.id,
      schemeId,
      inputs,
      resume,
      from: opts.from,
      only: opts.only,
      yes: opts.yes,
      noAgent,
      security,
      signal: abort.signal,
    });
  } finally {
    abort.dispose();
  }

  await printRunResult(
    env,
    result,
    isReset ? `vps-pilot reset ${host.id}` : `vps-pilot deploy ${host.id}${securityArgs(security)}`,
  );
  // 部署成功后自动把最新配置推送到 Cloudflare 订阅（没初始化过订阅时静默跳过；失败只告警）
  if (result.ok && !isReset) {
    // 目标键与可发布目标列表保持一致（计划名与主机 id 同名时也不会推错地方）
    const targetKey = targetKeyForOutputs(env.dir, result.outputsDir) ?? `host:${host.id}`;
    await autoSyncSubscription(env, targetKey, {
      outputsDir: result.outputsDir,
      hostIds: [host.id],
      kind: 'host',
    });
  }
}

/** 失败时的提示文本（纯函数，便于测试）。 */
export function failureSummary(
  result: Pick<
    RunResult,
    'message' | 'playbookBug' | 'userAction' | 'failedStep' | 'failedRole' | 'logFile'
  > & { /** 计划里有多个角色 */ multiRole?: boolean },
  /** 重跑命令的前缀，例如 `vps-pilot deploy h1` 或 `vps-pilot plan run my-plan` */
  rerunCommand: string,
): { error: string; warnings: string[]; hint: string } {
  const warnings: string[] = [];
  if (result.playbookBug) {
    warnings.push('这是剧本缺陷：需要修改剧本后重试，不要在服务器上手工绕过');
  }
  if (result.userAction) warnings.push(`需要你处理：${result.userAction}`);
  const key = result.failedStep?.key;
  const exitRole = result.failedStep?.exitRole;
  // 多角色时 --only 要写 角色:步骤；多出口的 forEach 步骤还要带出口：角色:出口:步骤
  // （选择器语法固定三段，出口与角色同名时也不省略，否则同名的步骤会歧义）
  const exitPart = exitRole ? `:${exitRole}` : '';
  const step =
    key && result.multiRole && result.failedRole ? `${result.failedRole}${exitPart}:${key}` : key;
  if (/^vps-pilot reset /.test(rerunCommand)) {
    // reset 每次都是重新执行，没有 --resume / --only
    return {
      error: `还原未完成：${result.message ?? '未知原因'}`,
      warnings,
      hint: `重新运行：${pc.cyan(rerunCommand)}\n日志：${result.logFile}`,
    };
  }
  const hint = [
    `从中断处继续：${pc.cyan(`${rerunCommand} --resume`)}`,
    step ? `只重跑失败的步骤：${pc.cyan(`${rerunCommand} --only ${step}`)}` : '',
    `日志：${result.logFile}`,
  ]
    .filter(Boolean)
    .join('\n');
  return { error: `部署未完成：${result.message ?? '未知原因'}`, warnings, hint };
}

const VERDICT_LABEL: Record<RecoveryVerdict, string> = {
  fixed: '已修复',
  failed: '未能修复',
  playbook_bug: '判定为剧本缺陷',
  needs_user: '需要用户处理',
};

/** 运行结束摘要里的排错结果（每个角色一行；没有排错时返回空数组）。 */
export function recoverySummaryLines(recoveries: RecoveryEntry[] | undefined): string[] {
  if (!recoveries?.length) return [];
  return [
    '排错结果：',
    ...recoveries.map(
      (r) =>
        `  [${r.role}] ${r.step}（${r.errorCode}）：${VERDICT_LABEL[r.verdict]}${r.inherited ? '（沿用）' : ''}${r.summary ? ` - ${r.summary}` : ''}`,
    ),
  ];
}

/** 打印运行结果（deploy、new、plan run 共用）。失败时设置退出码。 */
export async function printRunResult(
  env: Env,
  result: RunResult,
  rerunCommand: string,
): Promise<void> {
  // 已开启上报时后台上传（不等待、不影响退出码）
  void uploadInBackground(env);
  const recoveryLines = recoverySummaryLines(result.recoveries);
  if (recoveryLines.length) p.log.message(recoveryLines.join('\n'));
  if (!result.ok) {
    const f = failureSummary(
      { ...result, multiRole: Object.keys(result.state.hosts).length > 1 },
      rerunCommand,
    );
    p.log.error(f.error);
    for (const w of f.warnings) p.log.warn(w);
    p.log.info(f.hint);
    process.exitCode = 1;
    return;
  }
  if (!result.state.completedAt) {
    p.log.success('指定的步骤已执行完成');
    p.log.info(`日志：${result.logFile}`);
    return;
  }
  p.log.success('部署完成');
  const hostIds = Object.values(result.state.hosts);
  if (result.state.schemeId !== 'reset') {
    // 交付包：私钥 / ssh_config / known_hosts / 服务器信息 / 客户端配置 / 二维码
    try {
      const bundle = await buildBundleForState(env, result.state, {
        outputsDir: result.outputsDir,
      });
      if (bundle) {
        p.log.info(`交付包：${pc.cyan(bundle.dir)}`);
        for (const w of bundle.warnings) p.log.warn(w);
      }
    } catch (e) {
      p.log.warn(`交付包没有生成：${e instanceof Error ? e.message : String(e)}`);
    }
    for (const id of hostIds) {
      const record = env.hosts.get(id);
      if (!record) continue;
      const notice = sshLoginNotice(result.state.security, record);
      if (notice) p.log.info(notice);
    }
  }
  if (result.state.schemeId !== 'reset' && hasOutputs(result.outputsDir)) {
    await printOutputs(result.outputsDir);
    // 装了面板的机器（单机、落地机、中转自有节点）：面板只能通过 SSH 隧道访问
    const panelHosts = Object.entries(result.state.hosts)
      .filter(([role, id]) => {
        const st = result.state.steps[`${role}:single-3xui/install-3xui`]?.status;
        return (st === 'ok' || st === 'satisfied') && Boolean(id);
      })
      .map(([, id]) => id);
    for (const id of panelHosts) {
      p.log.info(`面板只能通过 SSH 隧道访问：运行 ${pc.cyan(`vps-pilot tunnel ${id}`)}`);
    }
  }
  p.log.info(`日志：${result.logFile}`);
}

/** 部署完成后关于密钥登录 / 端口的提示；没有变化时返回 undefined。 */
export function sshLoginNotice(
  security: Pick<Security, 'sshKeyLogin' | 'disablePassword' | 'sshPort'> &
    Partial<Pick<Security, 'sshPorts'>>,
  host: { id: string; auth: string; sshPort: number },
): string | undefined {
  if (!security.sshKeyLogin && host.auth !== 'vault-key') return undefined;
  const lines = [
    `已切换为密钥登录（密码登录${security.disablePassword ? '已关闭' : '仍可用'}）。` +
      `自己 ssh 登录：${pc.cyan(`vps-pilot host export-key ${host.id}`)}`,
  ];
  const port = sshPortFor(
    { sshPort: security.sshPort, sshPorts: security.sshPorts ?? {} },
    host.id,
  );
  if (port !== 22) {
    lines.push(
      `SSH 端口已改为 ${port}，登录时请使用新端口（ssh -p ${port} ...）；若云厂商有安全组，需放行 TCP ${port}。`,
    );
  }
  return lines.join('\n');
}

export function registerDeployCommands(program: Command, getEnv: () => Promise<Env>): void {
  program
    .command('deploy [host]')
    .description('按方案部署（交互式）')
    .option('-s, --scheme <id>', '方案 ID')
    .option('-y, --yes', '不询问“开始部署？”；排错 agent 想执行需确认的命令时自动同意')
    .option('-d, --defaults', '方案输入全部使用默认值')
    .option('-v, --verbose', '显示步骤的完整输出')
    .option('--no-agent', '失败时不调用排错 agent（开发模式）')
    .option('--keep-password', '部署后保留密码登录（不关闭）')
    .option('--no-ssh-key', '不切换为密钥登录（同时不关闭密码登录；端口保持 22）')
    .option(
      '--ssh-port <port>',
      'SSH 端口（22 表示不改；默认随机选一个 10000-19999 的端口）',
      parseSshPort,
    )
    .option('--resume', '从中断处继续（不询问）')
    .option('--fresh', '重新开始（不询问）')
    .option('--from <step>', '从指定步骤开始执行（沿用上次的事实）')
    .option('--only <step>', '只执行指定步骤（沿用上次的事实）')
    .option(
      '-i, --input <key=value>',
      '指定方案输入，可重复',
      (v: string, acc: string[]) => [...acc, v],
      [],
    )
    .action(async (host: string | undefined, o: DeployCliOptions, cmd: Command) => {
      const explicit = (name: string) => cmd.getOptionValueSource(name) === 'cli';
      await deployInteractive(await getEnv(), {
        ...o,
        host,
        securityExplicit: explicit('keepPassword') || explicit('sshKey') || explicit('sshPort'),
      });
    });

  program
    .command('reset <host>')
    .description('还原：撤销本工具在 VPS 上做过的改动（尽力而为，不等同于快照）')
    .option('-y, --yes', '不再确认')
    .option('-v, --verbose', '显示完整输出')
    .action(async (host: string, o: { yes?: boolean; verbose?: boolean }) => {
      const env = await getEnv();
      await deployInteractive(env, {
        host,
        scheme: 'reset',
        yes: o.yes,
        verbose: o.verbose,
        defaults: true,
        fresh: true,
        agent: false,
      });
      if (!process.exitCode) {
        clearHostDeployments(env, host);
        p.log.info('已清除这台主机的部署记录（凭据保留，重新部署时不变）');
      }
    });

  program
    .command('schemes')
    .description('列出可用方案及其步骤')
    .action(() => {
      for (const s of listSchemes()) {
        const loaded = loadScheme(s.id);
        p.note(
          loaded.steps
            .map(
              (x, i) =>
                `${String(i + 1).padStart(2)}. ${x.title} ${pc.dim(`${x.key} [${x.risk}]`)}`,
            )
            .join('\n'),
          `${s.id}  ${s.title}  v${s.version}`,
        );
      }
    });

  program
    .command('show <name>')
    .description('显示已部署节点的客户端配置（先按计划名查找，再按主机名）')
    .option('-s, --scheme <id>', '按主机名查找时的方案 ID', 'single-3xui')
    .option('--no-qr', '不显示二维码，只打印链接')
    .option('--json', '输出 entries.json 的内容（JSON）')
    .option('--no-ports', '不打印端口表')
    .option('--export <目录>', '重新生成交付包到指定目录（私钥 / ssh_config / 服务器信息等）')
    .action(
      async (
        name: string,
        o: { scheme: string; qr: boolean; json?: boolean; ports: boolean; export?: string },
      ) => {
        const env = await getEnv();
        const target = resolveShowTarget(env, name, o.scheme);
        if ('hint' in target) {
          p.log.warn(target.hint);
          process.exitCode = 1;
          return;
        }
        const state = resolveShowState(env, name, o.scheme, target.via);
        if (o.export) {
          const bundle = await buildBundleForState(
            env,
            state ?? { planName: name, hosts: {}, schemeId: o.scheme },
            { outputsDir: target.dir, dir: o.export },
          );
          p.log.success(`交付包已生成：${bundle.dir}`);
          for (const f of bundle.files) p.log.info(`  ${f}`);
          for (const w of bundle.warnings) p.log.warn(w);
          return;
        }
        if (o.ports) {
          const lines = portTableLines(env, state, target.dir);
          if (lines.length) {
            p.log.message(['端口：', ...lines.map((l) => `  ${l}`)].join('\n'));
          }
        }
        await printOutputs(target.dir, '客户端配置', { qr: o.qr, json: o.json });
      },
    );
}
