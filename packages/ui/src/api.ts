import type {
  AppState,
  HostSummary,
  IncidentPreview,
  IncidentRow,
  NewHostInput,
  OutputsResponse,
  PlanDetail,
  RunEvent,
  ServerInfoResponse,
  WizardAnswer,
  WizardStep,
} from './types.js';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  /** 后端附带的额外字段（例如 E_HOSTKEY_CONFIRM 的 fingerprint） */
  readonly extra: Record<string, unknown>;

  constructor(code: string, message: string, status = 0, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

type FetchFn = typeof fetch;

let fetchImpl: FetchFn | undefined;
/** 测试用：替换 fetch。 */
export function setFetch(fn: FetchFn | undefined): void {
  fetchImpl = fn;
}

async function toApiError(res: Response): Promise<ApiError> {
  let code = `E_HTTP_${res.status}`;
  let message = `请求失败（HTTP ${res.status}）`;
  let extra: Record<string, unknown> = {};
  try {
    const body: unknown = await res.json();
    const err = (body as { error?: Record<string, unknown> } | null)?.error;
    if (err && typeof err === 'object') {
      const { code: c, message: m, ...rest } = err;
      if (typeof c === 'string') code = c;
      if (typeof m === 'string') message = m;
      extra = rest;
    }
  } catch {
    // 响应体不是 JSON（例如 403 页面）：保留默认文案
    if (res.status === 401) message = '会话已失效，请重新运行 vps-pilot ui';
  }
  if (res.status === 401 && code === 'E_HTTP_401') code = 'E_UNAUTHORIZED';
  return new ApiError(code, message, res.status, extra);
}

export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'X-VP-Request': '1' };
  const init: RequestInit = { method, headers, credentials: 'same-origin' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    init.body = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await (fetchImpl ?? fetch)(path, init);
  } catch {
    throw new ApiError('E_NETWORK', '无法连接本地服务，请确认 vps-pilot ui 仍在运行');
  }
  if (!res.ok) throw await toApiError(res);
  if (res.status === 204 || res.status === 202) {
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

async function downloadPost(path: string, body: unknown, fallbackName: string): Promise<void> {
  const res = await (fetchImpl ?? fetch)(path, {
    method: 'POST',
    headers: { 'X-VP-Request': '1', 'Content-Type': 'application/json; charset=utf-8' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await toApiError(res);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fallbackName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export const api = {
  state: () => request<AppState>('GET', '/api/state'),
  plan: (name: string) => request<PlanDetail>('GET', `/api/plans/${enc(name)}`),
  outputs: (name: string) => request<OutputsResponse>('GET', `/api/plans/${enc(name)}/outputs`),
  outputFileUrl: (name: string, file: string) => `/api/plans/${enc(name)}/outputs/${enc(file)}`,
  serverInfo: (name: string) =>
    request<ServerInfoResponse>('GET', `/api/plans/${enc(name)}/server-info`),
  downloadServerZip: (name: string, includePrivateKeys: boolean, confirm = false) =>
    downloadPost(
      `/api/plans/${enc(name)}/server-info/zip`,
      { includePrivateKeys, confirm },
      `${name}-server-info.zip`,
    ),
  downloadPrivateKey: (name: string, hostId: string, confirm: boolean) =>
    downloadPost(
      `/api/plans/${enc(name)}/server-info/key/${enc(hostId)}`,
      { confirm },
      `${hostId}_ed25519`,
    ),
  incidents: () => request<{ incidents: IncidentRow[] }>('GET', '/api/incidents'),
  incidentPreview: (unresolvedOnly: boolean) =>
    request<IncidentPreview>(
      'GET',
      `/api/incidents/preview${unresolvedOnly ? '?unresolved=1' : ''}`,
    ),
  runLog: (runId: string) => request<{ events: RunEvent[] }>('GET', `/api/runs/${enc(runId)}/log`),

  addHost: (input: NewHostInput) => request<{ host: HostSummary }>('POST', '/api/hosts', input),
  /** vault-key 主机需要 confirm=true（后端返回 E_CONFIRM_REQUIRED 时先让用户确认）。 */
  removeHost: (id: string, confirm = false) =>
    request<void>('DELETE', `/api/hosts/${enc(id)}${confirm ? '?confirm=1' : ''}`),

  wizardStart: () => request<WizardStep>('POST', '/api/wizard', {}),
  wizardAnswer: (wid: string, answer: WizardAnswer) =>
    request<WizardStep>('POST', `/api/wizard/${enc(wid)}/answer`, answer),
  wizardCancel: (wid: string) => request<void>('DELETE', `/api/wizard/${enc(wid)}`),

  startRun: (plan: string, action: 'deploy' | 'resume' | 'reset') =>
    request<{ runId: string }>('POST', '/api/runs', { plan, action }),
  reply: (runId: string, requestId: string, value: boolean | string) =>
    request<void>('POST', `/api/runs/${enc(runId)}/reply`, { requestId, value }),
  abort: (runId: string) => request<void>('POST', `/api/runs/${enc(runId)}/abort`, {}),
  eventsUrl: (runId: string) => `/api/runs/${enc(runId)}/events`,
};
