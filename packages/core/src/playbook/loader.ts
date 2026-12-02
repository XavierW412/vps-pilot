import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { playbooksDir } from '../app.js';
import {
  type LoadedScheme,
  type ModuleDef,
  ModuleSchema,
  type PipelineModule,
  type PipelineStep,
  type PipelineUse,
  type ResolvedStage,
  type ResolvedStep,
  type SchemeDef,
  SchemeSchema,
  type Stage,
  secretRoles,
  type VersionsLock,
  VersionsLockSchema,
} from './types.js';

function readYaml(file: string): unknown {
  return parse(readFileSync(file, 'utf8'));
}

export function loadVersionsLock(root = playbooksDir()): VersionsLock {
  return VersionsLockSchema.parse(readYaml(join(root, 'versions.lock.yaml')));
}

export function loadModule(
  moduleId: string,
  root = playbooksDir(),
): { def: ModuleDef; dir: string } {
  const dir = join(root, moduleId);
  const file = join(dir, 'module.yaml');
  if (!existsSync(file)) throw new Error(`找不到模块：${moduleId}`);
  const def = ModuleSchema.parse(readYaml(file));
  if (def.id !== moduleId) throw new Error(`模块 id 与目录不一致：${def.id} != ${moduleId}`);
  return { def, dir };
}

export function listSchemes(root = playbooksDir()): SchemeDef[] {
  const dir = join(root, 'schemes');
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, 'scheme.yaml')))
    .map((d) => SchemeSchema.parse(readYaml(join(dir, d.name, 'scheme.yaml'))));
}

function readSchemeDef(schemeId: string, root: string): { def: SchemeDef; dir: string } {
  const dir = join(root, 'schemes', schemeId);
  const file = join(dir, 'scheme.yaml');
  if (!existsSync(file)) throw new Error(`找不到方案：${schemeId}`);
  const def = SchemeSchema.parse(readYaml(file));
  if (def.id !== schemeId) throw new Error(`方案 id 与目录不一致：${def.id} != ${schemeId}`);
  return { def, dir };
}

function expandModule(
  entry: PipelineModule,
  schemeId: string,
  root: string,
  steps: ResolvedStep[],
): void {
  const mod = loadModule(entry.module, root);
  for (const [name, param] of Object.entries(mod.def.params)) {
    if (param.required && entry.with[name] === undefined) {
      throw new Error(`方案 ${schemeId} 使用模块 ${entry.module} 时缺少参数 ${name}`);
    }
  }
  const defaults = Object.fromEntries(
    Object.entries(mod.def.params)
      .filter(([, p]) => p.default !== undefined)
      .map(([k, p]) => [k, p.default as string]),
  );
  for (const s of mod.def.steps) {
    steps.push({
      key: `${mod.def.id}/${s.id}`,
      title: s.title,
      kind: s.script ? 'remote' : 'local',
      scriptFile: s.script ? join(mod.dir, s.script) : undefined,
      localAction: s.local,
      risk: s.risk,
      timeoutSec: s.timeoutSec,
      estimateSec: s.estimateSec,
      osAdapter: mod.def.osAdapter,
      withRaw: { ...defaults, ...entry.with },
      whenRaw: entry.when,
      origin: { id: mod.def.id, version: mod.def.version },
    });
  }
}

function resolveOwnStep(entry: PipelineStep, def: SchemeDef, dir: string): ResolvedStep {
  return {
    key: `${def.id}/${entry.step}`,
    title: entry.title,
    kind: entry.script ? 'remote' : 'local',
    scriptFile: entry.script ? join(dir, entry.script) : undefined,
    localAction: entry.local,
    risk: entry.risk,
    timeoutSec: entry.timeoutSec,
    estimateSec: entry.estimateSec,
    osAdapter: true,
    withRaw: entry.with,
    whenRaw: entry.when,
    origin: { id: def.id, version: def.version },
  };
}

/** 在另一个方案的 pipeline 里找到同名的“方案步骤”（不含模块步骤）。 */
function findSchemeStep(def: SchemeDef, stepId: string): PipelineStep | undefined {
  for (const entry of def.pipeline) {
    const candidates: unknown[] = 'stage' in entry ? (entry.steps ?? []) : [entry];
    for (const c of candidates) {
      if (typeof c === 'object' && c !== null && 'step' in c && (c as PipelineStep).step === stepId)
        return c as PipelineStep;
    }
  }
  return undefined;
}

function expandUse(entry: PipelineUse, root: string): ResolvedStep {
  const [otherId, stepId] = entry.use.split('/') as [string, string];
  let other: { def: SchemeDef; dir: string };
  try {
    other = readSchemeDef(otherId, root);
  } catch (e) {
    throw new Error(`use: ${entry.use} 引用的方案不可用：${(e as Error).message}`);
  }
  const orig = findSchemeStep(other.def, stepId);
  if (!orig) throw new Error(`use: ${entry.use} 找不到步骤（方案 ${otherId} 里没有 ${stepId}）`);
  const step = resolveOwnStep(orig, other.def, other.dir);
  step.withRaw = { ...orig.with, ...(entry.with ?? {}) };
  step.whenRaw = entry.when ?? orig.when;
  return step;
}

function resolveStage(stage: Stage, def: SchemeDef, root: string): ResolvedStage {
  const dir = join(root, 'schemes', def.id);
  const onList = Array.isArray(stage.on) ? stage.on : [stage.on];
  if (new Set(onList).size !== onList.length) {
    throw new Error(`stage ${stage.stage} 的 on 里有重复的角色`);
  }
  const isLocal = onList.length === 1 && onList[0] === 'local';
  if (!isLocal) {
    for (const role of onList) {
      if (!def.hosts.includes(role)) {
        throw new Error(`stage ${stage.stage} 的 on 引用了不存在的角色：${role}`);
      }
    }
  }
  const steps: ResolvedStep[] = [];
  for (const m of stage.modules ?? []) expandModule(m, def.id, root, steps);
  for (const e of stage.steps ?? []) {
    steps.push('use' in e ? expandUse(e, root) : resolveOwnStep(e, def, dir));
  }
  if (isLocal) {
    const bad = steps.find((s) => s.kind !== 'local');
    if (bad) throw new Error(`stage ${stage.stage} 是 on: local，只能放本地步骤：${bad.key}`);
  }
  const seen = new Set<string>();
  for (const s of steps) {
    if (seen.has(s.key)) throw new Error(`步骤重复：${s.key}（stage ${stage.stage}）`);
    seen.add(s.key);
  }
  if (stage.forEach !== undefined && !def.hosts.includes(stage.forEach)) {
    throw new Error(`stage ${stage.stage} 的 forEach 引用了不存在的角色组：${stage.forEach}`);
  }
  // 阶段级条件只按第一个角色求值，用不了 ${exit.*}（每个出口的值不同）——放到步骤级
  if (stage.when && /\$\{exit\./.test(stage.when)) {
    throw new Error(
      `stage ${stage.stage} 的 when 不能用 \${exit.*}（阶段级条件只按一个角色求值）：请写到步骤的 when 上`,
    );
  }
  return {
    id: stage.stage,
    on: isLocal ? 'local' : onList,
    whenRaw: stage.when,
    forEach: stage.forEach,
    steps,
  };
}

/** 读取方案并把 pipeline 展开成阶段和扁平的步骤列表。 */
export function loadScheme(schemeId: string, root = playbooksDir()): LoadedScheme {
  const { def, dir } = readSchemeDef(schemeId, root);

  const stages: ResolvedStage[] = [];
  const first = def.pipeline[0];
  if (first && 'stage' in first) {
    for (const entry of def.pipeline) stages.push(resolveStage(entry as Stage, def, root));
  } else {
    const steps: ResolvedStep[] = [];
    for (const entry of def.pipeline) {
      if ('module' in entry) expandModule(entry, schemeId, root, steps);
      else steps.push(resolveOwnStep(entry as PipelineStep, def, dir));
    }
    const seen = new Set<string>();
    for (const s of steps) {
      if (seen.has(s.key)) throw new Error(`步骤重复：${s.key}`);
      seen.add(s.key);
    }
    stages.push({ id: 'main', on: [def.hosts[0] as string], steps });
  }

  const stageIds = new Set<string>();
  for (const st of stages) {
    if (stageIds.has(st.id)) throw new Error(`stage 重复：${st.id}`);
    stageIds.add(st.id);
  }
  // 不同 stage 里同一个 key 若作用于同一台主机，状态键会冲突
  const onKey = (st: ResolvedStage) => (st.on === 'local' ? ['local'] : st.on);
  for (let i = 0; i < stages.length; i++) {
    for (let j = i + 1; j < stages.length; j++) {
      const a = stages[i] as ResolvedStage;
      const b = stages[j] as ResolvedStage;
      const shared = onKey(a).filter((r) => onKey(b).includes(r));
      if (!shared.length) continue;
      const keys = new Set(a.steps.map((x) => x.key));
      const dup = b.steps.find((x) => keys.has(x.key));
      if (dup) {
        throw new Error(`步骤 ${dup.key} 在 stage ${a.id} 和 ${b.id} 中重复，且作用于同一主机`);
      }
    }
  }

  // 密钥归属
  for (const [name, secret] of Object.entries(def.secrets)) {
    if (secret.on === undefined) {
      if (def.hosts.length > 1) {
        throw new Error(`多主机方案的密钥必须写 on（角色）：${name}`);
      }
    } else {
      const onRoles = secretRoles(secret.on) as string[];
      if (new Set(onRoles).size !== onRoles.length) {
        throw new Error(`密钥 ${name} 的 on 里有重复的角色`);
      }
      for (const r of onRoles) {
        if (!def.hosts.includes(r)) {
          throw new Error(`密钥 ${name} 的 on 引用了不存在的角色：${r}`);
        }
      }
    }
  }

  const steps = stages.flatMap((st) => st.steps);
  for (const s of steps) {
    if (s.scriptFile && !existsSync(s.scriptFile))
      throw new Error(`步骤脚本不存在：${s.scriptFile}`);
  }

  const agentGuides = [join(root, 'AGENT.md'), join(dir, 'AGENT.md')].filter((p) => existsSync(p));
  return { def, dir, steps, stages, lock: loadVersionsLock(root), agentGuides };
}
