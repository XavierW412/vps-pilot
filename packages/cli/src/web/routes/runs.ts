import type { ServerResponse } from 'node:http';
import { executeRun, RUN_ACTIONS, type RunAction } from '../run-flow.js';
import type { RunSession, UiEvent } from '../runs.js';
import { HttpError, type Router, requireString, type UiDeps } from '../types.js';

function sseWrite(res: ServerResponse, e: UiEvent): void {
  res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
}

function requireRun(deps: UiDeps, runId: string): RunSession {
  const s = deps.runs.get(runId);
  if (!s) throw new HttpError(404, 'E_NO_RUN', '找不到这次运行（服务重启后只能查看历史日志）');
  return s;
}

export function registerRunRoutes(router: Router, deps: UiDeps, pingMs: number): void {
  router.add('POST', '/api/runs', async ({ body, json }) => {
    const b = await body();
    const name = requireString(b, 'plan') as string;
    const action = requireString(b, 'action') as string;
    if (!RUN_ACTIONS.includes(action as RunAction)) {
      throw new HttpError(400, 'E_BAD_REQUEST', 'action 应为 deploy、resume 或 reset');
    }
    let plan: ReturnType<typeof deps.env.plans.load>;
    try {
      plan = deps.env.plans.load(name);
    } catch {
      throw new HttpError(404, 'E_PLAN_NOT_FOUND', `找不到部署计划：${name}`);
    }
    if (!plan) throw new HttpError(404, 'E_PLAN_NOT_FOUND', `找不到部署计划：${name}`);
    const session = deps.runs.create(plan.name);
    if (!session)
      throw new HttpError(409, 'E_RUN_ACTIVE', '已经有一个运行在进行中，请等它结束或先中止');
    // 后台执行；executeRun 自己保证以 run_end 结束
    void executeRun(deps, session, plan, action as RunAction);
    json(200, { runId: session.runId });
  });

  router.add('GET', '/api/runs/:runId/events', ({ params, req, res }) => {
    const session = requireRun(deps, params.runId as string);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // 先补发已发生的全部事件，再订阅新事件（用 seq 去重，两步之间不会丢也不会重复）
    // 兼容 Last-Event-ID：只补发它之后的事件（没有该头则整体重放）
    let last = Number(req.headers['last-event-id']) || 0;
    const send = (e: UiEvent) => {
      if (e.seq <= last) return;
      last = e.seq;
      sseWrite(res, e);
      if (e.t === 'run_end') finish();
    };
    let unsubscribe = () => {};
    let ping: NodeJS.Timeout | undefined;
    let finished = false;
    function finish() {
      if (finished) return;
      finished = true;
      unsubscribe();
      if (ping) clearInterval(ping);
      if (!res.writableEnded) res.end();
    }
    res.write(': ok\n\n');
    unsubscribe = session.subscribe(send);
    for (const e of [...session.events]) send(e);
    if (session.ended) finish();
    if (res.writableEnded) return;
    ping = setInterval(() => res.write(': ping\n\n'), pingMs);
    ping.unref();
    req.on('close', finish);
    res.on('close', finish);
  });

  router.add('POST', '/api/runs/:runId/reply', async ({ params, body, noContent }) => {
    const session = requireRun(deps, params.runId as string);
    const b = await body();
    const requestId = requireString(b, 'requestId') as string;
    if (typeof b.value !== 'boolean' && typeof b.value !== 'string') {
      throw new HttpError(400, 'E_BAD_REQUEST', 'value 应为布尔值或字符串');
    }
    if (!session.reply(requestId, b.value)) {
      throw new HttpError(409, 'E_REQUEST_GONE', '这个请求已经回答过或不存在');
    }
    noContent();
  });

  router.add('POST', '/api/runs/:runId/abort', ({ params, json }) => {
    const session = requireRun(deps, params.runId as string);
    if (!session.ended) session.abort();
    json(202, { ok: true });
  });
}
