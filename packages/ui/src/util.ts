import type { RunEvent } from './types.js';

/** 二维码 SVG 由后端生成；插入 DOM 前仍做一次基本校验。 */
export function isSafeSvg(svg: unknown): svg is string {
  if (typeof svg !== 'string') return false;
  const s = svg.trimStart();
  if (!/^(<\?xml[^>]*\?>\s*)?<svg[\s>]/i.test(s)) return false;
  const lower = s.toLowerCase();
  return (
    !lower.includes('<script') &&
    !/[\s/]on[a-z]+\s*=/.test(lower) &&
    !lower.includes('<foreignobject') &&
    !lower.includes('javascript:')
  );
}

export function topologyName(t: string): string {
  if (t === 'single') return '单机直连';
  if (t === 'relay') return '中转 + 落地';
  return t;
}

export function planStatusName(s: string): string {
  switch (s) {
    case 'draft':
      return '草稿';
    case 'deployed':
      return '已部署';
    case 'failed':
      return '失败';
    case 'running':
      return '部署中';
    default:
      return s;
  }
}

export function categoryName(c: string): string {
  switch (c) {
    case 'environment':
      return '环境问题';
    case 'playbook_bug':
      return '剧本缺陷';
    case 'needs_user':
      return '需要用户处理';
    case 'unknown':
      return '未分类';
    default:
      return c;
  }
}

export function protocolName(p: string): string {
  switch (p) {
    case 'reality':
      return 'VLESS + Reality';
    case 'hysteria2':
      return 'Hysteria2';
    case 'cdn':
    case 'cdn-xhttp':
      return 'Cloudflare CDN';
    default:
      return p;
  }
}

export function formatDuration(sec: number): string {
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/** 界面偏好（如折叠状态）：localStorage 可能不可用，全部吞掉异常。 */
export function loadPref(key: string): string | null {
  try {
    return localStorage.getItem(`vp.${key}`);
  } catch {
    return null;
  }
}

export function savePref(key: string, value: string): void {
  try {
    localStorage.setItem(`vp.${key}`, value);
  } catch {
    // 忽略
  }
}

/** 把历史事件转成一行文本：优先取常见的描述字段，否则退回 JSON。 */
export function describeRunEvent(e: RunEvent): string {
  const kind = String(e.type ?? e.t ?? e.kind ?? '');
  const parts = [e.role, e.step, e.title, e.message, e.line, e.status, e.code]
    .filter((x): x is string | number => typeof x === 'string' || typeof x === 'number')
    .map(String);
  const text = parts.length ? parts.join(' ') : JSON.stringify(e);
  const at = typeof e.at === 'string' ? `${e.at} ` : typeof e.ts === 'string' ? `${e.ts} ` : '';
  return `${at}${kind ? `[${kind}] ` : ''}${text}`.slice(0, 500);
}
