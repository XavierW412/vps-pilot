import type { Overview } from '../types.js';
import { formatDuration, protocolName } from '../util.js';
import { Badge, Card, Notice } from './basic.js';

export function OverviewView(props: { overview: Overview }) {
  const o = props.overview;
  return (
    <div class="stack">
      {o.preflightFailures.length > 0 && (
        <Notice tone="bad">
          <strong>预检失败的主机（无法确认现状，不能执行）：</strong>
          <ul>
            {o.preflightFailures.map((f) => (
              <li key={`${f.role}/${f.step}`}>
                {f.role}（{f.step}）：{f.message}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {o.conflicts.length > 0 && (
        <Card title="与机器现状的冲突">
          <ul class="plain">
            {o.conflicts.map((c) => (
              <li key={`${c.hostId}/${c.role}/${c.code}/${c.message}`}>
                <Badge tone={c.severity === 'error' ? 'bad' : 'warn'}>
                  {c.severity === 'error' ? '错误' : '警告'}
                </Badge>{' '}
                {c.hostId}（{c.role}）：{c.message}
                {c.suggestion && <div class="muted small">建议：{c.suggestion}</div>}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title="入口（按你的选择自动添加）">
        {o.entries.length === 0 ? (
          <div class="muted">无</div>
        ) : (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>协议</th>
                  <th>连接地址</th>
                  <th>端口</th>
                </tr>
              </thead>
              <tbody>
                {o.entries.map((e) => (
                  <tr key={e.id}>
                    <td>{e.label}</td>
                    <td>
                      {protocolName(e.protocol)}{' '}
                      <span class="muted">{e.transport.toUpperCase()}</span>
                    </td>
                    <td class="mono">{e.connectAddress || e.connectRole}</td>
                    <td class="mono">{e.port || '未定'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {o.openPorts.length > 0 && (
        <Card title="需要在云厂商安全组放行的端口">
          <ul class="plain">
            {o.openPorts.map((p) => {
              const cf = new Set(p.cloudflareOnly);
              return (
                <li key={`${p.hostId}/${p.role}`}>
                  <strong>
                    {p.hostId}（{p.role}）
                  </strong>{' '}
                  <span class="mono muted">{p.address}</span>
                  <div class="mono">
                    TCP {p.tcp.join(', ')}
                    {p.cloudflareOnly.length > 0 && (
                      <span class="muted">
                        {' '}
                        （{p.tcp.filter((x) => cf.has(x)).join(', ')} 只需对 Cloudflare 开放）
                      </span>
                    )}
                  </div>
                  {p.udp.length > 0 && <div class="mono">UDP {p.udp.join(', ')}</div>}
                  {p.udpRanges && p.udpRanges.length > 0 && (
                    <div class="mono">UDP 端口跳跃段 {p.udpRanges.join(', ')}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      {o.userActions.length > 0 && (
        <Card title="需要你做的事">
          <ul>
            {o.userActions.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
        </Card>
      )}

      <Card title={`部署步骤（预计总耗时 ${formatDuration(o.estimateSec)}）`}>
        {o.hosts.map((h) => (
          <details key={`${h.hostId}/${h.role}`} class="host-steps">
            <summary>
              <strong>
                {h.hostId}（{h.role}）
              </strong>{' '}
              <span class="muted">
                {h.address} · {h.systemState === 'existing' ? '不重装（先备份）' : '刚重装'} · 约{' '}
                {formatDuration(h.estimateSec)}
              </span>
            </summary>
            <ol>
              {h.steps.map((s) => (
                <li key={s.key}>
                  {s.title}
                  {s.maybe && <span class="muted">（视现状而定）</span>}
                  {s.protected && <Badge tone="warn">自动回滚保护</Badge>}
                </li>
              ))}
            </ol>
          </details>
        ))}
      </Card>
    </div>
  );
}
