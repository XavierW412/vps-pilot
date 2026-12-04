import { api } from '../api.js';
import { Badge, Button, Card, Loading, Notice, type Tone } from '../components/basic.js';
import { navigate, useAsync } from '../hooks.js';
import { planStatusName, topologyName } from '../util.js';

function statusTone(s: string): Tone {
  if (s === 'deployed') return 'ok';
  if (s === 'failed') return 'bad';
  if (s === 'running') return 'info';
  return 'neutral';
}

export function Home() {
  const st = useAsync(() => api.state(), []);
  if (st.loading && !st.data) return <Loading />;
  if (st.error) return <Notice tone="bad">{st.error.message}</Notice>;
  const s = st.data;
  if (!s) return null;
  return (
    <div class="stack">
      {s.activeRun && (
        <div class="banner">
          正在部署 <strong>{s.activeRun.plan}</strong>
          <Button
            variant="primary"
            small
            onClick={() => navigate(`/run/${encodeURIComponent(s.activeRun?.runId ?? '')}`)}
          >
            查看
          </Button>
        </div>
      )}

      <div class="row spread">
        <h2>部署计划</h2>
        <Button variant="primary" onClick={() => navigate('/wizard')}>
          新建部署
        </Button>
      </div>

      {s.plans.length === 0 ? (
        <Card>
          <p class="muted">还没有部署计划。点“新建部署”，按提示选择方案并填写主机信息。</p>
        </Card>
      ) : (
        <div class="grid-cards">
          {s.plans.map((p) => (
            <Card
              key={p.name}
              title={p.name}
              actions={
                p.stateCorrupt && p.status !== 'running' ? (
                  <Badge tone="bad">状态损坏</Badge>
                ) : (
                  <Badge tone={statusTone(p.status)}>{planStatusName(p.status)}</Badge>
                )
              }
            >
              {p.stateCorrupt && (
                <p class="small tone-bad">
                  部署记录（state.json）已损坏，请进入详情页还原服务器以清理损坏状态。
                </p>
              )}
              <div class="kv">
                <span>拓扑</span>
                <span>{topologyName(p.topology)}</span>
                <span>方案</span>
                <span class="mono">{p.scheme}</span>
                <span>可选配置</span>
                <span>
                  {[
                    p.features.cdn && 'Cloudflare CDN 备用入口',
                    p.features.relayOwnNode && '中转机自带节点',
                  ]
                    .filter(Boolean)
                    .join('、') || '无'}
                </span>
                <span>主机</span>
                <span class="mono">
                  {Object.entries(p.hosts)
                    .map(([r, h]) => `${r}: ${h}`)
                    .join('，')}
                </span>
              </div>
              <div class="row">
                <Button small onClick={() => navigate(`/plans/${encodeURIComponent(p.name)}`)}>
                  详情
                </Button>
                <Button
                  small
                  onClick={() => navigate(`/plans/${encodeURIComponent(p.name)}/server-info`)}
                >
                  服务器信息
                </Button>
                {p.status === 'deployed' && (
                  <Button
                    small
                    onClick={() => navigate(`/plans/${encodeURIComponent(p.name)}/outputs`)}
                  >
                    客户端配置
                  </Button>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}

      <div class="row spread">
        <h2>主机</h2>
        <Button small onClick={() => navigate('/hosts')}>
          管理主机
        </Button>
      </div>
      {s.hosts.length === 0 ? (
        <p class="muted">还没有主机。</p>
      ) : (
        <ul class="chips">
          {s.hosts.map((h) => (
            <li key={h.id} class="chip">
              <strong>{h.id}</strong> <span class="mono muted">{h.address}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
