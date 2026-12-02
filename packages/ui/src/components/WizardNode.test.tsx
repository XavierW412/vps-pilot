// @vitest-environment happy-dom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setFetch } from '../api.js';
import type { NodeView } from '../types.js';
import { WizardNode } from './WizardNode.js';

const root = document.createElement('div');
document.body.appendChild(root);
afterEach(() => {
  render(null, root);
  setFetch(undefined);
});

const select: NodeView = {
  id: 't',
  kind: 'select',
  question: '选拓扑',
  canBack: true,
  initial: 'relay',
  options: [
    { value: 'single', label: '单机', hint: '一台' },
    { value: 'relay', label: '中转' },
    { value: 'multi', label: '多落地', disabled: '暂未支持' },
  ],
};

describe('WizardNode', () => {
  it('select：显示 hint 与 disabled 原因，默认选中 initial，提交返回其值', async () => {
    const onAnswer = vi.fn();
    await act(() => render(<WizardNode node={select} onAnswer={onAnswer} />, root));
    expect(root.textContent).toContain('选拓扑');
    expect(root.textContent).toContain('一台');
    expect(root.textContent).toContain('不可选：暂未支持');
    const radios = root.querySelectorAll<HTMLInputElement>('input[type=radio]');
    expect(radios[2]?.disabled).toBe(true);
    await act(() => {
      root.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));
    });
    expect(onAnswer).toHaveBeenCalledWith('relay');
  });

  it('text secret 使用密码框；notice 与返回按钮', async () => {
    const onBack = vi.fn();
    const node: NodeView = {
      id: 'k',
      kind: 'text',
      question: 'Token',
      secret: true,
      canBack: true,
    };
    await act(() =>
      render(
        <WizardNode node={node} notice="不能为空" onAnswer={() => {}} onBack={onBack} />,
        root,
      ),
    );
    expect(root.querySelector('input')?.getAttribute('type')).toBe('password');
    expect(root.textContent).toContain('不能为空');
    const back = [...root.querySelectorAll('button')].find((b) => b.textContent === '返回上一步');
    await act(() => back?.click());
    expect(onBack).toHaveBeenCalled();
  });

  it('confirm：默认值与回答布尔', async () => {
    const onAnswer = vi.fn();
    const node: NodeView = {
      id: 'c',
      kind: 'confirm',
      question: '确认？',
      initial: false,
      canBack: false,
    };
    await act(() => render(<WizardNode node={node} onAnswer={onAnswer} />, root));
    expect(root.querySelector('button')?.textContent).toBe('下一步');
    expect(root.textContent).not.toContain('返回上一步');
    await act(() => {
      root.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));
    });
    expect(onAnswer).toHaveBeenCalledWith(false);
  });

  it('hostPick：列出主机并提供添加入口', async () => {
    const node: NodeView = {
      id: 'h',
      kind: 'hostPick',
      question: '选主机',
      canBack: false,
      hosts: [{ id: 'lisa', address: '1.2.3.4' }],
    };
    await act(() => render(<WizardNode node={node} onAnswer={() => {}} />, root));
    expect(root.textContent).toContain('lisa');
    expect(root.textContent).toContain('1.2.3.4');
    expect(root.textContent).toContain('添加主机');
  });

  it('hostPick 里添加新主机：不触发外层提交，新主机被选中', async () => {
    const onAnswer = vi.fn();
    const node: NodeView = {
      id: 'h',
      kind: 'hostPick',
      question: '选主机',
      canBack: false,
      hosts: [{ id: 'lisa', address: '1.2.3.4' }],
    };
    setFetch(
      (async () =>
        new Response(
          JSON.stringify({
            host: {
              id: 'new1',
              address: '5.6.7.8',
              port: 22,
              username: 'root',
              auth: 'password',
              expiresAt: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as unknown as typeof fetch,
    );
    await act(() => render(<WizardNode node={node} onAnswer={onAnswer} />, root));
    const addBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === '+ 添加主机');
    await act(() => addBtn?.click());
    const inputs = root.querySelectorAll<HTMLInputElement>('.form input:not([type=radio])');
    const fill = async (i: number, v: string) => {
      const el = inputs[i] as HTMLInputElement;
      el.value = v;
      await act(() => {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await fill(0, 'new1');
    await fill(2, '5.6.7.8');
    await fill(5, 'secret');
    // 回车提交内层表单
    await act(async () => {
      inputs[5]?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(onAnswer).not.toHaveBeenCalled();
    expect(root.textContent).toContain('new1');
    const checked = root.querySelector<HTMLInputElement>('input[type=radio]:checked');
    expect(checked?.closest('label')?.textContent).toContain('new1');
  });
});
