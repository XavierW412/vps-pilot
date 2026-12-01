import type { LoadedScheme } from './types.js';

/** 方案输入：用户值 + 默认值，并做基本校验。 */
export function resolveInputs(
  scheme: LoadedScheme,
  given: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, def] of Object.entries(scheme.def.inputs)) {
    const value = (given[name] ?? def.default ?? '').trim();
    if (!value) throw new Error(`缺少输入：${def.title}（${name}）`);
    if (def.type === 'port') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${def.title} 不是合法端口`);
    }
    if (def.type === 'hostname' && !/^[A-Za-z0-9.-]+$/.test(value)) {
      throw new Error(`${def.title} 不是合法域名`);
    }
    if (def.type === 'enum' && def.options && !def.options.includes(value)) {
      throw new Error(`${def.title} 只能是：${def.options.join(' / ')}`);
    }
    if (def.type === 'boolean' && !['true', 'false'].includes(value)) {
      throw new Error(`${def.title} 只能是 true / false`);
    }
    out[name] = value;
  }
  return out;
}
