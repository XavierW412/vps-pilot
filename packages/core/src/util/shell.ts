/** 用单引号安全转义一个 shell 参数。 */
export function shellQuote(value: string): string {
  if (value === '') return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** camelCase / kebab-case / snake_case → UPPER_SNAKE，用于生成环境变量名。 */
export function toEnvName(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

/** 环境变量赋值行（export K='v'）。值里的换行会保留。 */
export function exportLine(name: string, value: string): string {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) throw new Error(`非法环境变量名：${name}`);
  return `export ${name}=${shellQuote(value)}`;
}
