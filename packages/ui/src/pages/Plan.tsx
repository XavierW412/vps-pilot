import { useState } from 'preact/hooks';
import { api } from '../api.js';
import { Button, Card, Dialog, Loading, Notice } from '../components/basic.js';
import { OverviewView } from '../components/overview.js';
import { navigate, toApiError, useAsync } from '../hooks.js';
import { type PlanAction as Action, planActions } from '../state/actions.js';

/** 计划详情：总览 + 部署 / 续跑 / 还原。 */
export function Plan(props: { name: string }) {
  const d = useAsync(() => api.plan(props.name), [props.name]);
  const [err, setErr] = useState<string | undefined>();
  const [confirming, setConfirming] = useState<Action | undefined>();
  const [busy, setBusy] = useState(false);

  const start = async (action: Action) => {
    setConfirming(undefined);
    setBusy(true);
    setErr(undefined);
    try {
      const { runId } = await api.startRun(props.name, action);
      navigate(`/run/${encodeURIComponent(runId)}`);
    } catch (e) {
      setErr(toApiError(e).message);
    } finally {
      setBusy(false);
    }
  };

  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <Notice tone="bad">{d.error.message}</Notice>;
  if (!d.data) return null;
  const actions = planActions(d.data.status, d.data.stateCorrupt);
  const conf = actions.find((a) => a.action === confirming);
  return (
    <div class="stack">
      <div class="row spread">
        <h2>计划：{props.name}</h2>
        <div class="row">
          <Button
            small
            onClick={() => navigate(`/plans/${encodeURIComponent(props.name)}/server-info`)}
          >
            服务器信息
          </Button>
          <Button
            small
            onClick={() => navigate(`/plans/${encodeURIComponent(props.name)}/outputs`)}
          >
            客户端配置
          </Button>
        </div>
      </div>
      {d.data.stateCorrupt && (
        <Notice tone="bad">
          {d.data.stateError ??
            '部署状态文件（state.json）已损坏，无法读取。可点击下方“还原服务器”清理损坏状态并撤销本工具改动。'}
        </Notice>
      )}
      {err && <Notice tone="bad">{err}</Notice>}
      <OverviewView overview={d.data.overview} />
      <Card title="操作">
        <div class="row wrap">
          {actions.map((a) => (
            <Button
              key={a.action}
              variant={
                a.action === 'deploy' ? 'primary' : a.action === 'reset' ? 'danger' : 'ghost'
              }
              // 注意：GET /api/plans/:name 调用 buildOverview 时没有传 conflicts / preflightFailures，
              // overview.blocking 恒为 false；真正的门控在运行开始时的后端预检（run_end 带原因）。
              // 还原本来就不受它限制。
              disabled={busy || (a.action !== 'reset' && d.data?.overview.blocking)}
              onClick={() => (a.confirm ? setConfirming(a.action) : void start(a.action))}
            >
              {a.label}
            </Button>
          ))}
        </div>
        {d.data.overview.blocking && (
          <p class="muted small">存在错误级冲突或预检失败，处理后才能部署。</p>
        )}
      </Card>
      {conf && (
        <Dialog
          title={conf.label}
          onClose={() => setConfirming(undefined)}
          actions={
            <>
              <Button onClick={() => setConfirming(undefined)}>取消</Button>
              <Button variant="danger" onClick={() => void start(conf.action)}>
                确定
              </Button>
            </>
          }
        >
          {conf.confirm}
        </Dialog>
      )}
    </div>
  );
}
