// @vitest-environment happy-dom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setFetch } from '../api.js';
import { HostForm } from './HostForm.js';

const root = document.createElement('div');
document.body.appendChild(root);
afterEach(() => {
  render(null, root);
  setFetch(undefined);
});

const err = (status: number, code: string, extra: object = {}) =>
  new Response(JSON.stringify({ error: { code, message: `msg-${code}`, ...extra } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function fill(selector: string, value: string) {
  const el = root.querySelector<HTMLInputElement>(selector);
  if (!el) throw new Error(`找不到 ${selector}`);
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
const click = async (text: string) => {
  [...root.querySelectorAll('button')].find((b) => b.textContent?.includes(text))?.click();
  // 等请求和状态更新完成
  await new Promise((r) => setTimeout(r, 20));
};

describe('HostForm 的指纹确认', () => {
  it('E_HOSTKEY_MISMATCH 清掉旧指纹，回到“添加主机”重新取指纹', async () => {
    const responses = [
      err(409, 'E_HOSTKEY_CONFIRM', { fingerprint: 'fp-old-aaaa' }),
      err(409, 'E_HOSTKEY_MISMATCH'),
    ];
    const bodies: Record<string, unknown>[] = [];
    const fn = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return responses.shift() as Response;
    });
    setFetch(fn as unknown as typeof fetch);
    await act(() => render(<HostForm onAdded={() => {}} />, root));
    await act(() => {
      fill('input[placeholder=lisa]', 'h1');
      fill('input[placeholder="203.0.113.9"]', '203.0.113.9');
      fill('input[type=password]', 'pw');
    });
    await act(() => click('添加主机'));
    expect(root.textContent).toContain('fp-old-aaaa');
    expect(root.textContent).toContain('信任并添加');
    // 带着旧指纹确认 → 后端说不一致
    await act(() => click('信任并添加'));
    expect(bodies[1]?.trustFingerprint).toBe('fp-old-aaaa');
    expect(root.textContent).not.toContain('fp-old-aaaa');
    expect(root.textContent).not.toContain('信任并添加');
    expect(root.textContent).toContain('msg-E_HOSTKEY_MISMATCH');
  });
});
