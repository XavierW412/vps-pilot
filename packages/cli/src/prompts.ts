import * as p from '@clack/prompts';

/** 用户按 Ctrl+C 取消时抛出，由入口统一处理。 */
export class CancelledError extends Error {
  constructor() {
    super('已取消');
  }
}

function unwrap<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) throw new CancelledError();
  return value as Exclude<T, symbol>;
}

export async function askText(
  message: string,
  opts: {
    initial?: string;
    placeholder?: string;
    validate?: (v: string) => string | undefined;
  } = {},
): Promise<string> {
  const v = await p.text({
    message,
    initialValue: opts.initial,
    placeholder: opts.placeholder,
    validate: opts.validate ? (value) => opts.validate?.(value ?? '') : undefined,
  });
  return unwrap(v).trim();
}

/** 密码输入。默认去掉首尾空白（复制粘贴时常带进空格，导致认证失败）。 */
export async function askPassword(message: string, allowEmpty = false): Promise<string> {
  const v = unwrap(
    await p.password({
      message,
      validate: (value) => (!allowEmpty && !value?.trim() ? '不能为空' : undefined),
    }),
  );
  const trimmed = v.trim();
  if (trimmed !== v) p.log.warn('已去掉密码首尾的空格');
  return trimmed;
}

export async function askSelect<T extends string>(
  message: string,
  options: Array<{ value: T; label: string; hint?: string; disabled?: boolean }>,
  initial?: T,
): Promise<T> {
  const v = await p.select<T>({
    message,
    // biome-ignore lint/suspicious/noExplicitAny: clack 的 Option 条件类型对泛型推断不友好
    options: options as any,
    initialValue: initial,
  });
  return unwrap(v);
}

export async function askConfirm(message: string, initial = false): Promise<boolean> {
  return unwrap(await p.confirm({ message, initialValue: initial }));
}

export const validators = {
  port: (v: string) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? undefined : '请输入 1-65535 之间的端口';
  },
  id: (v: string) => {
    if (v === '_plans') return '_plans 是保留名，请换一个';
    return /^[a-z0-9][a-z0-9-]{0,31}$/.test(v) ? undefined : '只能用小写字母、数字和 -';
  },
  required: (v: string) => (v.trim() ? undefined : '不能为空'),
};
