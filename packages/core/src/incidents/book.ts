import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';

/**
 * 错题记录。格式固定并带 schemaVersion，以后上报服务器直接用这个格式。
 * 所有文本字段写入前都必须经过 scrubForIncident()（去掉密钥、IP、UUID）。
 * 规范见 docs/incident-spec.md。
 */
export const IncidentSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string(),
  status: z.enum(['new', 'verified', 'absorbed', 'wontfix']),
  createdAt: z.string(),
  updatedAt: z.string(),
  scheme: z.object({ id: z.string(), version: z.string() }),
  step: z.object({ key: z.string(), originVersion: z.string() }),
  env: z.object({
    osId: z.string().optional(),
    osVersion: z.string().optional(),
    arch: z.string().optional(),
    virt: z.string().optional(),
    provider: z.string().optional(),
  }),
  errorCode: z.string(),
  /** environment：环境问题；playbook_bug：剧本缺陷（需要改剧本）；needs_user：需要用户处理 */
  category: z.enum(['environment', 'playbook_bug', 'needs_user', 'unknown']).default('unknown'),
  signature: z.string(),
  symptom: z.string(),
  resolved: z.boolean(),
  rootCause: z.string().default(''),
  fix: z.object({
    commands: z.array(z.string()).default([]),
    notes: z.string().default(''),
  }),
  occurrences: z.number().int().min(1),
  absorbedIn: z.string().nullable().default(null),
});
export type Incident = z.infer<typeof IncidentSchema>;

/** 归一化报错文本，得到可跨机器比较的“报错特征”。 */
export function normalizeSignature(errorCode: string, message: string): string {
  const msg = message
    .toLowerCase()
    .replace(/\b[0-9a-f]{8,}\b/g, 'H')
    .replace(/\d+/g, 'N')
    .replace(/(['"`]).*?\1/g, 'S')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return `${errorCode}|${msg}`;
}

function incidentId(createdAt: string, signature: string, stepKey: string): string {
  const day = createdAt.slice(0, 10);
  const hash = createHash('sha256').update(`${stepKey}|${signature}`).digest('hex').slice(0, 8);
  return `${day}-${hash}`;
}

export interface NewIncident {
  scheme: Incident['scheme'];
  step: Incident['step'];
  env: Incident['env'];
  errorCode: string;
  errorMessage: string;
  symptom: string;
  resolved: boolean;
  rootCause?: string;
  fixCommands?: string[];
  notes?: string;
  category?: Incident['category'];
}

export interface IncidentResolution {
  resolved: boolean;
  category?: Incident['category'];
  rootCause?: string;
  fixCommands?: string[];
  notes?: string;
}

/** 已解决错题里最多保留几条“后续未能修复”的说明 */
const MAX_FAILED_NOTES = 5;

/**
 * 本地错题本 + 仓库内置知识库（knowledge/incidents）。
 * 同一步骤、同一特征的错题只保留一条，重复出现时累加 occurrences。
 */
export class IncidentBook {
  constructor(
    private readonly localDir: string,
    private readonly bundledDir?: string,
  ) {}

  private readDir(dir: string | undefined): Incident[] {
    if (!dir || !existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith('.yaml'))
      .flatMap((f) => {
        const parsed = IncidentSchema.safeParse(parse(readFileSync(join(dir, f), 'utf8')));
        return parsed.success ? [parsed.data] : [];
      });
  }

  list(): Incident[] {
    return this.readDir(this.localDir).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): Incident | undefined {
    return [...this.readDir(this.localDir), ...this.readDir(this.bundledDir)].find(
      (i) => i.id === id,
    );
  }

  /** 查找与当前失败相关的已知错题（已解决的优先）。 */
  match(stepKey: string, errorCode: string): Incident[] {
    const all = [...this.readDir(this.bundledDir), ...this.readDir(this.localDir)];
    return all
      .filter((i) => i.step.key === stepKey && i.errorCode === errorCode && i.status !== 'wontfix')
      .sort((a, b) => Number(b.resolved) - Number(a.resolved) || b.occurrences - a.occurrences)
      .slice(0, 5);
  }

  record(input: NewIncident): Incident {
    mkdirSync(this.localDir, { recursive: true });
    const now = new Date().toISOString();
    const signature = normalizeSignature(input.errorCode, input.errorMessage);
    const existing = this.readDir(this.localDir).find(
      (i) => i.step.key === input.step.key && i.signature === signature,
    );
    const incident: Incident = existing
      ? {
          ...existing,
          updatedAt: now,
          occurrences: existing.occurrences + 1,
          symptom: input.symptom,
          // 已解决的记录不被一次未解决的覆盖；新的解决方案覆盖旧的
          resolved: existing.resolved || input.resolved,
          rootCause: input.rootCause || existing.rootCause,
          category: input.category ?? existing.category,
          fix: input.resolved
            ? { commands: input.fixCommands ?? [], notes: input.notes ?? '' }
            : existing.fix,
        }
      : {
          schemaVersion: 1,
          id: incidentId(now, signature, input.step.key),
          status: 'new',
          createdAt: now,
          updatedAt: now,
          scheme: input.scheme,
          step: input.step,
          env: input.env,
          errorCode: input.errorCode,
          category: input.category ?? 'unknown',
          signature,
          symptom: input.symptom,
          resolved: input.resolved,
          rootCause: input.rootCause ?? '',
          fix: { commands: input.fixCommands ?? [], notes: input.notes ?? '' },
          occurrences: 1,
          absorbedIn: null,
        };
    writeFileSync(join(this.localDir, `${incident.id}.yaml`), stringify(incident), { mode: 0o600 });
    return incident;
  }

  /** 更新已有错题（例如 agent 修复成功或给出分类之后）。 */
  update(id: string, res: IncidentResolution): Incident | undefined {
    const file = join(this.localDir, `${id}.yaml`);
    if (!existsSync(file)) return undefined;
    const current = IncidentSchema.parse(parse(readFileSync(file, 'utf8')));
    // 已解决的记录不被后续排错“未能修复”的结论覆盖：只把失败说明追加进 notes（去重，最多保留 5 条）
    if (current.resolved && !res.resolved) {
      // 压成一行，去重和条数上限才能按行比较
      const extra = [res.rootCause, res.notes]
        .filter(Boolean)
        .join('；')
        .replace(/\s*\n\s*/g, ' ');
      const line = extra ? `后续一次排错未能修复：${extra}` : '';
      const lines = current.fix.notes ? current.fix.notes.split('\n') : [];
      if (line && !lines.includes(line)) {
        lines.push(line);
        const failed = lines.filter((l) => l.startsWith('后续一次排错未能修复：'));
        if (failed.length > MAX_FAILED_NOTES) {
          const drop = new Set(failed.slice(0, failed.length - MAX_FAILED_NOTES));
          for (let i = lines.length - 1; i >= 0; i--) {
            const l = lines[i];
            if (l !== undefined && drop.has(l)) lines.splice(i, 1);
          }
        }
      }
      const next: Incident = {
        ...current,
        updatedAt: new Date().toISOString(),
        fix: { ...current.fix, notes: lines.join('\n') },
      };
      writeFileSync(file, stringify(next), { mode: 0o600 });
      return next;
    }
    const next: Incident = {
      ...current,
      updatedAt: new Date().toISOString(),
      resolved: current.resolved || res.resolved,
      category: res.category ?? current.category,
      rootCause: res.rootCause || current.rootCause,
      fix:
        res.fixCommands || res.notes
          ? {
              commands: res.fixCommands ?? current.fix.commands,
              notes: res.notes ?? current.fix.notes,
            }
          : current.fix,
    };
    writeFileSync(file, stringify(next), { mode: 0o600 });
    return next;
  }
}
