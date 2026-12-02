import { useEffect, useMemo, useState } from 'preact/hooks';
import { api } from '../api.js';
import { Badge, Button, Card, Dialog, Notice } from '../components/basic.js';
import { StepList } from '../components/steps.js';
import { navigate, toApiError } from '../hooks.js';
import { openRunStream } from '../sse.js';
import {
  answerRequest,
  GLOBAL_LANE,
  type Lane,
  type PendingRequest,
  RunStore,
  resultTitle,
} from '../state/run.js';
import { describeRunEvent } from '../util.js';

function AgentBlock(props: { lane: Lane }) {
  const [open, setOpen] = useState(false);
  if (props.lane.agent.length === 0) return null;
  return (
    <details class="agent" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>排错 agent 的记录（{props.lane.agent.length} 条）</summary>
      <ul class="plain">
        {props.lane.agent.map((a, i) => (
          <li key={i}>
            <Badge>{a.kind}</Badge> <span class="agent-detail">{a.detail}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function LaneView(props: { lane: Lane; title: string }) {
  const { lane } = props;
  return (
    <Card title={props.title} class="lane">
      {lane.notices.map((n, i) => (
        <div key={i} class={`lane-notice ${n.level}`}>
          {n.level === 'warn' ? '⚠ ' : ''}
          {n.message}
        </div>
      ))}
      <StepList steps={lane.steps} />
      {lane.steps.length === 0 && <div class="muted small">等待开始…</div>}
      <AgentBlock lane={lane} />
    </Card>
  );
}

function RequestDialog(props: {
  req: PendingRequest;
  onReply: (value: boolean | string) => void;
  busy: boolean;
}) {
  const [text, setText] = useState('');
  const { req } = props;
  if (req.kind === 'confirm') {
    return (
      <Dialog
        title="需要你确认"
        actions={
          <>
            <Button disabled={props.busy} onClick={() => props.onReply(false)}>
              否
            </Button>
            <Button variant="primary" disabled={props.busy} onClick={() => props.onReply(true)}>
              是
            </Button>
          </>
        }
      >
        <p class="pre-wrap">{req.message}</p>
      </Dialog>
    );
  }
  return (
    <Dialog
      title="需要你回答"
      actions={
        <Button variant="primary" disabled={props.busy} onClick={() => props.onReply(text)}>
          提交
        </Button>
      }
    >
      <p class="pre-wrap">{req.question}</p>
      <input
        class="text-input"
        type={req.secret ? 'password' : 'text'}
        autocomplete={req.secret ? 'off' : undefined}
        value={text}
        onInput={(e) => setText(e.currentTarget.value)}
        autofocus
      />
    </Dialog>
  );
}

export function Run(props: { runId: string }) {
  const store = useMemo(() => new RunStore(), []);
  const [state, setState] = useState(store.state);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [confirmAbort, setConfirmAbort] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [gone, setGone] = useState<string | undefined>();
  const [history, setHistory] = useState<string[] | undefined>();

  useEffect(() => {
    const unsub = store.subscribe(setState);
    const stream = openRunStream(api.eventsUrl(props.runId), {
      // 事件带 seq：重连后的重复事件由 reducer 丢弃，不需要清空状态
      onOpen: () => setConnected(true),
      onEvent: (ev) => store.push(ev),
      onDisconnect: () => setConnected(false),
      // 连接被彻底关闭：看看这个运行还在不在，不在就别再重连了
      onClosed: async () => {
        try {
          const st = await api.state();
          return st.activeRun?.runId === props.runId;
        } catch (e) {
          const err = toApiError(e);
          if (err.code === 'E_UNAUTHORIZED') {
            setGone('会话已失效，请重新运行 vps-pilot ui');
            return false;
          }
          return true; // 网络问题：继续退避重试
        }
      },
      onGiveUp: () => {
        setGone((g) => g ?? '该运行已结束或不存在');
        setConnected(false);
        api.runLog(props.runId).then(
          (r) => setHistory(r.events.map(describeRunEvent)),
          () => setHistory([]), // 404 等：只显示提示
        );
      },
    });
    return () => {
      stream.close();
      unsub();
    };
  }, [store, props.runId]);

  const reply = async (requestId: string, value: boolean | string) => {
    setBusy(true);
    setError(undefined);
    const msg = await answerRequest(
      store,
      () => api.reply(props.runId, requestId, value),
      requestId,
      toApiError,
    );
    if (msg) setError(msg);
    setBusy(false);
  };

  const abort = async () => {
    setConfirmAbort(false);
    setError(undefined);
    try {
      await api.abort(props.runId);
      setAborting(true);
    } catch (e) {
      setError(toApiError(e).message);
    }
  };

  const result = state.result;
  const running = !result && !gone;
  const lanes = state.roles.map((r) => state.lanes[r]).filter((l): l is Lane => !!l);
  const multi = lanes.length > 1;
  const pending = gone ? undefined : state.pending[0];

  return (
    <div class="stack">
      <div class="row spread">
        <h2>
          {state.mode === 'reset' ? '还原进度' : '部署进度'}
          {state.plan ? `：${state.plan}` : ''}{' '}
          {running && (
            <Badge tone={connected ? 'info' : 'warn'}>{connected ? '进行中' : '重新连接中…'}</Badge>
          )}
        </h2>
        {running && (
          <Button variant="danger" small disabled={aborting} onClick={() => setConfirmAbort(true)}>
            {aborting ? '正在中止…' : '中止'}
          </Button>
        )}
      </div>

      {error && <Notice tone="bad">{error}</Notice>}
      {gone && !result && (
        <Notice tone="warn">
          {gone}
          {history && history.length > 0 && <pre class="log">{history.join('\n')}</pre>}
        </Notice>
      )}
      {state.notices.map((n, i) => (
        <Notice key={i} tone={n.level === 'warn' ? 'warn' : 'info'}>
          {n.message}
        </Notice>
      ))}

      {result && (
        <Card
          title={resultTitle(result.mode ?? state.mode, result.ok)}
          class={result.ok ? 'result-ok' : 'result-bad'}
        >
          {result.message && <p class="pre-wrap">{result.message}</p>}
          {!result.ok && result.failedStep && (
            <p>
              失败位置：
              <strong>
                {result.failedRole ? `${result.failedRole} / ` : ''}
                {result.failedStep}
              </strong>
            </p>
          )}
          {result.userAction && (
            <Notice tone="warn">
              <strong>需要你做的事：</strong>
              <div class="pre-wrap">{result.userAction}</div>
            </Notice>
          )}
          {result.recoveries.length > 0 && (
            <div>
              <h4>排错结论</h4>
              <ul class="plain">
                {result.recoveries.map((r) => (
                  <li key={`${r.role}/${r.step}`}>
                    <Badge tone={r.verdict === 'fixed' ? 'ok' : 'warn'}>{r.verdict}</Badge>{' '}
                    <strong>
                      {r.role ? `${r.role} / ` : ''}
                      {r.step}
                    </strong>
                    {r.inherited && <span class="muted">（沿用此前的结论）</span>}
                    <div class="pre-wrap">{r.summary}</div>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div class="row">
            {result.outputsReady && state.plan && (
              <Button
                variant="primary"
                onClick={() => navigate(`/plans/${encodeURIComponent(state.plan ?? '')}/outputs`)}
              >
                查看客户端配置
              </Button>
            )}
            <Button onClick={() => navigate('/')}>返回首页</Button>
            {!result.ok && state.plan && (
              <Button onClick={() => navigate(`/plans/${encodeURIComponent(state.plan ?? '')}`)}>
                查看计划
              </Button>
            )}
          </div>
        </Card>
      )}

      <div class={`lanes${multi ? ' multi' : ''}`}>
        {lanes.map((l) => (
          <LaneView
            key={l.role}
            lane={l}
            title={l.role === GLOBAL_LANE ? '步骤' : `角色：${l.role}`}
          />
        ))}
        {lanes.length === 0 && <p class="muted">等待运行开始…</p>}
      </div>

      {pending && (
        <RequestDialog
          key={pending.requestId}
          req={pending}
          busy={busy}
          onReply={(v) => void reply(pending.requestId, v)}
        />
      )}
      {confirmAbort && (
        <Dialog
          title="中止部署"
          onClose={() => setConfirmAbort(false)}
          actions={
            <>
              <Button onClick={() => setConfirmAbort(false)}>继续部署</Button>
              <Button variant="danger" onClick={() => void abort()}>
                中止
              </Button>
            </>
          }
        >
          中止后当前步骤会被打断，已完成的步骤保留，之后可以“续跑”。确定中止吗？
        </Dialog>
      )}
    </div>
  );
}
