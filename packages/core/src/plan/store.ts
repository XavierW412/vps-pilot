import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { migratePlan, type Plan, PlanSchema } from './types.js';

/** 部署计划文件：<dataDir>/plans/<name>.yaml（权限 0600，原子写入）。读到 schemaVersion 1 时自动迁移为 2，保存时写 2。 */
export class PlanStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'plans');
  }

  path(name: string): string {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error(`计划名不合法：${name}`);
    return join(this.dir, `${name}.yaml`);
  }

  /** plans 目录下所有 .yaml 文件名（不含扩展名，含无法解析的文件）。 */
  names(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.yaml'))
      .map((f) => f.slice(0, -'.yaml'.length))
      .sort();
  }

  /** 按 name 排序；解析失败的文件会被跳过（不抛错）。 */
  list(): Plan[] {
    if (!existsSync(this.dir)) return [];
    const plans: Plan[] = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.yaml')) continue;
      try {
        const plan = PlanSchema.parse(migratePlan(parse(readFileSync(join(this.dir, f), 'utf8'))));
        if (plan.name === f.slice(0, -'.yaml'.length)) plans.push(plan);
      } catch {
        // 损坏的计划文件不影响其他计划
      }
    }
    return plans.sort((a, b) => a.name.localeCompare(b.name));
  }

  load(name: string): Plan | null {
    const file = this.path(name);
    if (!existsSync(file)) return null;
    const plan = PlanSchema.parse(migratePlan(parse(readFileSync(file, 'utf8'))));
    if (plan.name !== name) {
      throw new Error(`计划文件 ${name}.yaml 里的 name（${plan.name}）与文件名不一致`);
    }
    return plan;
  }

  require(name: string): Plan {
    const plan = this.load(name);
    if (!plan) throw new Error(`找不到部署计划：${name}`);
    return plan;
  }

  save(plan: Plan): void {
    const valid = PlanSchema.parse(plan);
    const file = this.path(valid.name);
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, stringify(valid), { mode: 0o600 });
    renameSync(tmp, file);
  }

  remove(name: string): void {
    rmSync(this.path(name), { force: true });
  }
}
