import { randomBytes } from 'node:crypto';
import { recoverStep } from '../agent/recovery.js';
import type { AgentEvent, AgentRuntime } from '../agent/runtime.js';
import type { IncidentBook } from '../incidents/book.js';
import { loadScheme } from '../playbook/loader.js';
import type { StepOutcome } from '../playbook/output.js';
import type { LoadedScheme, ResolvedStep, SecretDef } from '../playbook/types.js';
import { Redactor, scrubForIncident } from '../secrets/redact.js';
import type { Vault } from '../secrets/vault.js';
import { SshSession, type SshTarget } from '../ssh/client.js';
import {
  type DeploymentState,
  type DeploymentStore,
  deploySecretKey,
  type RunRecorder,
} from '../store/deployments.js';
import { type HostRecord, type HostStore, hostSecretKeys, sshTargetFor } from '../store/hosts.js';
import { randomHex, randomPort, randomToken, uuid, x25519KeyPair } from '../util/random.js';
import { type RunContext, sleep } from './context.js';
import { runStep, shouldRun } from './runner.js';
import type { Ui } from './ui.js';
import './local-actions.js';
import '../schemes/index.js';

export interface DeployOptions {
  hostId: string;
  schemeId: string;
  inputs: Record<string, string>;
  /** 跳过上次部署中已经成功的步骤（断点续跑） */
  resume?: boolean;
  /** 从指定步骤开始执行（之前的步骤跳过，沿用上次的事实） */
  from?: string;
  /** 只执行指定步骤（沿用上次的事实） */
  only?: string;
  /** dangerous 步骤不再逐个确认 */
  yes?: boolean;
  /** 失败时不调用排错 agent（开发阶段使用，见 design.md D17） */
  noAgent?: boolean;
  /** 用户中断（Ctrl+C） */
  signal?: AbortSignal;
}

export interface DeployResult {
  ok: boolean;
  state: DeploymentState;
  failedStep?: ResolvedStep;
  failure?: StepOutcome;
  message?: string;
  userAction?: string;
  /** 失败是剧本缺陷（需要修剧本，而不是在服务器上处理） */
  playbookBug?: boolean;
  aborted?: boolean;
  outputsDir: string;
  logFile?: string;
}

export interface OrchestratorDeps {
  vault: Vault;
  hosts: HostStore;
  deployments: DeploymentStore;
  incidents: IncidentBook;
  ui: Ui;
  /** 没有配置模型供应商时返回 null（失败时就不排错，直接报告） */
  agent: () => Promise<AgentRuntime | null>;
}

/** 把界面事件同时写进运行日志和事件流（问题 5：日志要能还原现场）。 */
function recordingUi(ui: Ui, rec: RunRecorder, redactor: Redactor): Ui {
  const r = (s: string) => redactor.redact(s);
  return {
    stepStart(step, index, total) {
      rec.text(`==> [${index + 1}/${total}] ${step.key} ${step.title}`);
      rec.event({ type: 'step_start', step: step.key, index, total });
      ui.stepStart(step, index, total);
    },
    stepLog(step, line) {
      ui.stepLog(step, line);
    },
    stepEnd(step, o) {
      const err = o.error ? ` ${o.error.code}: ${r(o.error.message)}` : '';
      rec.text(`<== ${step.key} ${o.status}${err}`);
      for (const w of o.warnings) rec.text(`    warn: ${r(w)}`);
      rec.event({
        type: 'step_end',
        step: step.key,
        status: o.status,
        code: o.error?.code,
        message: o.error ? r(o.error.message) : undefined,
        warnings: o.warnings.length ? o.warnings.map(r) : undefined,
      });
      ui.stepEnd(step, o);
    },
    info(message) {
      rec.text(`[info] ${r(message)}`);
      rec.event({ type: 'info', message: r(message) });
      ui.info(message);
    },
    warn(message) {
      rec.text(`[warn] ${r(message)}`);
      rec.event({ type: 'warn', message: r(message) });
      ui.warn(message);
    },
    async confirm(message) {
      const ok = await ui.confirm(message);
      rec.text(`[confirm] ${r(message)} => ${ok ? 'yes' : 'no'}`);
      return ok;
    },
    async ask(question) {
      const answer = await ui.ask(question);
      rec.text(`[ask] ${r(question)} => ${r(answer)}`);
      return answer;
    },
    agentEvent(e: AgentEvent) {
      const detail =
        e.type === 'text'
          ? e.text
          : e.type === 'tool_start'
            ? `${e.name} ${JSON.stringify(e.args)}`
            : e.type === 'tool_end'
              ? `${e.name} ${e.isError ? 'ERROR ' : ''}${e.text.slice(0, 2000)}`
              : e.message;
      rec.text(`[agent:${e.type}] ${r(detail)}`);
      rec.event({ type: 'agent', kind: e.type, detail: r(detail).slice(0, 4000) });
      ui.agentEvent(e);
    },
  };
}

/** 根据方案的 secrets 定义生成缺失的密钥。已存在的保持不变（重跑时凭据不变）。 */
export async function ensureSchemeSecrets(
  vault: Vault,
  hostId: string,
  scheme: LoadedScheme,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const toSave: Record<string, string> = {};
  const key = (name: string) => deploySecretKey(hostId, scheme.def.id, name);

  for (const [name, def] of Object.entries(scheme.def.secrets) as Array<[string, SecretDef]>) {
    const existing = await vault.get(key(name));
    if (existing) {
      out[name] = existing;
      if (def.generate === 'x25519') {
        const pub = await vault.get(key(def.pair));
        if (pub) out[def.pair] = pub;
      }
      continue;
    }
    switch (def.generate) {
      case 'token':
        out[name] = randomToken(def.length);
        break;
      case 'hex':
        out[name] = randomHex(def.length);
        break;
      case 'uuid':
        out[name] = uuid();
        break;
      case 'port':
        out[name] = String(randomPort(def.min, def.max));
        break;
      case 'x25519': {
        const pair = x25519KeyPair();
        out[name] = pair.privateKey;
        out[def.pair] = pair.publicKey;
        toSave[key(def.pair)] = pair.publicKey;
        break;
      }
    }
    toSave[key(name)] = out[name] as string;
  }
  if (Object.keys(toSave).length) await vault.setMany(toSave);
  return out;
}

/** 方案输入：用户值 + 默认值，并做基本校验。 */
export function resolveInputs(
  scheme: LoadedScheme,
  given: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, def] of Object.entries(scheme.def.inputs)) {
    const value = (given[name] ?? def.default ?? '').trim();
    if (!value) throw new Error(`缺少输入：${def.title}（${name}）`);
    if (def.type === 'port') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${def.title} 不是合法端口`);
    }
    if (def.type === 'hostname' && !/^[A-Za-z0-9.-]+$/.test(value)) {
      throw new Error(`${def.title} 不是合法域名`);
    }
    if (def.type === 'enum' && def.options && !def.options.includes(value)) {
      throw new Error(`${def.title} 只能是：${def.options.join(' / ')}`);
    }
    if (def.type === 'boolean' && !['true', 'false'].includes(value)) {
      throw new Error(`${def.title} 只能是 true / false`);
    }
    out[name] = value;
  }
  return out;
}

export class Orchestrator {
  constructor(private readonly deps: OrchestratorDeps) {}

  plan(schemeId: string): LoadedScheme {
    return loadScheme(schemeId);
  }

  async deploy(opts: DeployOptions): Promise<DeployResult> {
    const { vault, hosts, deployments } = this.deps;
    const host = hosts.require(opts.hostId);
    const scheme = loadScheme(opts.schemeId);
    const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;

    const previous = deployments.load(host.id, scheme.def.id);
    const partial = Boolean(opts.from || opts.only);
    if (partial && !previous) {
      throw new Error('没有上次的部署记录，不能使用 --from / --only（需要先完整运行一次）');
    }
    const reuse = (opts.resume || partial) && previous;
    const inputs = resolveInputs(scheme, { ...(reuse ? previous.inputs : {}), ...opts.inputs });
    const now = new Date().toISOString();
    const state: DeploymentState = reuse
      ? { ...previous, inputs }
      : {
          version: 1,
          hostId: host.id,
          schemeId: scheme.def.id,
          schemeVersion: scheme.def.version,
          inputs,
          facts: {},
          steps: {},
          secretNames: [],
          startedAt: now,
          updatedAt: now,
        };
    state.schemeVersion = scheme.def.version;
    delete state.completedAt;

    // 选出要执行的步骤
    const keyIndex = (key: string) => {
      const i = scheme.steps.findIndex((s) => s.key === key || s.key.endsWith(`/${key}`));
      if (i < 0) throw new Error(`方案里没有步骤：${key}（用 \`vps-pilot schemes\` 查看步骤名）`);
      return i;
    };
    const startAt = opts.from ? keyIndex(opts.from) : 0;
    const onlyAt = opts.only ? keyIndex(opts.only) : -1;

    const secrets = await ensureSchemeSecrets(vault, host.id, scheme);
    state.secretNames = Object.keys(secrets);

    const redactor = new Redactor();
    for (const [k, v] of Object.entries(secrets)) redactor.add(k, v);
    redactor.add('sshPassword', await vault.get(hostSecretKeys.sshPassword(host.id)));

    const recorder = deployments.recorder(host.id, scheme.def.id, runId);
    const ui = recordingUi(this.deps.ui, recorder, redactor);
    recorder.text(`# run ${runId} scheme=${scheme.def.id}@${scheme.def.version} host=${host.id}`);
    recorder.event({
      type: 'run_start',
      scheme: scheme.def.id,
      schemeVersion: scheme.def.version,
      host: host.id,
      options: {
        resume: Boolean(opts.resume),
        from: opts.from,
        only: opts.only,
        noAgent: Boolean(opts.noAgent),
        inputs,
      },
    });

    const targetFor = async (): Promise<SshTarget> => sshTargetFor(hosts.require(host.id), vault);
    ui.info(`连接 ${host.username}@${host.address}:${host.sshPort} …`);
    const first = await SshSession.connect(await targetFor());
    this.rememberHostKey(host, first.hostKey);

    const outputsDir = deployments.outputsDir(host.id, scheme.def.id);
    const finish = (res: Omit<DeployResult, 'outputsDir' | 'logFile' | 'state'>): DeployResult => {
      recorder.event({ type: 'run_end', ok: res.ok, message: res.message });
      recorder.text(`# end ok=${res.ok} ${res.message ?? ''}`);
      deployments.save(state);
      return { ...res, state, outputsDir, logFile: recorder.paths.log };
    };

    const whoami = await first.exec('id -u', { timeoutMs: 15_000 });
    const ctx: RunContext = {
      runId,
      host,
      scheme,
      state,
      ssh: first,
      isRoot: whoami.stdout.trim() === '0',
      secrets,
      redactor,
      ui,
      log: (line) => recorder.text(redactor.redact(line)),
      recorder,
      outputsDir,
      signal: opts.signal,
      reconnect: async () => SshSession.connect(await targetFor()),
      ensureConnected: async (maxWaitSec = 60) => {
        if (!ctx.ssh.closed) return ctx.ssh;
        const deadline = Date.now() + maxWaitSec * 1000;
        let delay = 3_000;
        for (;;) {
          try {
            ctx.ssh = await SshSession.connect(await targetFor(), 15_000);
            recorder.event({ type: 'reconnect', ok: true });
            recorder.text('[ssh] 已重新连接');
            return ctx.ssh;
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            if (Date.now() + delay > deadline || opts.signal?.aborted) {
              recorder.event({ type: 'reconnect', ok: false, detail });
              throw err;
            }
            recorder.text(`[ssh] 重连失败（${detail}），${delay / 1000}s 后重试`);
            await sleep(delay);
            delay = Math.min(delay * 2, 20_000);
          }
        }
      },
    };

    try {
      const total = scheme.steps.length;
      for (const [i, step] of scheme.steps.entries()) {
        if (opts.signal?.aborted) {
          return finish({ ok: false, aborted: true, message: '已中断（进度已保存）' });
        }
        if (onlyAt >= 0 && i !== onlyAt) continue;
        if (i < startAt) continue;
        const prev = state.steps[step.key];
        if (
          opts.resume &&
          !partial &&
          prev &&
          prev.status !== 'failed' &&
          prev.status !== 'running'
        ) {
          continue;
        }

        let enabled: boolean;
        try {
          enabled = shouldRun(ctx, step);
        } catch (err) {
          const failure: StepOutcome = {
            status: 'failed',
            facts: {},
            warnings: [],
            log: [],
            error: {
              code: 'E_TEMPLATE',
              message: err instanceof Error ? err.message : String(err),
            },
          };
          this.markFailed(ctx, step, failure);
          return finish({ ok: false, failedStep: step, failure, message: failure.error?.message });
        }
        if (!enabled) {
          state.steps[step.key] = { status: 'skipped', at: new Date().toISOString() };
          deployments.save(state);
          continue;
        }

        if (step.risk === 'dangerous' && !opts.yes) {
          const ok = await ui.confirm(`即将执行有风险的步骤「${step.title}」，继续吗？`);
          if (!ok) return finish({ ok: false, failedStep: step, message: '用户取消' });
        }

        // 先记下“正在执行”，进程中断时能看出停在哪一步（问题 7）
        state.steps[step.key] = { status: 'running', at: new Date().toISOString() };
        deployments.save(state);

        ui.stepStart(step, i, total);
        let result = await runStep(ctx, step);
        let recovered = false;

        // 连接断开：步骤是幂等的，先重连并重跑一次，不急着交给 agent（问题 4）
        if (result.status === 'failed' && result.error?.code === 'E_SSH_DISCONNECTED') {
          ui.stepEnd(step, result);
          ui.warn('SSH 连接断开，尝试重连后重跑这一步…');
          try {
            await ctx.ensureConnected(step.risk === 'dangerous' ? 420 : 180);
            ui.stepStart(step, i, total);
            result = await runStep(ctx, step);
          } catch (err) {
            result.error = {
              code: 'E_SSH_DISCONNECTED',
              message: `SSH 连接断开且无法重连：${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }

        if (result.status === 'failed') {
          ui.stepEnd(step, result);
          // 失败立即落盘：状态 + 错题（问题 7）
          const incidentId = this.markFailed(ctx, step, result);
          if (opts.signal?.aborted) {
            return finish({
              ok: false,
              aborted: true,
              failedStep: step,
              failure: result,
              message: '已中断（进度已保存）',
            });
          }
          const fix =
            opts.noAgent || result.error?.code === 'E_SSH_DISCONNECTED'
              ? null
              : await this.tryRecover(ctx, step, result, incidentId);
          if (!fix?.outcome) {
            return finish({
              ok: false,
              failedStep: step,
              failure: result,
              message:
                fix?.summary ??
                (result.error ? `${result.error.code}：${result.error.message}` : '步骤失败'),
              userAction: fix?.userAction,
              playbookBug: fix?.category === 'playbook_bug',
              aborted: opts.signal?.aborted,
            });
          }
          result = fix.outcome;
          recovered = true;
        }

        state.steps[step.key] = {
          status: result.status,
          at: new Date().toISOString(),
          ...(recovered ? { recovered: true } : {}),
        };
        deployments.save(state);
        ui.stepEnd(step, result);
      }

      const fullRun =
        onlyAt < 0 &&
        scheme.steps.every((s) => {
          const st = state.steps[s.key]?.status;
          return st && st !== 'failed' && st !== 'running';
        });
      if (fullRun) state.completedAt = new Date().toISOString();
      return finish({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ui.warn(`部署异常中止：${message}`);
      return finish({ ok: false, message });
    } finally {
      ctx.ssh.close();
    }
  }

  private rememberHostKey(host: HostRecord, key: string): void {
    if (!host.hostKey && key) this.deps.hosts.upsert({ ...host, hostKey: key });
  }

  /** 失败立即写入状态和一条未解决的错题，返回错题 id。 */
  private markFailed(
    ctx: RunContext,
    step: ResolvedStep,
    failure: StepOutcome,
  ): string | undefined {
    ctx.state.steps[step.key] = {
      status: 'failed',
      at: new Date().toISOString(),
      errorCode: failure.error?.code,
    };
    this.deps.deployments.save(ctx.state);
    return this.recordIncident(ctx, step, failure);
  }

  private async tryRecover(
    ctx: RunContext,
    step: ResolvedStep,
    failure: StepOutcome,
    incidentId: string | undefined,
  ) {
    const runtime = await this.deps.agent();
    if (!runtime) {
      ctx.ui.warn('没有配置模型供应商，跳过自动排错（可用 `provider add` 配置）');
      return null;
    }
    ctx.ui.info(`步骤失败，启动排错 agent（${runtime.name}）…`);
    const known = this.deps.incidents.match(step.key, failure.error?.code ?? 'E_UNKNOWN');
    const res = await recoverStep(runtime, ctx, step, failure, known, { signal: ctx.signal });
    if (incidentId) {
      const scrub = (s: string) => scrubForIncident(s, ctx.redactor);
      const updated = this.deps.incidents.update(incidentId, {
        resolved: res.fixed,
        category: res.category,
        rootCause: res.rootCause
          ? scrub(res.rootCause)
          : res.fixed
            ? undefined
            : scrub(res.summary),
        fixCommands: res.fixed ? res.commands.map(scrub) : undefined,
        notes: res.notes ? scrub(res.notes) : res.userAction ? scrub(res.userAction) : undefined,
      });
      if (updated) {
        ctx.recorder.event({
          type: 'incident',
          id: updated.id,
          resolved: updated.resolved,
          category: updated.category,
        });
      }
    }
    if (res.fixed) ctx.ui.info(`排错成功：${res.rootCause ?? res.summary}`);
    else if (res.category === 'playbook_bug') {
      ctx.ui.warn(`agent 判断这是剧本缺陷，没有在服务器上做变通：${res.summary}`);
    }
    return res;
  }

  private recordIncident(
    ctx: RunContext,
    step: ResolvedStep,
    failure: StepOutcome,
  ): string | undefined {
    const scrub = (s: string) => scrubForIncident(s, ctx.redactor);
    const code = failure.error?.code ?? 'E_UNKNOWN';
    const message = failure.error?.message ?? '';
    // 失败前没有任何输出时，至少记录错误本身（问题 6）
    const symptom = failure.log.length ? failure.log.slice(-40).join('\n') : `${code}: ${message}`;
    try {
      const incident = this.deps.incidents.record({
        scheme: { id: ctx.scheme.def.id, version: ctx.scheme.def.version },
        step: { key: step.key, originVersion: step.origin.version },
        env: {
          osId: ctx.state.facts.os_id,
          osVersion: ctx.state.facts.os_version,
          arch: ctx.state.facts.arch,
          virt: ctx.state.facts.virt,
          provider: ctx.host.provider,
        },
        errorCode: code,
        errorMessage: scrub(message),
        symptom: scrub(symptom),
        resolved: false,
      });
      ctx.recorder.event({ type: 'incident', id: incident.id, resolved: false });
      return incident.id;
    } catch (err) {
      ctx.ui.warn(`写入错题本失败：${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
}
