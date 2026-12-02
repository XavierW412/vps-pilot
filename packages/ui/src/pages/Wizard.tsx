import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../api.js';
import { Button, Loading, Notice } from '../components/basic.js';
import { OverviewView } from '../components/overview.js';
import { WizardNode } from '../components/WizardNode.js';
import { navigate, toApiError } from '../hooks.js';
import type { WizardAnswer, WizardStep } from '../types.js';

export function Wizard() {
  const [step, setStep] = useState<WizardStep | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const widRef = useRef<string | undefined>();
  const finished = useRef(false);
  const unmounted = useRef(false);

  const start = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const s = await api.wizardStart();
      if (unmounted.current) {
        // 页面已离开：刚建好的会话没人用了，取消掉
        void api.wizardCancel(s.wid).catch(() => undefined);
        return;
      }
      widRef.current = s.wid;
      finished.current = false;
      setStep(s);
    } catch (e) {
      setError(toApiError(e).message);
    } finally {
      setBusy(false);
    }
  };

  // 进入页面即开始一个向导会话
  useEffect(() => {
    void start();
  }, []);

  // 离开页面时取消向导会话（计划已保存的除外）
  useEffect(
    () => () => {
      unmounted.current = true;
      const wid = widRef.current;
      if (wid && !finished.current) void api.wizardCancel(wid).catch(() => undefined);
    },
    [],
  );

  /** 放弃当前会话并重新开始。 */
  const restart = () => {
    const wid = widRef.current;
    if (wid && !finished.current) void api.wizardCancel(wid).catch(() => undefined);
    widRef.current = undefined;
    setStep(undefined);
    void start();
  };

  const answer = async (a: WizardAnswer) => {
    const wid = widRef.current;
    if (!wid) return;
    setBusy(true);
    setError(undefined);
    try {
      const s = await api.wizardAnswer(wid, a);
      if (s.done) finished.current = true;
      setStep(s);
    } catch (e) {
      const err = toApiError(e);
      setError(
        err.status === 404 ? '向导会话已失效（超过 30 分钟无操作），请重新开始。' : err.message,
      );
    } finally {
      setBusy(false);
    }
  };

  if (!step) {
    return error ? (
      <div class="stack">
        <Notice tone="bad">{error}</Notice>
        <Button
          onClick={() => {
            setError(undefined);
            void start();
          }}
        >
          重新开始
        </Button>
      </div>
    ) : (
      <Loading text="正在启动向导…" />
    );
  }

  if (step.done) {
    const planName = step.planName;
    return (
      <div class="stack">
        <h2>计划已保存：{planName}</h2>
        <p class="muted">请确认下面的总览，没问题就开始部署。</p>
        {error && <Notice tone="bad">{error}</Notice>}
        <OverviewView overview={step.overview} />
        <div class="row sticky-actions">
          <Button
            variant="primary"
            disabled={busy || step.overview.blocking}
            onClick={async () => {
              setBusy(true);
              setError(undefined);
              try {
                const { runId } = await api.startRun(planName, 'deploy');
                navigate(`/run/${encodeURIComponent(runId)}`);
              } catch (e) {
                setError(toApiError(e).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            开始部署
          </Button>
          <Button onClick={() => navigate('/')}>稍后再说</Button>
        </div>
        {step.overview.blocking && (
          <p class="muted small">存在错误级冲突或预检失败，处理后才能部署。</p>
        )}
      </div>
    );
  }

  const node = step.node;
  return (
    <div class="stack narrow">
      <div class="row spread">
        <h2>新建部署</h2>
        <span class="muted small">第 {step.progress.asked} 问</span>
      </div>
      {error && (
        <Notice tone="bad">
          {error}{' '}
          <Button small onClick={restart}>
            重新开始
          </Button>
        </Notice>
      )}
      <WizardNode
        key={`${node.id}#${step.progress.asked}`}
        node={node}
        notice={step.notice}
        busy={busy}
        onAnswer={(value) => void answer({ value, nodeId: node.id })}
        onBack={() => void answer({ back: true, nodeId: node.id })}
      />
      {busy && <Loading text="处理中…" />}
    </div>
  );
}
