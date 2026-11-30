/**
 * 参数模板：${inputs.x}、${facts.x}、${lock.a.b.c}。
 * 解析结果统一是字符串：数组用逗号连接；对象（值为数组）用 "k:v1,v2;k2:..." 表示。
 */
export interface TemplateContext {
  inputs: Record<string, string>;
  facts: Record<string, string>;
  lock: unknown;
}

function stringify(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.map(stringify).join(',');
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${k}:${stringify(v)}`)
      .join(';');
  }
  return String(value);
}

function lookup(root: unknown, path: string[]): unknown {
  let cur = root;
  for (const part of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function resolveTemplate(template: string, ctx: TemplateContext): string {
  return template.replace(/\$\{([a-zA-Z]+)\.([^}]+)\}/g, (whole, scope: string, path: string) => {
    const parts = path.split('.');
    let value: unknown;
    switch (scope) {
      case 'inputs':
        value = ctx.inputs[path];
        break;
      case 'facts':
        value = ctx.facts[path];
        break;
      case 'lock':
        value = lookup(ctx.lock, parts);
        break;
      default:
        throw new Error(`未知的模板作用域：${whole}`);
    }
    if (value === undefined) throw new Error(`模板变量没有值：${whole}`);
    return stringify(value);
  });
}

export function isTruthy(value: string): boolean {
  return ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
}
