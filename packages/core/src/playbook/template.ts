/**
 * 参数模板：${inputs.x}、${facts.x}、${lock.a.b.c}、${host.x}、${hosts.<角色>.x}、${security.x}、${features.x}、${exit.x}；
 * ${facts.<角色>.x} 在第一段是角色名时取该角色的事实，否则整个路径是当前主机的事实键。
 * 事实路径末尾加 ? 表示可缺省：事实还不存在时取空串（例如 ${facts.relay.relay_egress_ip?}），不报错。
 * ${exit.x} 取当前出口（落地机）的属性（多出口方案里每个落地机不同；没有出口时取空串，可加 ? 后缀）；
 * ${plan.exits} 取本次计划的全部出口清单。
 * 解析结果统一是字符串：数组用逗号连接；对象（值为数组）用 "k:v1,v2;k2:..." 表示。
 */
export interface TemplateContext {
  inputs: Record<string, string>;
  facts: Record<string, string>;
  lock: unknown;
  /** 当前主机：id、address、sshPort、username */
  host?: Record<string, string>;
  /** 角色 → 主机信息（字段同 host） */
  hosts?: Record<string, Record<string, string>>;
  /** 方案声明的角色；提供后 ${facts.<角色>.x} 按它判断 */
  roles?: string[];
  /** 角色 → 事实 */
  roleFacts?: Record<string, Record<string, string>>;
  /** 部署计划的安全选项（securityTemplateValues 的结果） */
  security?: Record<string, string>;
  /** 部署计划的可选配置（featuresTemplateValues 的结果：'true' / 'false'） */
  features?: Record<string, string>;
  /** 当前出口（落地机）：id、host、address、relayPort、direct、cdn */
  exit?: Record<string, string>;
  /** 计划级别的信息：exits = 全部出口的 "对外端口 落地机IP 落地机端口"（分号分隔） */
  plan?: Record<string, string>;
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
  return template.replace(
    /\$\{([a-zA-Z]+)\.([^}]+)\}/g,
    (whole, scope: string, rawPath: string) => {
      // facts 路径末尾的 ? = 可缺省；exit / plan 也支持 ?（没有出口 / 没有清单时取空串）
      const optional =
        (scope === 'facts' || scope === 'exit' || scope === 'plan') && rawPath.endsWith('?');
      const path = optional ? rawPath.slice(0, -1) : rawPath;
      const parts = path.split('.');
      let value: unknown;
      switch (scope) {
        case 'inputs':
          value = ctx.inputs[path];
          break;
        case 'facts': {
          const role = parts[0] as string;
          const isRole = ctx.roles ? ctx.roles.includes(role) : Boolean(ctx.roleFacts?.[role]);
          if (parts.length >= 2 && isRole) {
            const name = parts.slice(1).join('.');
            value = ctx.roleFacts?.[role]?.[name];
            if (value === undefined && optional) value = '';
            if (value === undefined && ctx.roles)
              throw new Error(`角色 ${role} 还没有事实 ${name}`);
          } else value = ctx.facts[path] ?? (optional ? '' : undefined);
          break;
        }
        case 'host':
          value = ctx.host?.[path];
          break;
        case 'hosts':
          value =
            parts.length >= 2
              ? ctx.hosts?.[parts[0] as string]?.[parts.slice(1).join('.')]
              : undefined;
          break;
        case 'security':
          value = ctx.security?.[path];
          break;
        case 'features':
          value = ctx.features?.[path];
          break;
        case 'lock':
          value = lookup(ctx.lock, parts);
          break;
        case 'exit':
          // 没有出口的方案（单机）里取空串，不报错
          value = ctx.exit?.[path] ?? (optional ? '' : undefined);
          break;
        case 'plan':
          value = ctx.plan?.[path] ?? (optional ? '' : undefined);
          break;
        default:
          throw new Error(`未知的模板作用域：${whole}`);
      }
      if (value === undefined) throw new Error(`模板变量没有值：${whole}`);
      return stringify(value);
    },
  );
}

export function isTruthy(value: string): boolean {
  return ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
}
