import { useState } from 'preact/hooks';
import type { HostSummary, NodeView } from '../types.js';
import { Button, Notice } from './basic.js';
import { HostForm } from './HostForm.js';

interface Props {
  node: NodeView;
  notice?: string;
  busy?: boolean;
  onAnswer: (value: string | boolean) => void;
  onBack?: () => void;
}

function firstEnabled(node: Extract<NodeView, { kind: 'select' }>): string {
  if (node.initial && node.options.some((o) => o.value === node.initial && !o.disabled)) {
    return node.initial;
  }
  return node.options.find((o) => !o.disabled)?.value ?? '';
}

/** 渲染向导的一个节点。外层用 key 区分不同的提问，使内部状态随之重置。 */
export function WizardNode(props: Props) {
  const { node } = props;
  const [choice, setChoice] = useState<string>(() => {
    if (node.kind === 'select') return firstEnabled(node);
    if (node.kind === 'hostPick') return node.hosts[0]?.id ?? '';
    return '';
  });
  const [text, setText] = useState(node.kind === 'text' ? (node.initial ?? '') : '');
  const [yes, setYes] = useState(node.kind === 'confirm' ? (node.initial ?? true) : true);
  const [extraHosts, setExtraHosts] = useState<HostSummary[]>([]);
  const [adding, setAdding] = useState(false);

  const submit = () => {
    if (node.kind === 'select' || node.kind === 'hostPick') {
      if (choice) props.onAnswer(choice);
    } else if (node.kind === 'text') {
      props.onAnswer(text);
    } else {
      props.onAnswer(yes);
    }
  };

  return (
    <form
      class="card wizard-node"
      onSubmit={(e) => {
        e.preventDefault();
        if (e.target !== e.currentTarget) return;
        submit();
      }}
    >
      {props.notice && <Notice tone="warn">{props.notice}</Notice>}
      <h3 class="question">{node.question}</h3>

      {node.kind === 'select' && (
        <div class="options" role="radiogroup">
          {node.options.map((o) => (
            <label
              key={o.value}
              class={`option${o.disabled ? ' disabled' : ''}${choice === o.value ? ' selected' : ''}`}
            >
              <input
                type="radio"
                name={node.id}
                value={o.value}
                checked={choice === o.value}
                disabled={!!o.disabled}
                onChange={() => setChoice(o.value)}
              />
              <span>
                <span class="option-label">{o.label}</span>
                {o.hint && <span class="option-hint">{o.hint}</span>}
                {o.disabled && <span class="option-disabled">不可选：{o.disabled}</span>}
              </span>
            </label>
          ))}
        </div>
      )}

      {node.kind === 'text' && (
        <input
          class="text-input"
          type={node.secret ? 'password' : 'text'}
          autocomplete={node.secret ? 'new-password' : 'off'}
          value={text}
          onInput={(e) => setText(e.currentTarget.value)}
          autofocus
        />
      )}

      {node.kind === 'confirm' && (
        <div class="options" role="radiogroup">
          {[true, false].map((v) => (
            <label key={String(v)} class={`option${yes === v ? ' selected' : ''}`}>
              <input type="radio" name={node.id} checked={yes === v} onChange={() => setYes(v)} />
              <span class="option-label">{v ? '是' : '否'}</span>
            </label>
          ))}
        </div>
      )}

      {node.kind === 'hostPick' && (
        <>
          <div class="options" role="radiogroup">
            {[
              ...node.hosts,
              ...extraHosts.map((h) => ({ id: h.id, address: h.address, hint: '刚添加' })),
            ].map((h) => (
              <label key={h.id} class={`option${choice === h.id ? ' selected' : ''}`}>
                <input
                  type="radio"
                  name={node.id}
                  checked={choice === h.id}
                  onChange={() => setChoice(h.id)}
                />
                <span>
                  <span class="option-label">
                    {h.id} <span class="mono muted">{h.address}</span>
                  </span>
                  {h.hint && <span class="option-hint">{h.hint}</span>}
                </span>
              </label>
            ))}
            {node.hosts.length === 0 && extraHosts.length === 0 && (
              <div class="muted">还没有主机，请先添加。</div>
            )}
          </div>
          {adding ? (
            <div class="subcard">
              <HostForm
                onAdded={(h) => {
                  setExtraHosts((l) => [...l, h]);
                  setChoice(h.id);
                  setAdding(false);
                }}
                onCancel={() => setAdding(false)}
              />
            </div>
          ) : (
            <Button small onClick={() => setAdding(true)}>
              + 添加主机
            </Button>
          )}
        </>
      )}

      <div class="row">
        {node.canBack && props.onBack && (
          <Button onClick={props.onBack} disabled={props.busy}>
            返回上一步
          </Button>
        )}
        <Button variant="primary" type="submit" disabled={props.busy || adding}>
          下一步
        </Button>
      </div>
    </form>
  );
}
