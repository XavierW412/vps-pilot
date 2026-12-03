/**
 * 服务端对收到的文本再做一次敏感信息检查（客户端已脱敏，这里是第二道关）。
 * 命中任何一项就拒绝整个请求，只返回字段路径，不回显内容。
 * 规则与客户端的二次脱敏（packages/core/src/incidents/export.ts）保持一致。
 */

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
const IPV6 =
  /(?<![\w:])(?=[0-9a-f:]*::|(?:[0-9a-f]{1,4}:){3})(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/i;
const EMAIL =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.([A-Za-z]{2,})(?![A-Za-z0-9-])/g;
const LONG_TOKEN = /[A-Za-z0-9+_-]{24,}/g;
const PLACEHOLDER =
  /\{\{secret:[A-Za-z0-9_.:-]+\}\}|<(?:ip|ip6|uuid|email|token|host|domain|plan|user)>/g;
const SYSTEMD_SUFFIX = new Set([
  'service',
  'socket',
  'timer',
  'target',
  'mount',
  'path',
  'slice',
  'scope',
  'device',
  'swap',
  'automount',
]);

/** 文本里是否有疑似敏感信息（IPv4 / IPv6 / 邮箱 / 长随机串）。 */
export function looksSensitive(text: string): boolean {
  const t = text.replace(PLACEHOLDER, ' ');
  if (IPV4.test(t) || IPV6.test(t)) return true;
  for (const m of t.matchAll(EMAIL)) {
    if (!SYSTEMD_SUFFIX.has((m[1] ?? '').toLowerCase())) return true;
  }
  for (const m of t.matchAll(LONG_TOKEN)) {
    // 要求同时有字母和数字，避免误伤长路径 / 长单词
    if (/[A-Za-z]/.test(m[0]) && /\d/.test(m[0])) return true;
  }
  return false;
}

/** 这些字段是机器生成的标识符，不是自由文本 */
const EXEMPT = /^(?:installId|runs\[\d+\]\.runId|incidents\[\d+\]\.id)$/;

/** 递归检查，返回第一个命中的字段路径（没有命中返回 undefined）。 */
export function findSensitive(value: unknown, path = ''): string | undefined {
  if (typeof value === 'string') {
    if (EXEMPT.test(path)) return undefined;
    return looksSensitive(value) ? path || '(root)' : undefined;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findSensitive(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const sub = path ? `${path}.${k}` : k;
      // 键名也可能带数据（例如 playbooks 的 id）；路径里不回显键名本身
      if (looksSensitive(k)) return path ? `${path}.(key)` : '(key)';
      const hit = findSensitive(v, sub);
      if (hit) return hit;
    }
  }
  return undefined;
}
