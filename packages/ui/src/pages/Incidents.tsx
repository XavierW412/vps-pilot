import { useState } from 'preact/hooks';
import { api } from '../api.js';
import { Badge, Button, Card, Drawer, Loading, Notice } from '../components/basic.js';
import { useAsync } from '../hooks.js';
import type { IncidentRow } from '../types.js';
import { categoryName } from '../util.js';

function Preview() {
  const [unresolved, setUnresolved] = useState(true);
  const [shown, setShown] = useState(false);
  const d = useAsync(
    () => (shown ? api.incidentPreview(unresolved) : Promise.resolve(undefined)),
    [shown, unresolved],
  );
  return (
    <Card title="导出预览">
      <p class="muted small">
        错题的上报默认关闭，本页只预览“如果上报会发送什么”，不会上传任何内容。
      </p>
      <div class="row wrap">
        <label class="inline">
          <input
            type="checkbox"
            checked={unresolved}
            onChange={(e) => setUnresolved(e.currentTarget.checked)}
          />{' '}
          只含未解决的
        </label>
        <Button small onClick={() => (shown ? d.reload() : setShown(true))}>
          {shown ? '刷新预览' : '生成预览'}
        </Button>
      </div>
      {shown && d.loading && <Loading />}
      {shown && d.error && <Notice tone="bad">{d.error.message}</Notice>}
      {shown && d.data && <pre class="log">{d.data.summary}</pre>}
    </Card>
  );
}

export function Incidents() {
  const d = useAsync(() => api.incidents(), []);
  const [sel, setSel] = useState<IncidentRow | undefined>();
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <Notice tone="bad">{d.error.message}</Notice>;
  const list = d.data?.incidents ?? [];
  return (
    <div class="stack">
      <h2>错题本</h2>
      <Card>
        {list.length === 0 ? (
          <p class="muted">还没有错题。</p>
        ) : (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>错误码</th>
                  <th>步骤</th>
                  <th>分类</th>
                  <th>状态</th>
                  <th>次数</th>
                </tr>
              </thead>
              <tbody>
                {list.map((i) => (
                  <tr key={i.id}>
                    <td class="mono">
                      <button type="button" class="link-btn" onClick={() => setSel(i)}>
                        {i.errorCode}
                      </button>
                    </td>
                    <td class="mono">{i.step}</td>
                    <td>{categoryName(i.category)}</td>
                    <td>
                      <Badge tone={i.resolved ? 'ok' : 'warn'}>
                        {i.resolved ? '已解决' : '未解决'}
                      </Badge>
                    </td>
                    <td>{i.occurrences}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Preview />
      {sel && (
        <Drawer title={`${sel.errorCode} · ${sel.step}`} onClose={() => setSel(undefined)}>
          <div class="kv">
            <span>分类</span>
            <span>{categoryName(sel.category)}</span>
            <span>状态</span>
            <span>{sel.resolved ? '已解决' : '未解决'}</span>
            <span>出现次数</span>
            <span>{sel.occurrences}</span>
            <span>最近更新</span>
            <span>{sel.updatedAt}</span>
          </div>
          <h4>现象</h4>
          <p class="pre-wrap">{sel.symptom || '（无）'}</p>
          <h4>根因</h4>
          <p class="pre-wrap">{sel.rootCause || '（无）'}</p>
        </Drawer>
      )}
    </div>
  );
}
