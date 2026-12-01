import * as p from '@clack/prompts';
import type { Draft, WizardContext, WizardIO, WizardNode, WizardOption } from '@vps-pilot/core';
import pc from 'picocolors';
import { addHostInteractive } from './commands/host.js';
import type { Env } from './env.js';
import { askSelect, askText } from './prompts.js';

const BACK = '__back__';
const NEW_HOST = '__new_host__';
const BACK_LABEL = '← 返回上一步';

/** 选项的显示文字：推荐项加“（推荐）”，禁用项把原因放进 hint。 */
export function optionView(o: WizardOption): {
  value: string;
  label: string;
  hint?: string;
  disabled?: boolean;
} {
  return {
    value: o.value,
    label: o.recommended ? `${o.label}（推荐）` : o.label,
    hint: o.disabled ? `暂不可用：${o.disabled}` : o.hint,
    disabled: o.disabled !== undefined || undefined,
  };
}

/** 用 @clack/prompts 实现向导界面。第一个被问到的节点不提供“返回上一步”。 */
export function createWizardIO(env: Env): WizardIO {
  let firstId: string | undefined;
  let textHintShown = false;

  return {
    notify: (m) => p.log.warn(m),
    async ask(node: WizardNode, draft: Draft, ctx: WizardContext) {
      firstId ??= node.id;
      const canBack = node.id !== firstId;
      const question = node.question;

      switch (node.kind) {
        case 'select': {
          const opts = node.options(draft, ctx);
          const v = await askSelect(
            question,
            [...opts.map(optionView), ...(canBack ? [{ value: BACK, label: BACK_LABEL }] : [])],
            opts.find((o) => o.recommended && !o.disabled)?.value,
          );
          return v === BACK ? { back: true } : { value: v };
        }
        case 'confirm': {
          const initial = node.initial?.(draft, ctx) ?? true;
          const v = await askSelect(
            question,
            [
              { value: 'yes', label: initial ? '是（推荐）' : '是' },
              { value: 'no', label: initial ? '否' : '否（推荐）' },
              ...(canBack ? [{ value: BACK, label: BACK_LABEL }] : []),
            ],
            initial ? 'yes' : 'no',
          );
          return v === BACK ? { back: true } : { value: v === 'yes' };
        }
        case 'text': {
          let message = question;
          if (canBack && !textHintShown) {
            message += `\n${pc.dim('输入 < 返回上一步')}`;
            textHintShown = true;
          }
          const v = await askText(message, {
            initial: node.initial?.(draft, ctx),
            validate: (x) => (x.trim() === '<' ? undefined : node.validate?.(x, draft, ctx)),
          });
          return v === '<' && canBack ? { back: true } : { value: v };
        }
        case 'hostPick': {
          const used = new Set(Object.values(draft.hosts));
          const hosts = env.hosts.list().filter((h) => !used.has(h.id));
          const v = await askSelect(question, [
            ...hosts.map((h) => ({
              value: h.id,
              label: h.id,
              hint: `${h.username}@${h.address}`,
            })),
            { value: NEW_HOST, label: '添加新主机…' },
            ...(canBack ? [{ value: BACK, label: BACK_LABEL }] : []),
          ]);
          if (v === BACK) return { back: true };
          if (v === NEW_HOST) {
            const host = await addHostInteractive(env);
            ctx.hosts.push(host);
            return { value: host.id };
          }
          return { value: v };
        }
      }
    },
  };
}
