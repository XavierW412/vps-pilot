import { useState } from 'preact/hooks';
import { type StepState, statusLabel } from '../state/run.js';
import { Badge, type Tone } from './basic.js';

export function statusIcon(status: string): string {
  switch (status) {
    case 'running':
      return '◔';
    case 'ok':
      return '✓';
    case 'satisfied':
    case 'not_applicable':
    case 'skipped':
      return '↷';
    case 'failed':
      return '✗';
    default:
      return '•';
  }
}

export function statusTone(status: string): Tone {
  switch (status) {
    case 'ok':
    case 'satisfied':
      return 'ok';
    case 'failed':
      return 'bad';
    case 'running':
      return 'info';
    default:
      return 'neutral';
  }
}

export function LogView(props: { lines: string[] }) {
  if (props.lines.length === 0) return <div class="muted small">（暂无日志）</div>;
  return <pre class="log">{props.lines.join('\n')}</pre>;
}

export function StepList(props: { steps: StepState[] }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  return (
    <ol class="steps">
      {props.steps.map((s) => {
        const expanded = open[s.key] ?? s.status === 'failed';
        return (
          <li key={s.key} class={`step step-${s.status}`}>
            <button
              type="button"
              class="step-head"
              aria-expanded={expanded}
              onClick={() => setOpen({ ...open, [s.key]: !expanded })}
            >
              <span class={`step-icon tone-${statusTone(s.status)}`} aria-hidden="true">
                {statusIcon(s.status)}
              </span>
              <span class="step-title">{s.title}</span>
              {s.attempts > 1 && <Badge tone="warn">第 {s.attempts} 次</Badge>}
              <Badge tone={statusTone(s.status)}>{statusLabel(s.status)}</Badge>
            </button>
            {s.message && s.status === 'failed' && (
              <div class="step-msg">
                {s.code ? `[${s.code}] ` : ''}
                {s.message}
              </div>
            )}
            {s.warnings.map((w) => (
              <div key={w} class="step-warn">
                ⚠ {w}
              </div>
            ))}
            {expanded && <LogView lines={s.log} />}
          </li>
        );
      })}
    </ol>
  );
}
