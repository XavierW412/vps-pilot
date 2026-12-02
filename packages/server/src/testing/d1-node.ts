import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { D1Database, D1PreparedStatement } from '../types.js';

/** 测试用：用 node:sqlite 实现 D1 的最小接口，跑真实 SQL。 */
export function createTestD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec(readFileSync(new URL('../../migrations/0001_init.sql', import.meta.url), 'utf8'));
  const make = (sql: string, params: unknown[] = []): D1PreparedStatement => ({
    bind: (...values) => make(sql, values),
    async run() {
      raw.prepare(sql).run(...(params as SQLInputValue[]));
      return {};
    },
    async all<T>() {
      return { results: raw.prepare(sql).all(...(params as SQLInputValue[])) as T[] };
    },
    async first<T>() {
      return (raw.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined) ?? null;
    },
  });
  const db: D1Database = {
    prepare: (sql) => make(sql),
    async batch(statements) {
      const out: unknown[] = [];
      for (const s of statements) out.push(await s.run());
      return out;
    },
  };
  return { db, raw };
}
