import { useRef, useState } from 'preact/hooks';
import { api } from '../api.js';
import { Badge, Button, Card, Loading, Notice } from '../components/basic.js';
import { navigate, useAsync } from '../hooks.js';
import type { OutputEntry } from '../types.js';
import { formatSize, isSafeSvg, protocolName } from '../util.js';

function EntryCard(props: { entry: OutputEntry }) {
  const { entry } = props;
  const [copied, setCopied] = useState<'ok' | 'fail' | undefined>();
  const areaRef = useRef<HTMLTextAreaElement>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(entry.shareLink);
      setCopied('ok');
    } catch {
      // 剪贴板不可用（例如非安全上下文）：选中文本让用户手动复制
      areaRef.current?.focus();
      areaRef.current?.select();
      setCopied('fail');
    }
  };

  return (
    <div class="entry">
      <div class="row spread">
        <strong>{entry.name}</strong>
        <span class="row">
          <Badge tone="info">{protocolName(entry.kind)}</Badge>
          {entry.backup && <Badge tone="warn">备用</Badge>}
        </span>
      </div>
      <div class="entry-body">
        {isSafeSvg(entry.qrSvg) ? (
          <img
            class="qr"
            alt={`${entry.name} 的二维码`}
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(entry.qrSvg)}`}
          />
        ) : (
          <div class="qr qr-missing muted small">二维码不可用</div>
        )}
        <div class="entry-link">
          <textarea
            ref={areaRef}
            class="mono link-area"
            readOnly
            rows={4}
            value={entry.shareLink}
            onFocus={(e) => e.currentTarget.select()}
          />
          <div class="row">
            <Button small variant="primary" onClick={() => void copy()}>
              复制链接
            </Button>
            {copied === 'ok' && <span class="ok-text">已复制</span>}
            {copied === 'fail' && (
              <span class="muted small">无法自动复制，已选中，请按 Ctrl/Cmd+C</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function Outputs(props: { name: string }) {
  const d = useAsync(() => api.outputs(props.name), [props.name]);
  if (d.loading && !d.data) return <Loading />;
  if (d.error) {
    return (
      <div class="stack">
        <Notice tone={d.error.code === 'E_NO_OUTPUTS' ? 'info' : 'bad'}>
          {d.error.code === 'E_NO_OUTPUTS'
            ? '这个计划还没有客户端配置，部署成功后才会生成。'
            : d.error.message}
        </Notice>
        <Button onClick={() => navigate('/')}>返回首页</Button>
      </div>
    );
  }
  const data = d.data;
  if (!data) return null;
  return (
    <div class="stack">
      <div class="row spread">
        <h2>客户端配置：{props.name}</h2>
        <div class="row">
          <Button
            small
            onClick={() => navigate(`/plans/${encodeURIComponent(props.name)}/server-info`)}
          >
            服务器信息
          </Button>
          <Button small onClick={() => navigate(`/plans/${encodeURIComponent(props.name)}`)}>
            查看计划
          </Button>
        </div>
      </div>
      <Notice tone="warn">分享链接包含节点的连接信息，请只发给自己的设备，不要公开。</Notice>
      {data.exits.map((x) => (
        <Card key={x.id} title={`出口：${x.name}`}>
          <div class="stack">
            {x.entries.map((e) => (
              <EntryCard key={e.name} entry={e} />
            ))}
          </div>
        </Card>
      ))}
      {data.files.length > 0 && (
        <Card title="配置文件下载">
          <ul class="plain">
            {data.files.map((f) => (
              <li key={f.name}>
                <a href={api.outputFileUrl(props.name, f.name)} download={f.name}>
                  {f.name}
                </a>{' '}
                <span class="muted small">{formatSize(f.size)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {data.compat && data.compat.length > 0 && (
        <Card title="客户端最低版本要求">
          <table class="tbl">
            <thead>
              <tr>
                <th>协议 / 特性</th>
                <th>Mihomo（Verge 等）</th>
                <th>sing-box</th>
                <th>Shadowrocket</th>
                <th>v2rayN / v2rayNG</th>
              </tr>
            </thead>
            <tbody>
              {data.compat.map((row) => (
                <tr key={row.feature}>
                  <td>{row.feature}</td>
                  <td>{row.mihomo}</td>
                  <td>{row.singBox}</td>
                  <td>{row.shadowrocket}</td>
                  <td>{row.v2ray}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
