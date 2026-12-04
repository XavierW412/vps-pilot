import { useState } from 'preact/hooks';
import { api } from '../api.js';
import { Badge, Button, Card, Dialog, Loading, Notice } from '../components/basic.js';
import { navigate, toApiError, useAsync } from '../hooks.js';
import { hostAuthLabel } from '../state/actions.js';

type ConfirmTarget = { kind: 'zip-full' } | { kind: 'key'; hostId: string } | undefined;

export function ServerInfo(props: { name: string }) {
  const d = useAsync(() => api.serverInfo(props.name), [props.name]);
  const [confirming, setConfirming] = useState<ConfirmTarget>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | undefined>();

  const runDownload = async (fn: () => Promise<void>) => {
    setConfirming(undefined);
    setBusy(true);
    setErr(undefined);
    try {
      await fn();
    } catch (e) {
      setErr(toApiError(e).message);
    } finally {
      setBusy(false);
    }
  };

  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <Notice tone="bad">{d.error.message}</Notice>;
  const data = d.data;
  if (!data) return null;

  const hasSecrets = data.hosts.some((h) => h.hasVaultPrivateKey || Boolean(h.panel));

  return (
    <div class="stack">
      <div class="row spread wrap">
        <h2>服务器信息：{data.planName}</h2>
        <div class="row">
          <Button small onClick={() => navigate(`/plans/${encodeURIComponent(props.name)}`)}>
            返回计划
          </Button>
          <Button
            small
            onClick={() => navigate(`/plans/${encodeURIComponent(props.name)}/outputs`)}
          >
            客户端配置
          </Button>
        </div>
      </div>

      {err && <Notice tone="bad">{err}</Notice>}

      <Card title="打包下载（ZIP）">
        <div class="row wrap">
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void runDownload(() => api.downloadServerZip(props.name, false))}
          >
            下载服务器信息（不含私钥）
          </Button>
          {hasSecrets && (
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => setConfirming({ kind: 'zip-full' })}
            >
              下载完整交付包（含私钥与面板密码）
            </Button>
          )}
        </div>
        <p class="muted small">
          包含 <code>服务器信息.md</code>、<code>ssh_config</code>、<code>known_hosts</code> 与{' '}
          <code>客户端配置/</code>；完整交付包另外包含 SSH 私钥和 3x-ui 面板密码。
        </p>
      </Card>

      {data.hosts.map((h) => (
        <Card
          key={`${h.role}:${h.id}`}
          title={`${h.id}（${h.role}）`}
          actions={
            h.hasVaultPrivateKey ? (
              <Button
                small
                variant="danger"
                disabled={busy}
                onClick={() => setConfirming({ kind: 'key', hostId: h.id })}
              >
                下载私钥
              </Button>
            ) : undefined
          }
        >
          <div class="kv">
            <span>地址</span>
            <span class="mono">{h.address}</span>
            <span>SSH 端口</span>
            <span class="mono">{h.sshPort}</span>
            <span>用户名</span>
            <span class="mono">{h.username}</span>
            <span>认证方式</span>
            <span>{hostAuthLabel(h.auth)}</span>
            <span>主机指纹</span>
            <span class="mono">{h.hostKeyFingerprint ?? '未记录'}</span>
          </div>

          {h.ports.length > 0 && (
            <div class="stack">
              <strong>开放端口及用途</strong>
              <table class="tbl">
                <thead>
                  <tr>
                    <th>协议</th>
                    <th>端口</th>
                    <th>用途</th>
                  </tr>
                </thead>
                <tbody>
                  {h.ports.map((p) => (
                    <tr key={`${p.proto}:${p.port}`}>
                      <td>
                        <Badge tone="neutral">{p.proto}</Badge>
                      </td>
                      <td class="mono">{p.port}</td>
                      <td>{p.purpose}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {h.panel && (
            <div class="stack">
              <strong>3x-ui 面板访问方式（只监听 VPS 本地 127.0.0.1）</strong>
              <div class="kv">
                <span>隧道命令</span>
                <code class="mono">{h.panel.tunnelCommand}</code>
                <span>本地地址</span>
                <code class="mono">{h.panel.localUrl}</code>
                <span>用户名</span>
                <span class="mono">{h.panel.username}</span>
                <span>密码</span>
                <span class="muted small">仅保存在本机密钥库 / 完整交付包中</span>
              </div>
            </div>
          )}
        </Card>
      ))}

      {confirming && (
        <Dialog
          title={
            confirming.kind === 'zip-full'
              ? '确认下载完整交付包（含私钥）'
              : `确认下载私钥：${confirming.hostId}`
          }
          onClose={() => setConfirming(undefined)}
          actions={
            <>
              <Button onClick={() => setConfirming(undefined)}>取消</Button>
              <Button
                variant="danger"
                onClick={() => {
                  if (confirming.kind === 'zip-full') {
                    void runDownload(() => api.downloadServerZip(props.name, true, true));
                  } else {
                    const hostId = confirming.hostId;
                    void runDownload(() => api.downloadPrivateKey(props.name, hostId, true));
                  }
                }}
              >
                确认下载
              </Button>
            </>
          }
        >
          {confirming.kind === 'zip-full'
            ? '完整交付包包含 SSH 私钥与 3x-ui 面板密码，拿到的人可以直接登录服务器。请只保存在受信任的本机目录（权限 0600），不要上传网盘或发到聊天里。'
            : `将下载主机 ${confirming.hostId} 的 SSH 私钥（${confirming.hostId}_ed25519）。请妥善保管并收紧文件权限（Linux / macOS 设为 chmod 600）。`}
        </Dialog>
      )}
    </div>
  );
}
