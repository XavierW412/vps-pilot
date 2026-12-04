# 本地 Web 界面 API 契约（P8，`vps-pilot ui`）

前端（packages/ui）与后端（packages/cli/src/web/）都以本文为准。改动契约时两边同步，并更新 docs/specs/ui-api.md。

## 0. 原则

- 界面只是 CLI 的另一个外壳：所有业务逻辑来自 `@vps-pilot/core` 与 CLI 已有函数，**不在后端重写一套流程**。
  向导用同一棵决策树（`buildTree` / `runWizard` 的 `WizardIO`），部署用同一个 `Orchestrator`，界面通过实现 `Ui` 接口接收进度。
- 只监听 `127.0.0.1`（不监听 0.0.0.0 / ::），默认随机端口，`--port` 可指定。
- 所有返回给前端的文本都已经过 Redactor（与 CLI 输出同等）；密钥不出后端，**唯一例外**：分享链接 / 客户端配置文件（用户自己的节点配置，CLI `show` 也会显示）。
- 文案：简体中文。

## 1. 启动与鉴权

`vps-pilot ui [--port <n>] [--no-open]`

1. 生成一次性启动 Token（32 字节随机，base64url）。
2. 打印并（默认）用系统浏览器打开 `http://127.0.0.1:<port>/auth?token=<启动Token>`。
   打开浏览器用跨平台方式：Windows `cmd /c start "" <url>`、macOS `open`、Linux `xdg-open`；失败只打印提示。
3. 登录分两步（浏览器在地址栏粘贴网址时会预加载，只发 GET；一次性 Token 不能在 GET 上消耗）：
   - `GET /auth?token=`：只校验、不作废。有效 → 200“进入”页（表单 `POST /auth`，由 `/auth-enter.js` 自动提交，浏览器预渲染时等用户真正打开再提交；脚本失败时用户点“进入”按钮）；
     已带有效会话 cookie → 303 到 `/`；Token 错误或已用过 → 403 页面“链接已失效…请重新运行 vps-pilot ui”。
   - `POST /auth`（表单字段 `token`；`Origin` 若有必须是本服务地址；已带有效会话 cookie → 直接 303 到 `/`）：作废启动 Token；生成会话 Token；`Set-Cookie: vp_session_<port>=<会话Token>; HttpOnly; SameSite=Strict; Path=/`；303 到 `/`。
4. 之后所有 `/api/*` 请求：
   - 必须带有效的 `vp_session_<port>` cookie（cookie 名带端口，避免多个 `vps-pilot ui` 实例在 127.0.0.1 上互相覆盖），否则 401。
   - `Host` 头必须是 `127.0.0.1:<port>` 或 `localhost:<port>`（防 DNS 重绑定），否则 403。
   - 非 GET 请求：必须带 `X-VP-Request: 1` 头，且 `Origin`（若有）必须是 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`，否则 403（防 CSRF）。
5. 静态文件（前端构建产物）从 `packages/cli/dist/ui/` 提供；`/` 与未知的非 `/api` 路径返回 `index.html`（SPA）。静态文件不需要 cookie（里面没有数据）。
   响应头：`Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin`（不能用 no-referrer：浏览器会对同源表单 POST——非 cors 模式——发 `Origin: null`，被 `POST /auth` 的来源检查拒绝；前端的 fetch 不受影响）。
6. Ctrl+C 退出：有活动运行时打印与 CLI 相同的提示（当前步骤结束后保存进度并停止；再按一次强制退出，exit 130），中止该运行并等它真正结束后再关闭服务。

## 2. 通用格式

- 请求 / 响应都是 JSON（`Content-Type: application/json; charset=utf-8`），请求体上限 1 MB。
- 错误：HTTP 4xx/5xx + `{ "error": { "code": "E_…", "message": "中文说明" } }`。
- 时间：ISO 8601 字符串。

## 3. 只读数据

### `GET /api/state`

```json
{
  "app": { "name": "vps-pilot", "version": "0.1.0" },
  "hosts": [
    {
      "id": "lisa",
      "address": "203.0.113.9",
      "port": 3333,
      "username": "root",
      "provider": "…",
      "auth": "key|password",
      "expiresAt": null
    }
  ],
  "plans": [
    {
      "name": "home",
      "topology": "single|relay",
      "scheme": "single-3xui",
      "features": { "cdn": false, "relayOwnNode": false },
      "hosts": { "main": "lisa" },
      "status": "draft|deployed|failed|running",
      "stateCorrupt": true,
      "stateError": "部署状态文件（state.json）已损坏…",
      "updatedAt": "…"
    }
  ],
  "providers": { "active": "anthropic-main|null", "names": ["…"] },
  "telemetry": { "enabled": false },
  "activeRun": null
}
```
`activeRun`：正在进行的运行 `{ runId, plan }` 或 null（同一时间只允许一个运行）。`stateCorrupt` / `stateError` 仅在 `state.json` 损坏无法读取时返回。

### `GET /api/plans/:name`

`{ plan: <计划对象，不含密钥>, status: "draft|deployed|failed|running", stateCorrupt?: true, stateError?: "…", overview: <buildOverview 的结果（结构化，不是渲染后的文本）> }`（`stateCorrupt` / `stateError` 仅在 `state.json` 损坏时返回）

### `GET /api/plans/:name/outputs`

```json
{
  "exits": [
    {
      "id": "main",
      "name": "home",
      "entries": [
        {
          "kind": "reality|hysteria2|cdn",
          "name": "home · Reality",
          "backup": false,
          "shareLink": "vless://…",
          "qrSvg": "<svg …>"
        }
      ]
    }
  ],
  "files": [{ "name": "mihomo.yaml", "size": 1234 }],
  "compat": [
    {
      "feature": "Reality (X25519MLKEM768)",
      "mihomo": "v1.19.9+…",
      "singBox": "1.12.0+…",
      "shadowrocket": "2.2.58+…",
      "v2ray": "v2rayN 7.x+ / v2rayNG 1.9.x+…"
    }
  ]
}
```
来源：P6 的 `entries.json`（`readEntriesFile`）；二维码用 `qrcode.toString(link, { type: 'svg' })` 在后端生成。没有输出 → 404 `E_NO_OUTPUTS`。

### `GET /api/plans/:name/server-info`

返回计划下每台主机的 IP、SSH 端口、用户名、认证方式、主机指纹、需要放行的端口及用途、3x-ui 面板隧道访问方式（**不含私钥与面板密码**）、入口摘要与客户端最低版本矩阵（`compat`）。

### `POST /api/plans/:name/server-info/zip`

请求体 `{ includePrivateKeys?: boolean, confirm?: boolean }`：

- `includePrivateKeys` 为 `false`（默认）：打包 `服务器信息.md`、`ssh_config`、`known_hosts` 与 `客户端配置/*` 为 `application/zip`。
- `includePrivateKeys` 为 `true`：必须同时传 `confirm: true`（否则 409 `E_CONFIRM_REQUIRED`），额外打包 `私钥/<id>_ed25519`（`.pub`）与 `面板凭据.txt`。

### `POST /api/plans/:name/server-info/key/:hostId`

请求体 `{ confirm?: boolean }`：必须传 `confirm: true`（否则 409 `E_CONFIRM_REQUIRED`）；校验主机属于该计划且为 `vault-key` 认证，返回私钥文件下载（`Content-Disposition: attachment`）。

### `GET /api/plans/:name/outputs/:file`

下载输出目录里的文件（只允许 `files` 列表里的文件名，拒绝路径分隔符和 `..`）。`Content-Disposition: attachment`。

### `GET /api/incidents`

`{ incidents: [{ id, step, errorCode, category, resolved, occurrences, updatedAt, symptom, rootCause }] }`（与 `incidents list` 相同的数据，已脱敏）。

### `GET /api/incidents/preview?unresolved=1&since=…`

`{ summary: "<previewBundle 文本>", bundle: <IncidentBundle> }`

### `GET /api/runs/:runId/log`

历史运行的事件（读 `<runId>.events.jsonl`）：`{ events: RunEvent[] }`。

## 4. 主机

- `POST /api/hosts` `{ id, address, port, username, password? , privateKey?, provider? }` → `{ host }`。
  与 `host add` 同一逻辑（含 SSH 连通测试与 host key 首次信任）。密码 / 私钥只进密钥库。
  host key 首次信任需要用户确认：不带 `trustFingerprint` 的请求只握手取指纹（**不发送密码 / 私钥**），返回 `409 { error: { code: "E_HOSTKEY_CONFIRM", message, fingerprint } }`；前端让用户核对后带 `trustFingerprint` 重发，这时才用凭据做真正的连通测试。
- `DELETE /api/hosts/:id` → 204（与 `host remove` 同一逻辑与限制）。

## 5. 向导（同一棵决策树）

后端为每个向导会话跑一次 `runWizard`，其 `WizardIO.ask` 返回一个 Promise，由前端的回答来 resolve。

- `POST /api/wizard` `{}` → `WizardStep`（推荐 / 自定义由决策树自己的节点询问，前端不另加选择屏）
- `POST /api/wizard/:wid/answer` `{ value: string|boolean, nodeId? }` 或 `{ back: true, nodeId? }` → `WizardStep`；`nodeId` 是前端回答的问题 id，与当前问题不一致返回 409 `E_WIZARD_STALE`（过期的重复提交）
- `DELETE /api/wizard/:wid` → 204（取消）

```ts
type WizardStep =
  | { wid: string; done: false; node: NodeView; notice?: string; progress: { asked: number } }
  | { wid: string; done: true; planName: string; overview: Overview }; // 计划已保存（与 CLI 向导结束时相同）

type NodeView =
  | {
      id: string;
      kind: 'select';
      question: string;
      options: { value: string; label: string; hint?: string; disabled?: string }[];
      initial?: string;
      canBack: boolean;
    }
  | {
      id: string;
      kind: 'text';
      question: string;
      initial?: string;
      secret?: boolean;
      canBack: boolean;
    } // 校验在后端，失败时 notice 带原因并重问同一节点
  | { id: string; kind: 'confirm'; question: string; initial?: boolean; canBack: boolean }
  | {
      id: string;
      kind: 'hostPick';
      question: string;
      hosts: { id: string; address: string; hint?: string }[];
      canBack: boolean;
    };
```

- 节点需要现场添加主机时（hostPick 里没有合适的）：前端先调 `POST /api/hosts`，再回答 hostPick（后端 hostPick 节点每次都重新读主机列表）。
- 需要在本机输入的密钥（例如 Cloudflare API Token）：节点 `kind: 'text'` 且 `secret: true`，前端用密码框；后端直接存入密钥库，不写进草稿 / 日志。
- 向导会话 30 分钟无操作自动丢弃。

## 6. 运行（部署 / 续跑 / 还原）

- `POST /api/runs` `{ plan: string, action: "deploy|resume|reset" }`（`reset` 是“还原”：对计划里的每台主机跑还原，撤销本工具的改动并清除该主机的所有部署记录，**不会重新部署**，会影响同一主机上的其他计划） → `{ runId }`；已有运行 → 409 `E_RUN_ACTIVE`。
  先做与 CLI 相同的预检（preflight）；预检失败直接以 `run_end ok=false` 结束（事件里带原因）。预检的 warn 级冲突每条推一个 `warn` 事件（带建议），随后推一个 `confirm`“预检发现以上问题，继续执行？”；拒绝则 `run_end ok=false`、message“已取消”。
- `GET /api/runs/:runId/events` → **SSE**（`text/event-stream`），每条 `data:` 是一个 `UiEvent` 的 JSON；
  连接时先补发本次运行已发生的全部事件（内存缓冲，**运行期间不裁剪**），再推送新事件；每 15 秒发注释行 `: ping` 保活。运行结束后发 `run_end` 并关闭。
  每个事件带递增序号：SSE 的 `id:` 字段与事件 JSON 里的 `seq` 相同（从 1 开始）。前端可以按“清空后整体重放”或按 seq 去重。
- `POST /api/runs/:runId/reply` `{ requestId: string, value: boolean|string }` → 204（回答 confirm / ask）。
- `POST /api/runs/:runId/abort` → 202。

```ts
type UiEvent =
  | { t: 'begin'; roles: string[]; plan: string; mode?: 'deploy' | 'resume' | 'reset' }
  | { t: 'step_start'; role?: string; step: string; title: string; index: number; total: number }
  | { t: 'step_log'; role?: string; step: string; line: string }
  | {
      t: 'step_end';
      role?: string;
      step: string;
      status: 'ok' | 'satisfied' | 'not_applicable' | 'skipped' | 'failed'; // 与 core 的 StepOutcome.status 一致
      code?: string;
      message?: string;
      warnings?: string[];
    }
  | { t: 'info' | 'warn'; message: string; role?: string }
  | { t: 'agent'; role?: string; kind: string; detail: string } // AgentEvent 的脱敏摘要
  | { t: 'confirm'; requestId: string; message: string } // 等待用户回答，运行暂停
  | { t: 'ask'; requestId: string; question: string }
  | { t: 'answered'; requestId: string } // confirm / ask 已被回答（或因中止作废）；回放时前端据此不再弹窗
  | { t: 'incident'; role?: string; id: string; resolved: boolean; category?: string }
  | {
      t: 'run_end';
      mode?: 'deploy' | 'resume' | 'reset'; // 前端据此显示“还原完成 / 还原失败”
      ok: boolean;
      message?: string;
      failedRole?: string;
      failedStep?: string;
      userAction?: string;
      recoveries?: {
        role: string;
        step: string;
        verdict: string;
        summary: string;
        inherited?: boolean;
      }[];
      outputsReady: boolean;
    };
```

- `role` 为空表示单角色或全局。前端按 `role` 分栏显示每台机器的进度。
- confirm / ask 没人回答时运行一直等待；前端刷新后重连 SSE 会重新收到请求，并在其后收到对应的 `answered`（已回答的不再弹窗）。
- 对已回答 / 不存在的 requestId 调 `/reply` → 409 `E_REQUEST_GONE`。
- 步骤状态中文（照 CLI）：ok 完成、satisfied 已满足，跳过、not_applicable 不适用，跳过、skipped 未启用、failed 失败。
- 所有 UiEvent 都带 `seq: number`（上面类型省略）。

## 7. 前端页面

1. **首页 / 总览**：计划卡片（状态、拓扑、入口），主机列表，“新建部署”按钮；当前运行的入口。
2. **向导**：一步一问（与 CLI 相同的问题、默认值、“返回上一步”）；结束后显示总览（入口、端口、需要放行的端口、需要你做的事），按钮“开始部署”。
3. **运行页**：每个角色一栏：步骤列表（进行中 / 成功 / 跳过 / 失败），可展开日志；agent 排错过程单独一块；confirm / ask 弹窗；中止按钮；结束后的结果摘要与“查看客户端配置”。
4. **客户端配置**：按出口分组，每个入口：名称、协议、备用标记、二维码、复制链接按钮；文件下载。
5. **主机**：列表、添加（表单）、删除。
6. **错题本**：列表、详情、导出预览（只预览，不上传）。

技术：Vite + Preact + TypeScript，不引入大型 UI 组件库；样式自写（CSS 变量，亮 / 暗主题跟随系统）；路由用 hash 路由（`#/plans/home` 等）。
构建产物输出到 `packages/cli/dist/ui/`，随 CLI 一起发布，不需要另装。所有请求带 `X-VP-Request: 1`，cookie 自动携带（同源）。

## 8. 后端实现补充（不改变上面的契约）

- 源码在 `packages/cli/src/web/`（不是 `src/ui/`：前端构建产物输出到 `dist/ui/`，同名目录会被 Vite 清空时误删编译后的后端）。
- 运行结束后缓冲保留到下一次运行开始或 30 分钟；之后同一 runId 的 SSE 返回 404，前端改读 `GET /api/runs/:runId/log`。SSE 支持 `Last-Event-ID`（只补发之后的事件），没有该头则整体重放。
- `POST /api/runs`：`runId` 同时是编排器日志 / 事件文件名（`<runId>.log`、`<runId>.events.jsonl`），所以 `/api/runs/:runId/log` 可以直接用它读历史；`reset` 对多主机计划依次还原每台主机，只有第一台的日志文件使用该 runId。
- `deploy` 是全新运行，`resume` 从中断处继续（对应 CLI 的 `plan run` / `--resume`）；开启 CDN 且密钥库里没有 Cloudflare API Token 时，运行中推一个 `ask`（带 `secret: true`，前端用密码框），回答只进密钥库，不进事件缓冲和日志。
- `ask` 事件多一个可选字段 `secret?: boolean`。
- `incident` 事件：编排器的 Ui 接口没有这个回调，目前不推送；错题请读 `/api/incidents`。
- `POST /api/hosts`：连接测试失败时**不保存**主机（CLI 的 `host add` 会保存并提示稍后重试），返回 400 `E_SSH_CONNECT`；`privateKey` 是私钥**内容**，存入密钥库（`auth` 记为 `vault-key`，不记录文件路径）；`trustFingerprint` 与服务器实际指纹不一致返回 409 `E_HOSTKEY_MISMATCH`；主机名已存在 409 `E_HOST_EXISTS`。
- `DELETE /api/hosts/:id`：`vault-key` 主机（本工具管理的私钥是唯一凭据）需要 `?confirm=1`，否则 409 `E_CONFIRM_REQUIRED`（对应 CLI `host remove` 的确认）；该主机正被运行中的部署使用时 409 `E_RUN_ACTIVE`。
- `GET /api/state` 的主机 `auth`：`password`、`key`、`vault-key`（本工具管理的密钥）如实返回；`GET /api/plans/:name` 额外返回 `status`（同下），前端据此决定是否显示“还原”按钮（draft 不显示）。
- 计划 `status`：无部署记录 `draft`；已完成 `deployed`；有记录但未完成（失败 / 中断，可续跑）`failed`；正在运行 `running`。
- 向导：没有可选方案时 `POST /api/wizard` 返回 409 `E_NO_SCHEME`；`hostPick` 选了本计划其他角色已占用的主机、计划名在向导期间被占用，都返回 notice 并重问（极端竞态下保存时发现同名返回 409 `E_PLAN_EXISTS`）；POST 的 `mode` 忽略；`hostPick` 回答时重新读主机列表，不存在的主机返回 notice 并重问；`text` 的 `secret` 字段目前决策树里没有节点使用（Cloudflare Token 走运行时的 `ask`）。
- Host 头检查对所有请求（含静态文件、`/auth`）生效；`/api` 的检查顺序：Host 403 → cookie 401 → CSRF 403。
