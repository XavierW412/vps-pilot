import type { InputDef, LoadedScheme } from './types.js';

/** 校验单个方案输入的值（已 trim）；合法返回 undefined，否则返回中文错误。向导与 resolveInputs 共用。 */
export function checkInputValue(def: InputDef, value: string): string | undefined {
  if (!value) return undefined;
  if (def.type === 'port') {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return `${def.title} 不是合法端口`;
  }
  if (def.type === 'hostname' && !/^[A-Za-z0-9.-]+$/.test(value)) {
    return `${def.title} 不是合法域名`;
  }
  if (def.type === 'enum' && def.options && !def.options.includes(value)) {
    return `${def.title} 只能是：${def.options.join(' / ')}`;
  }
  if (def.type === 'boolean' && !['true', 'false'].includes(value)) {
    return `${def.title} 只能是 true / false`;
  }
  return undefined;
}

/** 方案输入：用户值 + 默认值，并做基本校验。 */
export function resolveInputs(
  scheme: LoadedScheme,
  given: Record<string, string>,
  /** 这些随机 / 候选端口输入本次用不到（例如没开 cdn 时的 cdnPort）：缺值时不报错，结果里也没有它 */
  optionalPorts: Iterable<string> = [],
): Record<string, string> {
  const optional = new Set(optionalPorts);
  const out: Record<string, string> = {};
  for (const [name, def] of Object.entries(scheme.def.inputs)) {
    const value = (given[name] ?? def.default ?? '').trim();
    if (!value && optional.has(name) && def.type === 'port' && (def.random || def.choices))
      continue;
    if (!value && def.type === 'port' && (def.random || def.choices)) {
      throw new Error(`缺少端口：${def.title}（${name}）。运行向导，或在计划里填写`);
    }
    if (!value) throw new Error(`缺少输入：${def.title}（${name}）`);
    const err = checkInputValue(def, value);
    if (err) throw new Error(err);
    out[name] = value;
  }
  return out;
}
