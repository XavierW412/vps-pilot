import { existsSync, readFileSync } from 'node:fs';
import { join, normalize, relative } from 'node:path';
import { playbooksDir } from '../app.js';
import { askTag, type RunContext, roleTag } from '../engine/context.js';
import { execAdhoc, runStep } from '../engine/runner.js';
import type { Incident } from '../incidents/book.js';
import type { StepOutcome } from '../playbook/output.js';
import type { ResolvedStep } from '../playbook/types.js';
import { SshDisconnectedError } from '../ssh/client.js';
import type { AgentRuntime, AgentToolSpec } from './runtime.js';
import { checkCommand } from './safety.js';

function isConnectError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ECONNRESET|Timed out while waiting for handshake|Not connected/i.test(
    msg,
  );
}

export interface RecoveryResult {
  fixed: boolean;
  /** 修复成功后重跑得到的结果 */
  outcome?: StepOutcome;
  summary: string;
  /** 需要用户做的事（放弃时） */
  userAction?: string;
  rootCause?: string;
  /** agent 执行过的命令（已脱敏），用于错题本 */
  commands: string[];
  notes?: string;
  /** agent 对失败的分类 */
  category?: FailureCategory;
}

/** environment：环境问题（可以在服务器上处理）；playbook_bug：剧本缺陷；needs_user：需要用户处理 */
export type FailureCategory = 'environment' | 'playbook_bug' | 'needs_user';
const CATEGORIES: FailureCategory[] = ['environment', 'playbook_bug', 'needs_user'];

export interface RecoveryOptions {
  maxTurns?: number;
  maxReruns?: number;
  signal?: AbortSignal;
}

const MAX_OUTPUT = 8_000;

function tail(text: string, max = MAX_OUTPUT): string {
  return text.length > max
    ? `…（前面省略 ${text.length - max} 个字符）\n${text.slice(-max)}`
    : text;
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`参数 ${field} 必须是非空字符串`);
  return v;
}

/** 给模型看的事实：去掉可能敏感的字段 */
function visibleFacts(facts: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(facts).filter(([k]) => !/ip|key|token/i.test(k)));
}

function systemPrompt(ctx: RunContext): string {
  const guides = ctx.scheme.agentGuides
    .map(
      (p) =>
        `\n\n<guide file="${relative(playbooksDir(), p)}">\n${readFileSync(p, 'utf8')}\n</guide>`,
    )
    .join('');
  return [
    '你是 vps-pilot 的排错 agent，负责修复自动化部署中失败的步骤。',
    '回复和说明一律使用简体中文。命令一律非交互执行。',
    '工作方式：先用只读命令诊断，判断失败属于哪一类，再决定怎么做：',
    '- environment（环境问题）：例如 apt 被锁、软件源故障、网络抖动、时间不同步、缺少依赖。可以在服务器上做最小修复，然后调用 rerun_step 验证。',
    '- playbook_bug（剧本缺陷）：根因在步骤脚本本身（写法错误、判断条件不对、与该版本软件不兼容等），在任何一台正常机器上都会出现。',
    '  这种情况**绝对不要在服务器上做变通**（不要安装包装脚本、不要修改系统文件去迁就脚本），直接调用 give_up，category=playbook_bug，写清根因和建议的剧本修改。',
    '- needs_user（需要用户处理）：例如云厂商安全组、需要换端口或伪装目标、需要重装系统、需要付费。调用 ask_user 或 give_up，category=needs_user。',
    '修复成功后必须调用 record_incident；确认无法修复时调用 give_up。',
    '如果工具返回“SSH 连接已断开”，不要反复尝试执行命令，直接 give_up（category=needs_user）。',
    '用户只能看到你调用工具的过程和最终说明，所以每次调用 remote_exec 都要写清 reason。',
    guides,
  ].join('\n');
}

function userPrompt(
  ctx: RunContext,
  step: ResolvedStep,
  failure: StepOutcome,
  known: Incident[],
): string {
  const script =
    step.scriptFile && existsSync(step.scriptFile) ? readFileSync(step.scriptFile, 'utf8') : '';
  const knownText = known.length
    ? known
        .map(
          (i) =>
            `- [${i.resolved ? '已解决' : '未解决'}，出现 ${i.occurrences} 次] 原因：${i.rootCause || '未知'}\n` +
            `  修复命令：${i.fix.commands.join(' ; ') || '无'}\n  备注：${i.fix.notes || '无'}`,
        )
        .join('\n')
    : '无';
  return [
    `## 失败的步骤\n${step.key}（${step.title}），类型：${step.kind}`,
    `## 错误\n${failure.error?.code ?? 'E_UNKNOWN'}：${failure.error?.message ?? ''}`,
    `## 警告\n${failure.warnings.join('\n') || '无'}`,
    `## 输出（最后部分）\n\`\`\`\n${tail(failure.log.join('\n'), 6_000)}\n\`\`\``,
    script ? `## 步骤脚本\n\`\`\`bash\n${script}\n\`\`\`` : '',
    `## 已知环境事实\n${JSON.stringify(visibleFacts(ctx.facts), null, 2)}`,
    `## 方案输入\n${JSON.stringify(ctx.state.inputs, null, 2)}`,
    `## 错题本里的相似问题\n${knownText}`,
    `## 可用的密钥占位符\n${
      ctx.revealer
        .names()
        .map((n) => `{{secret:${n}}}`)
        .join(' ') || '无'
    }`,
    '请开始诊断。',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** 让 agent 尝试修复一个失败的步骤。 */
export async function recoverStep(
  runtime: AgentRuntime,
  ctx: RunContext,
  step: ResolvedStep,
  failure: StepOutcome,
  known: Incident[],
  opts: RecoveryOptions = {},
): Promise<RecoveryResult> {
  const result: RecoveryResult = { fixed: false, summary: '', commands: [] };
  let reruns = 0;
  let disconnects = 0;
  const maxReruns = opts.maxReruns ?? 3;

  const tools: AgentToolSpec[] = [
    {
      name: 'remote_exec',
      description:
        '在 VPS 上以 root 执行一条 bash 命令（非交互，stdin 已关闭，stdout/stderr 合并）。' +
        '输出中的密钥显示为 {{secret:名称}}；命令里写同样的占位符会在执行时替换成真实值。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'bash 命令' },
          reason: { type: 'string', description: '为什么执行这条命令（会显示给用户）' },
          timeout_sec: { type: 'number', description: '超时秒数，默认 120，最大 900' },
        },
        required: ['command', 'reason'],
      },
      execute: async (args) => {
        const command = str(args.command, 'command');
        const verdict = checkCommand(ctx.revealer.reveal(command));
        if (verdict.action === 'block') {
          throw new Error(`命令被安全策略禁止（${verdict.reason}）。这类操作需要用户自己处理。`);
        }
        if (verdict.action === 'confirm') {
          if (ctx.planOptions.agentConfirm === false) {
            throw new Error(
              `这条命令需要用户确认（${verdict.reason}），但本次部署设置了不允许确认类命令，已拒绝。请换一种方式或调用 give_up。`,
            );
          }
          const ok = await ctx.ui.confirm(
            `${askTag(ctx)}排错 agent 想执行一条有风险的命令（${verdict.reason}）：\n  ${command}\n原因：${String(args.reason)}\n是否允许？`,
          );
          if (!ok) throw new Error('用户拒绝执行这条命令，请换一种方式或调用 give_up。');
        }
        const timeout = Math.min(Math.max(Number(args.timeout_sec) || 120, 5), 900);
        result.commands.push(command);
        ctx.log(`[agent] $ ${command}`);
        let res: { code: number | null; output: string };
        try {
          res = await execAdhoc(ctx, ctx.revealer.reveal(command), timeout);
          disconnects = 0;
        } catch (err) {
          if (!(err instanceof SshDisconnectedError) && !isConnectError(err)) throw err;
          disconnects++;
          ctx.log(`[agent] SSH 连接已断开（第 ${disconnects} 次）`);
          if (disconnects >= 2) {
            result.summary = 'SSH 连接断开且无法重连，排错中止';
            result.userAction =
              '确认 VPS 是否在线、SSH 是否被防火墙拦截（可通过厂商控制台 / VNC 检查）';
            result.category = 'needs_user';
            return { text: 'SSH 连接已断开且重连失败，排错中止。', terminate: true };
          }
          throw new Error('SSH 连接已断开，已尝试重连但失败。不要重复执行命令。');
        }
        const output = ctx.redactor.redact(res.output);
        ctx.log(`[agent] exit=${res.code}\n${tail(output, 2_000)}`);
        return {
          text: `exit_code: ${res.code === null ? 'timeout' : res.code}\n${tail(output) || '(无输出)'}`,
        };
      },
    },
    {
      name: 'read_playbook_file',
      description: '读取剧本目录里的文件（相对路径，例如 lib/os/apt.sh、common/init/swap.sh）。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      execute: async (args) => {
        const rel = normalize(str(args.path, 'path'));
        if (rel.startsWith('..') || rel.startsWith('/'))
          throw new Error('只能读取剧本目录内的文件');
        const file = join(playbooksDir(), rel);
        if (!existsSync(file)) throw new Error(`文件不存在：${rel}`);
        return { text: tail(readFileSync(file, 'utf8'), 20_000) };
      },
    },
    {
      name: 'rerun_step',
      description:
        '重新完整执行失败的步骤（check → apply → verify）。通过即修复成功，会话随之结束。',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        if (reruns >= maxReruns) {
          throw new Error(`已重跑 ${reruns} 次，达到上限。请调用 give_up 说明情况。`);
        }
        reruns++;
        ctx.ui.info(`${roleTag(ctx)}排错 agent 重新执行步骤 ${step.key}（第 ${reruns} 次）`);
        const res = await runStep(ctx, step);
        if (res.status !== 'failed') {
          result.fixed = true;
          result.outcome = res;
          return {
            text: `步骤通过（${res.status}）。请立即调用 record_incident 记录根因和修复方法。`,
          };
        }
        return {
          text: `步骤仍然失败：${res.error?.code}：${res.error?.message}\n输出：\n${tail(res.log.join('\n'), 4_000)}`,
        };
      },
    },
    {
      name: 'ask_user',
      description: '向用户提问（只在只有用户能处理时使用，例如云厂商安全组、是否更换端口）。',
      parameters: {
        type: 'object',
        properties: { question: { type: 'string' } },
        required: ['question'],
      },
      execute: async (args) => {
        const answer = await ctx.ui.ask(`${askTag(ctx)}${str(args.question, 'question')}`);
        return { text: answer || '(用户没有回答)' };
      },
    },
    {
      name: 'record_incident',
      description: '修复成功后记录错题：根因、可复用的修复命令、给剧本维护者的建议。',
      parameters: {
        type: 'object',
        properties: {
          root_cause: { type: 'string' },
          fix_commands: { type: 'array', items: { type: 'string' } },
          notes: { type: 'string', description: '建议剧本如何改进以避免再次发生' },
        },
        required: ['root_cause', 'fix_commands'],
      },
      execute: async (args) => {
        result.rootCause = str(args.root_cause, 'root_cause');
        result.notes = typeof args.notes === 'string' ? args.notes : '';
        result.category = 'environment';
        if (Array.isArray(args.fix_commands)) {
          result.commands = args.fix_commands.map(String);
        }
        return { text: '已记录。', terminate: result.fixed };
      },
    },
    {
      name: 'give_up',
      description: '确认无法自动修复时调用，说明原因和用户需要做什么。',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: CATEGORIES,
            description: 'environment / playbook_bug（剧本缺陷） / needs_user（需要用户处理）',
          },
          reason: { type: 'string', description: '根因（剧本缺陷时写清是脚本哪里的问题）' },
          user_action: {
            type: 'string',
            description: '用户接下来应该做什么（剧本缺陷时写建议的剧本修改）',
          },
        },
        required: ['category', 'reason', 'user_action'],
      },
      execute: async (args) => {
        result.category = CATEGORIES.includes(args.category as FailureCategory)
          ? (args.category as FailureCategory)
          : 'needs_user';
        result.summary = str(args.reason, 'reason');
        result.userAction = str(args.user_action, 'user_action');
        return { text: '已结束。', terminate: true };
      },
    },
  ];

  const run = await runtime.run({
    systemPrompt: systemPrompt(ctx),
    userPrompt: userPrompt(ctx, step, failure, known),
    tools,
    maxTurns: opts.maxTurns ?? 30,
    signal: opts.signal,
    onEvent: (e) => ctx.ui.agentEvent(e, ctx.role),
  });

  if (!result.summary) {
    result.summary = result.fixed
      ? '排错 agent 已修复该步骤'
      : run.stopReason === 'max_turns'
        ? '排错 agent 达到轮次上限仍未修复'
        : run.stopReason === 'error'
          ? `排错 agent 调用模型失败：${run.error}`
          : '排错 agent 未能修复该步骤';
  }
  return result;
}
