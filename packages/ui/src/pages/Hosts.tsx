import { useState } from 'preact/hooks';
import { api } from '../api.js';
import { Button, Card, Dialog, Loading, Notice } from '../components/basic.js';
import { HostForm } from '../components/HostForm.js';
import { toApiError, useAsync } from '../hooks.js';
import { attemptRemoveHost, hostAuthLabel } from '../state/actions.js';

export function Hosts() {
  const st = useAsync(() => api.state(), []);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  const [keyConfirm, setKeyConfirm] = useState<string | undefined>();

  const remove = async (id: string, confirm = false) => {
    setRemoving(undefined);
    setKeyConfirm(undefined);
    setError(undefined);
    const r = await attemptRemoveHost((i, c) => api.removeHost(i, c), id, confirm, toApiError);
    if (r.status === 'removed') st.reload();
    // vault-key 主机：私钥是唯一凭据，二次确认后才删
    else if (r.status === 'needConfirm') setKeyConfirm(id);
    // 后端拒绝（例如被运行中的部署使用）时显示原因
    else setError(r.message);
  };

  if (st.loading && !st.data) return <Loading />;
  if (st.error) return <Notice tone="bad">{st.error.message}</Notice>;
  const hosts = st.data?.hosts ?? [];
  return (
    <div class="stack">
      <div class="row spread">
        <h2>主机</h2>
        {!adding && (
          <Button variant="primary" onClick={() => setAdding(true)}>
            添加主机
          </Button>
        )}
      </div>
      {error && <Notice tone="bad">{error}</Notice>}
      {adding && (
        <Card title="添加主机">
          <HostForm
            onAdded={() => {
              setAdding(false);
              st.reload();
            }}
            onCancel={() => setAdding(false)}
          />
        </Card>
      )}
      <Card>
        {hosts.length === 0 ? (
          <p class="muted">还没有主机。</p>
        ) : (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>地址</th>
                  <th>端口</th>
                  <th>用户</th>
                  <th>认证</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {hosts.map((h) => (
                  <tr key={h.id}>
                    <td>
                      <strong>{h.id}</strong>
                      {h.provider && <div class="muted small">{h.provider}</div>}
                    </td>
                    <td class="mono">{h.address}</td>
                    <td class="mono">{h.port}</td>
                    <td>{h.username}</td>
                    <td>{hostAuthLabel(h.auth)}</td>
                    <td>
                      <Button small variant="danger" onClick={() => setRemoving(h.id)}>
                        删除
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {removing && (
        <Dialog
          title="删除主机"
          onClose={() => setRemoving(undefined)}
          actions={
            <>
              <Button onClick={() => setRemoving(undefined)}>取消</Button>
              <Button variant="danger" onClick={() => void remove(removing)}>
                删除
              </Button>
            </>
          }
        >
          确定删除主机 <strong>{removing}</strong> 吗？它保存在本机的凭据也会一并删除（不会动 VPS
          本身）。
        </Dialog>
      )}
      {keyConfirm && (
        <Dialog
          title="删除本工具管理的密钥"
          onClose={() => setKeyConfirm(undefined)}
          actions={
            <>
              <Button onClick={() => setKeyConfirm(undefined)}>取消</Button>
              <Button variant="danger" onClick={() => void remove(keyConfirm, true)}>
                仍然删除
              </Button>
            </>
          }
        >
          主机 <strong>{keyConfirm}</strong>{' '}
          使用本工具管理的私钥登录，这把私钥是登录它的唯一凭据；如果已经关闭了密码登录，删除后将无法再登录。
          建议先在命令行运行 <code>vps-pilot host export-key {keyConfirm}</code>{' '}
          导出私钥再删除。确定仍然删除吗？
        </Dialog>
      )}
    </div>
  );
}
