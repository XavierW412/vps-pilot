import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useRef } from 'preact/hooks';

export function Button(
  props: {
    variant?: 'primary' | 'danger' | 'ghost';
    small?: boolean;
  } & JSX.ButtonHTMLAttributes<HTMLButtonElement>,
) {
  const { variant = 'ghost', small, class: cls, children, ...rest } = props;
  return (
    <button
      type="button"
      {...rest}
      class={`btn btn-${variant}${small ? ' btn-sm' : ''}${cls ? ` ${cls}` : ''}`}
    >
      {children}
    </button>
  );
}

export function Card(props: {
  title?: ComponentChildren;
  actions?: ComponentChildren;
  children?: ComponentChildren;
  class?: string;
}) {
  return (
    <section class={`card${props.class ? ` ${props.class}` : ''}`}>
      {(props.title || props.actions) && (
        <header class="card-head">
          <h3>{props.title}</h3>
          <div class="card-actions">{props.actions}</div>
        </header>
      )}
      {props.children}
    </section>
  );
}

export type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'info';

export function Badge(props: { tone?: Tone; children: ComponentChildren }) {
  return <span class={`badge badge-${props.tone ?? 'neutral'}`}>{props.children}</span>;
}

export function Notice(props: {
  tone?: 'info' | 'warn' | 'bad' | 'ok';
  children: ComponentChildren;
}) {
  return (
    <div
      class={`notice notice-${props.tone ?? 'info'}`}
      role={props.tone === 'bad' ? 'alert' : 'status'}
    >
      {props.children}
    </div>
  );
}

export function Spinner() {
  return <span class="spinner" role="img" aria-label="加载中" />;
}

export function Loading(props: { text?: string }) {
  return (
    <div class="loading">
      <Spinner /> {props.text ?? '加载中…'}
    </div>
  );
}

/** 模态弹窗：基于 <dialog>，Esc 触发 onClose（没有 onClose 时不可关闭）。 */
export function Dialog(props: {
  title: string;
  children: ComponentChildren;
  actions: ComponentChildren;
  onClose?: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal?.();
    if (d && !d.showModal) d.setAttribute('open', '');
  }, []);
  return (
    <dialog
      ref={ref}
      class="dialog"
      onCancel={(e) => {
        e.preventDefault();
        props.onClose?.();
      }}
      onClose={() => {
        // 不可关闭的弹窗：被意外关闭（如浏览器行为）时重新打开
        if (!props.onClose && ref.current && !ref.current.open) ref.current.showModal?.();
      }}
    >
      <h3>{props.title}</h3>
      <div class="dialog-body">{props.children}</div>
      <div class="dialog-actions">{props.actions}</div>
    </dialog>
  );
}

/** 右侧抽屉。 */
export function Drawer(props: { title: string; onClose: () => void; children: ComponentChildren }) {
  return (
    <div class="drawer-wrap">
      <button type="button" class="drawer-backdrop" aria-label="关闭" onClick={props.onClose} />
      <aside class="drawer">
        <header class="card-head">
          <h3>{props.title}</h3>
          <Button small onClick={props.onClose}>
            关闭
          </Button>
        </header>
        {props.children}
      </aside>
    </div>
  );
}

export function Field(props: { label: string; hint?: string; children: ComponentChildren }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: 输入控件作为 children 嵌套在 label 内
    <label class="field">
      <span class="field-label">{props.label}</span>
      {props.children}
      {props.hint && <span class="field-hint">{props.hint}</span>}
    </label>
  );
}
