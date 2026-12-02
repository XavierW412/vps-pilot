// 开发用模拟后端（Vite dev 中间件），按 docs/specs/ui-api.md 返回假数据。不会进入生产构建。
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import type { NodeView, Overview, UiEvent, UiEventBody, WizardStep } from '../src/types.js';

type Res = ServerResponse;

const QR =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" shape-rendering="crispEdges"><path d="M0 0h3v3H0zM5 0h3v3H5zM0 5h3v3H0zM4 4h1v1H4zM6 5h2v1H6zM5 7h3v1H5z"/></svg>';

const hosts = [
  {
    id: 'lisa',
    address: '203.0.113.9',
    port: 3333,
    username: 'root',
    provider: 'demo',
    auth: 'key',
    expiresAt: null,
  },
  {
    id: 'tokyo',
    address: '198.51.100.7',
    port: 22,
    username: 'root',
    auth: 'password',
    expiresAt: null,
  },
];

const overview: Overview = {
  hosts: [
    {
      role: 'relay',
      hostId: 'lisa',
      address: '203.0.113.9',
      systemState: 'existing',
      estimateSec: 240,
      steps: [
        {
          key: 'base.prepare',
          title: '准备系统环境',
          risk: 'safe',
          protected: false,
          maybe: false,
        },
        { key: 'ssh.harden', title: '加固 SSH', risk: 'dangerous', protected: true, maybe: false },
        { key: 'xui.install', title: '安装 3x-ui', risk: 'safe', protected: false, maybe: true },
      ],
    },
    {
      role: 'landing',
      hostId: 'tokyo',
      address: '198.51.100.7',
      systemState: 'fresh',
      estimateSec: 180,
      steps: [
        {
          key: 'base.prepare',
          title: '准备系统环境',
          risk: 'safe',
          protected: false,
          maybe: false,
        },
      ],
    },
  ],
  entries: [
    {
      id: 'reality',
      label: 'home · Reality',
      protocol: 'reality',
      transport: 'tcp',
      exitRole: 'landing',
      connectRole: 'relay',
      connectHostId: 'lisa',
      connectAddress: '203.0.113.9',
      port: '12345',
    },
    {
      id: 'cdn',
      label: 'home · CDN 备用',
      protocol: 'cdn-xhttp',
      transport: 'tcp',
      exitRole: 'landing',
      connectRole: 'cdn',
      connectAddress: 'node.example.com',
      port: '443',
      originPort: '2053',
    },
  ],
  openPorts: [
    {
      role: 'relay',
      hostId: 'lisa',
      address: '203.0.113.9',
      tcp: [3333, 12345],
      udp: [],
      cloudflareOnly: [],
    },
    {
      role: 'landing',
      hostId: 'tokyo',
      address: '198.51.100.7',
      tcp: [22, 2053],
      udp: [8443],
      cloudflareOnly: [2053],
    },
  ],
  userActions: ['在云厂商安全组放行上面列出的端口', '把域名 node.example.com 托管到 Cloudflare'],
  conflicts: [
    {
      role: 'landing',
      hostId: 'tokyo',
      severity: 'warn',
      code: 'PORT_USED',
      message: '端口 8443 已被占用',
      suggestion: '换一个端口',
    },
  ],
  preflightFailures: [],
  estimateSec: 420,
  blocking: false,
};

// ---------- 向导 ----------

const nodes: NodeView[] = [
  {
    id: 'topology',
    kind: 'select',
    question: '选择部署拓扑',
    canBack: false,
    initial: 'relay',
    options: [
      { value: 'single', label: '单机直连', hint: '一台 VPS，客户端直连' },
      { value: 'relay', label: '中转 + 落地', hint: '两台 VPS，线路更稳' },
      { value: 'multi', label: '多落地', disabled: '暂未支持' },
    ],
  },
  {
    id: 'host.main',
    kind: 'hostPick',
    question: '选择中转机',
    canBack: true,
    hosts: hosts.map((h) => ({ id: h.id, address: h.address })),
  },
  {
    id: 'cf.token',
    kind: 'text',
    question: '输入 Cloudflare API Token（只保存在本机密钥库）',
    secret: true,
    canBack: true,
  },
  {
    id: 'cdn',
    kind: 'confirm',
    question: '是否添加 Cloudflare CDN 备用入口？',
    initial: true,
    canBack: true,
  },
];

interface WizSession {
  idx: number;
  notice?: string;
}
const wizards = new Map<string, WizSession>();

function wizStep(wid: string, s: WizSession): WizardStep {
  const node = nodes[s.idx];
  if (!node) return { wid, done: true, planName: 'home', overview };
  return { wid, done: false, node, notice: s.notice, progress: { asked: s.idx + 1 } };
}

// ---------- 运行 ----------

interface MockRun {
  buffer: UiEvent[];
  subs: Set<Res>;
  replies: Map<string, (v: boolean | string) => void>;
  aborted: boolean;
  done: boolean;
}
const runs = new Map<string, MockRun>();
let activeRun: { runId: string; plan: string } | null = null;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function emit(run: MockRun, ev: UiEventBody): void {
  const withSeq = { ...ev, seq: run.buffer.length + 1 } as UiEvent;
  run.buffer.push(withSeq);
  for (const res of run.subs) res.write(`id: ${withSeq.seq}\ndata: ${JSON.stringify(withSeq)}\n\n`);
}

async function playRun(runId: string): Promise<void> {
  const run = runs.get(runId);
  if (!run) return;
  const e = (ev: UiEventBody) => emit(run, ev);
  const step = async (
    role: string,
    key: string,
    title: string,
    i: number,
    total: number,
    lines: string[],
    status = 'ok',
  ) => {
    e({ t: 'step_start', role, step: key, title, index: i, total });
    for (const line of lines) {
      await sleep(250);
      e({ t: 'step_log', role, step: key, line });
    }
    await sleep(250);
    e({ t: 'step_end', role, step: key, status });
  };
  e({ t: 'begin', roles: ['relay', 'landing'], plan: 'home' });
  await step('relay', 'base.prepare', '准备系统环境', 1, 3, ['apt update', '已安装 curl']);
  await step('landing', 'base.prepare', '准备系统环境', 1, 1, ['apt update']);
  e({ t: 'step_start', role: 'relay', step: 'ssh.harden', title: '加固 SSH', index: 2, total: 3 });
  const requestId = 'req-1';
  e({ t: 'confirm', requestId, message: '即将修改 SSH 配置，已安排 120 秒自动回滚。继续吗？' });
  const ans = await new Promise<boolean | string>((resolve) => run.replies.set(requestId, resolve));
  if (run.aborted)
    return finish(run, runId, { t: 'run_end', ok: false, message: '已中止', outputsReady: false });
  if (ans !== true) {
    e({ t: 'step_end', role: 'relay', step: 'ssh.harden', status: 'skipped' });
  } else {
    e({ t: 'step_log', role: 'relay', step: 'ssh.harden', line: '已写入 sshd 配置' });
    await sleep(300);
    e({
      t: 'step_end',
      role: 'relay',
      step: 'ssh.harden',
      status: 'changed',
      warnings: ['密码登录已关闭'],
    });
  }
  e({
    t: 'step_start',
    role: 'landing',
    step: 'xui.install',
    title: '安装 3x-ui',
    index: 2,
    total: 2,
  });
  e({
    t: 'step_log',
    role: 'landing',
    step: 'xui.install',
    line: 'curl: (28) Connection timed out',
  });
  await sleep(300);
  e({
    t: 'step_end',
    role: 'landing',
    step: 'xui.install',
    status: 'failed',
    code: 'E_DOWNLOAD',
    message: '下载 3x-ui 超时',
  });
  e({
    t: 'agent',
    role: 'landing',
    kind: 'thinking',
    detail: '下载超时，检查到 GitHub 的连通性。',
  });
  e({ t: 'agent', role: 'landing', kind: 'command', detail: 'curl -sI https://github.com' });
  e({ t: 'incident', role: 'landing', id: 'inc-1', resolved: false, category: 'environment' });
  await sleep(400);
  finish(run, runId, {
    t: 'run_end',
    ok: false,
    message: '落地机安装 3x-ui 失败',
    failedRole: 'landing',
    failedStep: 'xui.install',
    userAction: '检查落地机到 GitHub 的网络，之后点“续跑”。',
    recoveries: [
      {
        role: 'landing',
        step: 'xui.install',
        verdict: 'needs_user',
        summary: '网络不通，agent 无法自行修复。',
      },
    ],
    outputsReady: false,
  });
}

function finish(run: MockRun, _runId: string, ev: UiEventBody): void {
  emit(run, ev);
  run.done = true;
  activeRun = null;
  for (const res of run.subs) res.end();
  run.subs.clear();
}

// ---------- HTTP ----------

function send(res: Res, status: number, body?: unknown): void {
  if (body === undefined) {
    res.statusCode = status;
    res.end();
    return;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

const err = (res: Res, status: number, code: string, message: string, extra: object = {}) =>
  send(res, status, { error: { code, message, ...extra } });

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

async function handle(req: IncomingMessage, res: Res, path: string): Promise<void> {
  const method = req.method ?? 'GET';
  if (method !== 'GET' && req.headers['x-vp-request'] !== '1') {
    return err(res, 403, 'E_CSRF', '缺少 X-VP-Request 头');
  }
  let m: RegExpMatchArray | null;

  if (method === 'GET' && path === '/api/state') {
    return send(res, 200, {
      app: { name: 'vps-pilot', version: '0.1.0-mock' },
      hosts,
      plans: [
        {
          name: 'home',
          topology: 'relay',
          scheme: 'relay-3xui',
          features: { cdn: true, relayOwnNode: false },
          hosts: { relay: 'lisa', landing: 'tokyo' },
          status: 'draft',
          updatedAt: new Date().toISOString(),
        },
        {
          name: 'solo',
          topology: 'single',
          scheme: 'single-3xui',
          features: {},
          hosts: { main: 'lisa' },
          status: 'deployed',
          updatedAt: new Date().toISOString(),
        },
      ],
      providers: { active: null, names: [] },
      telemetry: { enabled: false },
      activeRun,
    });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/plans\/([^/]+)$/))) {
    return send(res, 200, { plan: { name: decodeURIComponent(m[1] ?? '') }, overview });
  }
  if (method === 'GET' && path.match(/^\/api\/plans\/[^/]+\/outputs$/)) {
    return send(res, 200, {
      exits: [
        {
          id: 'main',
          name: 'home',
          entries: [
            {
              kind: 'reality',
              name: 'home · Reality',
              backup: false,
              shareLink:
                'vless://00000000-0000-0000-0000-000000000000@203.0.113.9:12345?security=reality#home',
              qrSvg: QR,
            },
            {
              kind: 'cdn',
              name: 'home · CDN',
              backup: true,
              shareLink:
                'vless://00000000-0000-0000-0000-000000000000@node.example.com:443?type=xhttp#home-cdn',
              qrSvg: QR,
            },
          ],
        },
      ],
      files: [{ name: 'mihomo.yaml', size: 1234 }],
    });
  }
  if (method === 'GET' && path.match(/^\/api\/plans\/[^/]+\/outputs\/[^/]+$/)) {
    res.setHeader('Content-Disposition', 'attachment; filename="mihomo.yaml"');
    res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
    res.end('proxies: []\n');
    return;
  }
  if (method === 'GET' && path === '/api/incidents') {
    return send(res, 200, {
      incidents: [
        {
          id: 'inc-1',
          step: 'xui.install',
          errorCode: 'E_DOWNLOAD',
          category: 'environment',
          resolved: false,
          occurrences: 3,
          updatedAt: new Date().toISOString(),
          symptom: '下载 3x-ui 超时',
          rootCause: '落地机到 GitHub 网络不通',
        },
        {
          id: 'inc-2',
          step: 'ssh.harden',
          errorCode: 'E_SSHD_RELOAD',
          category: 'playbook_bug',
          resolved: true,
          occurrences: 1,
          updatedAt: new Date().toISOString(),
          symptom: 'sshd reload 失败',
          rootCause: '配置语法错误',
        },
      ],
    });
  }
  if (method === 'GET' && path === '/api/incidents/preview') {
    return send(res, 200, {
      summary: '将上报 1 条错题（未解决）：\n- E_DOWNLOAD @ xui.install ×3\n（预览，未上传）',
      bundle: {},
    });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/runs\/([^/]+)\/log$/))) {
    return send(res, 200, { events: runs.get(decodeURIComponent(m[1] ?? ''))?.buffer ?? [] });
  }

  if (method === 'POST' && path === '/api/hosts') {
    const b = await readBody(req);
    if (!b.trustFingerprint) {
      return err(res, 409, 'E_HOSTKEY_CONFIRM', '首次连接，请确认主机指纹', {
        fingerprint: 'SHA256:3q2+7wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      });
    }
    const host = {
      id: String(b.id),
      address: String(b.address),
      port: Number(b.port),
      username: String(b.username),
      auth: b.privateKey ? 'key' : 'password',
      expiresAt: null,
    };
    hosts.push(host);
    return send(res, 200, { host });
  }
  if (method === 'DELETE' && (m = path.match(/^\/api\/hosts\/([^/]+)$/))) {
    const id = decodeURIComponent(m[1] ?? '');
    if (id === 'lisa')
      return err(res, 409, 'E_HOST_IN_USE', '主机 lisa 被计划 home 引用，不能删除');
    const i = hosts.findIndex((h) => h.id === id);
    if (i >= 0) hosts.splice(i, 1);
    return send(res, 204);
  }

  if (method === 'POST' && path === '/api/wizard') {
    const wid = `w${Date.now()}`;
    const s: WizSession = { idx: 0 };
    wizards.set(wid, s);
    return send(res, 200, wizStep(wid, s));
  }
  if (method === 'POST' && (m = path.match(/^\/api\/wizard\/([^/]+)\/answer$/))) {
    const wid = decodeURIComponent(m[1] ?? '');
    const s = wizards.get(wid);
    if (!s) return err(res, 404, 'E_WIZARD_GONE', '向导会话不存在');
    const b = await readBody(req);
    s.notice = undefined;
    if (b.back) s.idx = Math.max(0, s.idx - 1);
    else if (nodes[s.idx]?.kind === 'text' && !String(b.value ?? '').trim())
      s.notice = 'Token 不能为空';
    else s.idx += 1;
    return send(res, 200, wizStep(wid, s));
  }
  if (method === 'DELETE' && (m = path.match(/^\/api\/wizard\/([^/]+)$/))) {
    wizards.delete(decodeURIComponent(m[1] ?? ''));
    return send(res, 204);
  }

  if (method === 'POST' && path === '/api/runs') {
    if (activeRun) return err(res, 409, 'E_RUN_ACTIVE', '已有运行进行中');
    const runId = `run-${Date.now()}`;
    runs.set(runId, {
      buffer: [],
      subs: new Set(),
      replies: new Map(),
      aborted: false,
      done: false,
    });
    activeRun = { runId, plan: 'home' };
    void playRun(runId);
    return send(res, 200, { runId });
  }
  if (method === 'GET' && (m = path.match(/^\/api\/runs\/([^/]+)\/events$/))) {
    const run = runs.get(decodeURIComponent(m[1] ?? ''));
    if (!run) return err(res, 404, 'E_NO_RUN', '运行不存在');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    for (const ev of run.buffer) res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
    if (run.done) return void res.end();
    run.subs.add(res);
    req.on('close', () => run.subs.delete(res));
    return;
  }
  if (method === 'POST' && (m = path.match(/^\/api\/runs\/([^/]+)\/reply$/))) {
    const run = runs.get(decodeURIComponent(m[1] ?? ''));
    const b = await readBody(req);
    const cb = run?.replies.get(String(b.requestId));
    if (!run || !cb) return err(res, 409, 'E_REQUEST_GONE', '该请求已被回答');
    run.replies.delete(String(b.requestId));
    emit(run, { t: 'answered', requestId: String(b.requestId) });
    cb(b.value as boolean | string);
    return send(res, 204);
  }
  if (method === 'POST' && (m = path.match(/^\/api\/runs\/([^/]+)\/abort$/))) {
    const run = runs.get(decodeURIComponent(m[1] ?? ''));
    if (run) {
      run.aborted = true;
      for (const [rid, cb] of run.replies) {
        cb(false);
        emit(run, { t: 'answered', requestId: rid });
      }
      run.replies.clear();
    }
    return send(res, 202);
  }
  return err(res, 404, 'E_NOT_FOUND', '接口不存在');
}

export function mockApi(): Plugin {
  return {
    name: 'vps-pilot-mock-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        if (!path.startsWith('/api/')) return next();
        handle(req, res, path).catch((e: unknown) => {
          err(res, 500, 'E_MOCK', e instanceof Error ? e.message : String(e));
        });
      });
    },
  };
}
