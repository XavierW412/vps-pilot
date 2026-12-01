import type { Plan } from '../plan/types.js';
import {
  buildTree,
  type Draft,
  draftToPlan,
  newDraft,
  type WizardContext,
  type WizardNode,
} from './tree.js';

export interface WizardIO {
  /** 问一个节点；用户选择“返回上一步”时返回 { back: true } */
  ask(
    node: WizardNode,
    draft: Draft,
    ctx: WizardContext,
  ): Promise<{ value: string | boolean } | { back: true }>;
  /** 回答被拒绝（选了禁用项、校验失败）时的提示；之后会重问 */
  notify?(message: string): void;
}

/** 返回 undefined 表示答案可接受，否则是拒绝原因。 */
function reject(
  node: WizardNode,
  value: string | boolean,
  draft: Draft,
  ctx: WizardContext,
): string | undefined {
  switch (node.kind) {
    case 'select': {
      if (typeof value !== 'string') return '需要选择一个选项';
      const opt = node.options(draft, ctx).find((o) => o.value === value);
      if (!opt) return `没有这个选项：${value}`;
      return opt.disabled ? `这个选项暂时不能选：${opt.disabled}` : undefined;
    }
    case 'text':
      if (typeof value !== 'string') return '需要输入文本';
      return node.validate?.(value, draft, ctx);
    case 'confirm':
      return typeof value === 'boolean' ? undefined : '需要回答是或否';
    case 'hostPick':
      return typeof value === 'string' && value ? undefined : '需要选择一台主机';
  }
}

function applyValue(
  node: WizardNode,
  draft: Draft,
  value: string | boolean,
  ctx: WizardContext,
): void {
  if (node.kind === 'confirm') node.apply(draft, value as boolean);
  else if (node.kind === 'select') node.apply(draft, value as string, ctx);
  else node.apply(draft, value as string);
}

/**
 * 执行决策树。用历史栈实现“返回上一步”：回到上一个实际被问过的节点，
 * 并把草稿恢复到当时的快照。when 为假的节点跳过（不入栈）。
 * 界面可在 ctx.hosts 里追加现场添加的主机。
 */
export async function runWizard(
  tree: WizardNode[],
  io: WizardIO,
  ctx: WizardContext,
  initial: Partial<Draft> = {},
): Promise<Plan> {
  let draft: Draft = { ...newDraft(), ...structuredClone(initial) };
  const history: Array<{ index: number; snapshot: Draft }> = [];
  let i = 0;
  while (i < tree.length) {
    const node = tree[i] as WizardNode;
    if (node.when && !node.when(draft, ctx)) {
      const v = node.skipValue?.(draft, ctx);
      if (v !== undefined) applyValue(node, draft, v, ctx);
      i++;
      continue;
    }
    let answer: { value: string | boolean } | { back: true };
    for (;;) {
      answer = await io.ask(node, structuredClone(draft), ctx);
      if ('back' in answer) break;
      const why = reject(node, answer.value, draft, ctx);
      if (why === undefined) break;
      io.notify?.(why);
    }
    if ('back' in answer) {
      const prev = history.pop();
      if (prev) {
        draft = prev.snapshot;
        i = prev.index;
      }
      continue;
    }
    history.push({ index: i, snapshot: structuredClone(draft) });
    applyValue(node, draft, answer.value, ctx);
    i++;
  }
  return draftToPlan(draft, ctx);
}

/** 便捷入口：按上下文建树并执行。 */
export function runWizardFor(
  io: WizardIO,
  ctx: WizardContext,
  initial?: Partial<Draft>,
): Promise<Plan> {
  return runWizard(buildTree(ctx), io, ctx, initial);
}
