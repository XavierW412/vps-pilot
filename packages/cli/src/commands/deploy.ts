import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import {
  type InputDef,
  listSchemes,
  loadScheme,
  Orchestrator,
  type SchemeDef,
} from '@vps-pilot/core';
import type { Command } from 'commander';
import pc from 'picocolors';
import QRCode from 'qrcode';
import type { Env } from '../env.js';
import { askConfirm, askSelect, askText, validators } from '../prompts.js';
import { CliUi } from '../ui.js';
import { addHostInteractive } from './host.js';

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
    out[name] = useDefaults && def.default !== undefined ? def.default : await askInput(def);
  }
  return out;
}

export async function printOutputs(outputsDir: string, title = '客户端配置'): Promise<void> {
  const linkFile = join(outputsDir, 'share-link.txt');
  if (!existsSync(linkFile)) {
    p.log.warn('还没有导出的客户端配置');
    return;
  }
  const link = readFileSync(linkFile, 'utf8').trim();
  const qr = await QRCode.toString(link, { type: 'terminal', small: true });
  p.note(
    [
      `${pc.bold('分享链接')}（v2rayN / v2rayNG / Shadowrocket / NekoBox 等可直接导入）：`,
      link,
      '',
      `${pc.bold('Mihomo / Clash Meta 配置')}：${join(outputsDir, 'mihomo.yaml')}`,
      `${pc.bold('sing-box 出站片段')}：${join(outputsDir, 'sing-box-outbound.json')}`,
    ].join('\n'),
    title,
  );
  process.stdout.write(`${qr}\n`);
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
function abortOnSigint(): { signal: AbortSignal; dispose: () => void } {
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
      signal: abort.signal,
    });
  } finally {
    abort.dispose();
  }

  if (result.ok) {
    if (result.state.completedAt) {
      p.log.success('部署完成');
      if (schemeId !== 'reset') {
        const notice = sshLoginNotice(result.state.security, env.hosts.require(host.id));
        if (notice) p.log.info(notice);
      }
      if (schemeId === 'single-3xui') {
        await printOutputs(result.outputsDir);
        p.log.info(`面板只能通过 SSH 隧道访问：运行 ${pc.cyan(`vps-pilot tunnel ${host.id}`)}`);
      }
    } else {
      p.log.success('指定的步骤已执行完成');
    }
    p.log.info(`日志：${result.logFile}`);
    return;
  }
  p.log.error(`部署未完成：${result.message ?? '未知原因'}`);
  if (result.playbookBug) p.log.warn('这是剧本缺陷：需要修改剧本后重试，不要在服务器上手工绕过');
  if (result.userAction) p.log.warn(`需要你处理：${result.userAction}`);
  const step = result.failedStep?.key;
  p.log.info(
    [
      `从中断处继续：${pc.cyan(`vps-pilot deploy ${host.id} --resume`)}`,
      step ? `只重跑失败的步骤：${pc.cyan(`vps-pilot deploy ${host.id} --only ${step}`)}` : '',
      `日志：${result.logFile}`,
    ]
      .filter(Boolean)
      .join('\n'),
  );
  process.exitCode = 1;
}

/** 部署完成后关于密钥登录 / 端口的提示；没有变化时返回 undefined。 */
export function sshLoginNotice(
  security: { sshKeyLogin: boolean; disablePassword: boolean; sshPort: number },
  host: { id: string; auth: string; sshPort: number },
): string | undefined {
  if (!security.sshKeyLogin && host.auth !== 'vault-key') return undefined;
  const lines = [
    `已切换为密钥登录（密码登录${security.disablePassword ? '已关闭' : '仍可用'}）。` +
      `自己 ssh 登录：${pc.cyan(`vps-pilot host export-key ${host.id}`)}`,
  ];
  if (security.sshPort !== 22) {
    lines.push(`SSH 端口已改为 ${security.sshPort}，登录时请使用新端口。`);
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
    .action(async (host: string | undefined, o: DeployCliOptions) => {
      await deployInteractive(await getEnv(), { ...o, host });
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
        for (const s of listSchemes()) if (s.id !== 'reset') env.deployments.clear(host, s.id);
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
    .command('show <host>')
    .description('显示已部署节点的客户端配置')
    .option('-s, --scheme <id>', '方案 ID', 'single-3xui')
    .action(async (host: string, o: { scheme: string }) => {
      const env = await getEnv();
      env.hosts.require(host);
      await printOutputs(env.deployments.outputsDir(host, o.scheme));
    });
}
