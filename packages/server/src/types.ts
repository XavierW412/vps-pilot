/** Worker 运行时里 D1 的最小类型（只写用到的部分，不依赖 @cloudflare/workers-types）。 */
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
}

export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown[]>;
}

export interface Env {
  DB: D1Database;
  /** 维护者令牌，用 `wrangler secret put ADMIN_TOKEN` 设置 */
  ADMIN_TOKEN?: string;
}

export interface Notice {
  id: string;
  level: 'info' | 'warn' | 'critical';
  text: string;
  until?: string;
}

export interface Manifest {
  latestCli: string;
  minCli: string;
  playbooks: Record<string, string>;
  notices: Notice[];
}
