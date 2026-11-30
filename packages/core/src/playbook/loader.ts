import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { playbooksDir } from '../app.js';
import {
  type LoadedScheme,
  type ModuleDef,
  ModuleSchema,
  type ResolvedStep,
  type SchemeDef,
  SchemeSchema,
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

/** 读取方案并把 pipeline 展开成扁平的步骤列表。 */
export function loadScheme(schemeId: string, root = playbooksDir()): LoadedScheme {
  const dir = join(root, 'schemes', schemeId);
  const file = join(dir, 'scheme.yaml');
  if (!existsSync(file)) throw new Error(`找不到方案：${schemeId}`);
  const def = SchemeSchema.parse(readYaml(file));
  if (def.id !== schemeId) throw new Error(`方案 id 与目录不一致：${def.id} != ${schemeId}`);

  const steps: ResolvedStep[] = [];
  for (const entry of def.pipeline) {
    if ('module' in entry) {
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
          osAdapter: mod.def.osAdapter,
          withRaw: { ...defaults, ...entry.with },
          whenRaw: entry.when,
          origin: { id: mod.def.id, version: mod.def.version },
        });
      }
    } else {
      steps.push({
        key: `${def.id}/${entry.step}`,
        title: entry.title,
        kind: entry.script ? 'remote' : 'local',
        scriptFile: entry.script ? join(dir, entry.script) : undefined,
        localAction: entry.local,
        risk: entry.risk,
        timeoutSec: entry.timeoutSec,
        osAdapter: true,
        withRaw: entry.with,
        whenRaw: entry.when,
        origin: { id: def.id, version: def.version },
      });
    }
  }

  const seen = new Set<string>();
  for (const s of steps) {
    if (seen.has(s.key)) throw new Error(`步骤重复：${s.key}`);
    seen.add(s.key);
    if (s.scriptFile && !existsSync(s.scriptFile))
      throw new Error(`步骤脚本不存在：${s.scriptFile}`);
  }

  const agentGuides = [join(root, 'AGENT.md'), join(dir, 'AGENT.md')].filter((p) => existsSync(p));
  return { def, dir, steps, lock: loadVersionsLock(root), agentGuides };
}
