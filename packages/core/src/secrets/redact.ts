/** 永远不放进 revealer 的密钥名（agent 的占位符不能还原它们，同 SSH 私钥）。 */
const NEVER_REVEAL = new Set(['cdnKey', 'subToken']);

/** 整段前缀不可还原的密钥（订阅设备 Token：键名形如 subscription/device/<id>/token）。 */
const NEVER_REVEAL_PREFIXES = ['subscription/', 'subscription.'];

export function isRevealable(name: string): boolean {
  if (NEVER_REVEAL_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
  return !NEVER_REVEAL.has(name.split('.').pop() as string);
}

/**
 * 登记一个密钥值。值含换行（例如 PEM 私钥）时，除了整段，还把每个非空、非 `-----` 行单独登记：
 * 日志和 agent 输出是按行处理的，整段匹配会漏掉单独出现的某一行。
 */
export function addSecretValue(redactor: Redactor, name: string, value: string | undefined): void {
  if (!value) return;
  redactor.add(name, value);
  if (!value.includes('\n')) return;
  value.split('\n').forEach((line, i) => {
    const t = line.trim();
    if (t && !t.startsWith('-----')) redactor.add(`${name}.line${i}`, t);
  });
}

/** 按格式识别的凭据：第一个分组是保留的前缀，后面的值被替换。 */
const PATTERNS: Array<[RegExp, string]> = [
  [/((?:API Token|apiToken|api_token)\s*[:=]\s*)[A-Za-z0-9._~+/=-]{12,}/gi, 'apiToken'],
  [/((?:Authorization:\s*)?Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/g, 'bearerToken'],
  [/(https?:\/\/[^\s"'<>?#]+\/)[0-9a-f]{64}\b/g, 'subToken'],
];

/**
 * 脱敏器：把已知密钥值替换成 {{secret:名称}} 占位符。
 * - 给大模型看的输出、写入日志的内容，都必须先经过 redact()
 * - 大模型写的命令里的占位符，执行前用 reveal() 还原
 */
export class Redactor {
  private readonly secrets = new Map<string, string>(); // name -> value

  add(name: string, value: string | undefined | null): void {
    if (!value || value.length < 4) return; // 太短的值替换会误伤普通文本
    this.secrets.set(name, value);
  }

  names(): string[] {
    return [...this.secrets.keys()];
  }

  redact(text: string): string {
    // 先替换长的值，避免短值是长值的子串时替换不完整
    const entries = [...this.secrets.entries()].sort((a, b) => b[1].length - a[1].length);
    let out = text;
    for (const [name, value] of entries) {
      out = out.split(value).join(`{{secret:${name}}}`);
    }
    // 兜底：按格式遮蔽我们事先不知道的凭据（例如安装脚本自己生成并打印的 API Token）
    for (const [re, name] of PATTERNS) {
      out = out.replace(re, (_m, prefix: string) => `${prefix}{{secret:${name}}}`);
    }
    return out;
  }

  /** 还原占位符。未知名称保持原样（让命令失败，而不是静默替换成空串）。 */
  reveal(text: string): string {
    return text.replace(/\{\{secret:([A-Za-z0-9_.:-]+)\}\}/g, (whole, name: string) => {
      return this.secrets.get(name) ?? whole;
    });
  }
}

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
// 要求包含 "::" 或至少 3 段，避免把 12:30:45 这样的时间当成 IPv6
const IPV6 =
  /(?<![\w:])(?=[0-9a-f:]*::|(?:[0-9a-f]{1,4}:){3})(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * 错题本用的深度脱敏：在 Redactor 基础上，再去掉 IP、UUID 等可识别信息。
 * 错题以后可能上报服务器，所以这里宁可多删。
 */
export function scrubForIncident(text: string, redactor?: Redactor): string {
  let out = redactor ? redactor.redact(text) : text;
  out = out.replace(UUID, '<uuid>').replace(IPV4, '<ip>').replace(IPV6, '<ip6>');
  return out;
}
