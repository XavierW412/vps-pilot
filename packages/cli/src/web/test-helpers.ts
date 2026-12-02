// 界面后端测试共用的辅助：临时数据目录、登录、假 SSH 网络与测试剧本。
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AgentRuntime, hostSecretKeys, type Plan, PlanSchema } from '@vps-pilot/core';
import { addScheme, baseTestRoot, FakeNet } from '../../../core/src/engine/test-helpers.js';
import { type Env, openEnv } from '../env.js';
import type { UiEvent } from './runs.js';
import { startUiServer, type UiServer, type UiServerOptions } from './server.js';

export async function makeTestEnv(): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), 'vp-ui-'));
  process.env.VPS_PILOT_HOME = dir;
  process.env.VPS_PILOT_NO_KEYRING = '1';
  return openEnv();
}

export interface TestClient {
  srv: UiServer;
  base: string;
  cookie: string;
  /** 带 cookie 和 X-VP-Request 头的 fetch */
  api(path: string, init?: RequestInit & { json?: unknown }): Promise<Response>;
}

export async function startTest(
  opts: Partial<UiServerOptions> & { env: Env },
  login = true,
): Promise<TestClient> {
  const srv = await startUiServer({ port: 0, startToken: 'test-start-token', ...opts });
  const base = `http://127.0.0.1:${srv.port}`;
  let cookie = '';
  if (login) {
    const r = await fetch(`${base}/auth`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: srv.startToken }),
    });
    cookie = (r.headers.get('set-cookie') ?? '').split(';')[0] as string;
  }
  return {
    srv,
    base,
    get cookie() {
      return cookie;
    },
    api(path, init = {}) {
      const { json, ...rest } = init;
      const headers = new Headers(rest.headers);
      headers.set('cookie', cookie);
      if (rest.method && rest.method !== 'GET') headers.set('x-vp-request', '1');
      if (json !== undefined) headers.set('content-type', 'application/json');
      return fetch(`${base}${path}`, {
        ...rest,
        headers,
        body: json !== undefined ? JSON.stringify(json) : rest.body,
      });
    },
  };
}

/** 读取 SSE，直到流结束或收到 until 个事件后断开。 */
export async function readSse(
  res: Response,
  until = Number.POSITIVE_INFINITY,
): Promise<{ events: UiEvent[]; ids: string[]; raw: string }> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let raw = '';
  const events: UiEvent[] = [];
  const ids: string[] = [];
  const parse = () => {
    events.length = 0;
    ids.length = 0;
    for (const block of raw.split('\n\n')) {
      const id = /^id: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (data) {
        events.push(JSON.parse(data) as UiEvent);
        ids.push(id ?? '');
      }
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += dec.decode(value, { stream: true });
    parse();
    if (events.length >= until) {
      await reader.cancel();
      break;
    }
  }
  parse();
  return { events, ids, raw };
}

export const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error('waitFor 超时');
    await new Promise((r) => setTimeout(r, 10));
  }
};

// ---------------------------------------------------------------------------
// 运行测试：假网络 + 测试剧本
// ---------------------------------------------------------------------------

export function runRoot(): string {
  const root = baseTestRoot();
  addScheme(
    root,
    'uno2',
    `id: uno2
version: 0.0.1
title: 单机
hosts: [main]
pipeline:
  - module: tmod/probe
  - { step: hello, title: 你好, script: steps/hello.sh }
`,
    ['hello'],
  );
  addScheme(
    root,
    'duo2',
    `id: duo2
version: 0.0.1
title: 双机
hosts: [relay, landing]
pipeline:
  - stage: prepare
    on: [relay, landing]
    modules:
      - module: tmod/probe
    steps:
      - { step: prep, title: 准备, script: steps/prep.sh }
`,
    ['prep'],
  );
  // 预检用：真实的 common/probe 模块 id，预检只跑它；测试通过规则输出 inv_* 事实触发警告
  mkdirSync(join(root, 'common', 'probe'), { recursive: true });
  writeFileSync(join(root, 'common', 'probe', 'probe.sh'), '#!/usr/bin/env bash\n');
  writeFileSync(
    join(root, 'common', 'probe', 'module.yaml'),
    `id: common/probe
version: 1.0.0
title: 探测
osAdapter: false
steps:
  - { id: probe, title: 探测, script: probe.sh }
`,
  );
  addScheme(
    root,
    'unopre',
    `id: unopre
version: 0.0.1
title: 单机预检
hosts: [main]
secrets:
  tok: { generate: token, length: 12 }
pipeline:
  - module: common/probe
  - { step: hello, title: 你好, script: steps/hello.sh }
`,
    ['hello'],
  );
  // 声明支持 CDN 的单机方案
  addScheme(
    root,
    'unocdn',
    `id: unocdn
version: 0.0.1
title: 单机 CDN
hosts: [main]
capabilities: { features: [cdn], protocols: [reality] }
pipeline:
  - module: tmod/probe
  - { step: hello, title: 你好, script: steps/hello.sh }
`,
    ['hello'],
  );
  // reset 方案：一个简单步骤
  addScheme(
    root,
    'reset',
    `id: reset
version: 0.0.1
title: 还原
hosts: [main]
inputs:
  purgePackages: { type: boolean, title: 卸载, default: "true" }
pipeline:
  - module: tmod/probe
  - { step: reset, title: 还原, script: steps/reset.sh }
`,
    ['reset'],
  );
  return root;
}

export const FAIL = { code: 1, out: ['some log', '::error::E_BOOM::boom'] };

/** 失败后向 agent 请求执行一条命令（触发 confirm），随后放弃。 */
export function commandAgent(command: string): AgentRuntime {
  return {
    name: 'fake',
    async run(opts) {
      const tool = (n: string) => opts.tools.find((t) => t.name === n);
      try {
        await tool('remote_exec')?.execute({ command, reason: 'test' });
      } catch {
        // 被拒绝时继续放弃
      }
      await tool('give_up')?.execute({ category: 'needs_user', reason: 'r', user_action: 'u' });
      return { stopReason: 'terminated', turns: 1 };
    },
  };
}

export interface RunHarness {
  env: Env;
  net: FakeNet;
  root: string;
  client: TestClient;
}

const ADDR: Record<string, string> = {
  solo: '10.0.0.3',
  relay1: '10.0.0.1',
  land1: '10.0.0.2',
};

export async function runHarness(agent?: () => Promise<AgentRuntime | null>): Promise<RunHarness> {
  const base = await makeTestEnv();
  const env: Env = agent ? { ...base, agent } : base;
  for (const [id, address] of Object.entries(ADDR)) {
    env.hosts.upsert({
      id,
      address,
      sshPort: 22,
      username: 'root',
      auth: 'password',
      createdAt: '',
    });
    await env.vault.set(hostSecretKeys.sshPassword(id), `pw-${id}-secret`);
  }
  const net = new FakeNet(Object.fromEntries(Object.entries(ADDR).map(([id, a]) => [a, id])));
  const root = runRoot();
  const client = await startTest({
    env,
    connect: net.connect,
    playbooksRoot: root,
    pingMs: 50,
  });
  return { env, net, root, client };
}

export const unoPlan = (name = 'solo-plan', over: Partial<Plan> = {}): Plan =>
  PlanSchema.parse({
    schemaVersion: 2,
    topology: 'single',
    name,
    scheme: 'uno2',
    hosts: { main: 'solo' },
    systemState: { solo: 'fresh' },
    ...over,
  });

export const duoPlan = (name = 'duo-plan', over: Partial<Plan> = {}): Plan =>
  PlanSchema.parse({
    schemaVersion: 2,
    topology: 'relay',
    name,
    scheme: 'duo2',
    hosts: { relay: 'relay1', landing: 'land1' },
    systemState: { relay1: 'fresh', land1: 'fresh' },
    ...over,
  });

export function writeOutputs(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n), c);
}
