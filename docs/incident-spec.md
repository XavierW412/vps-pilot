# 错题本规范

## 1. 什么时候记录

- 步骤失败且**没能修复**：记录一条 `resolved: false`。
- 步骤失败后由排错 agent **修复成功**：记录一条 `resolved: true`，包含根因和修复命令。
- 同一步骤、同一报错特征（signature）只保留一条，重复出现时 `occurrences` 加一。

记录由编排器自动完成，agent 通过 `record_incident` 工具提供根因和修复方法。

## 2. 存放位置

| 位置                          | 内容                                                    |
| ----------------------------- | ------------------------------------------------------- |
| `<数据目录>/incidents/*.yaml` | 本机产生的错题（不进仓库）                              |
| `knowledge/incidents/*.yaml`  | 维护者整理后随仓库发布的错题，所有用户的 agent 都能参考 |

数据目录：Windows `%APPDATA%\vps-pilot`，macOS `~/Library/Application Support/vps-pilot`，
Linux `~/.config/vps-pilot`。

## 3. 格式（schemaVersion 1）

定义见 `packages/core/src/incidents/book.ts` 的 `IncidentSchema`。**修改格式必须升 schemaVersion**，
因为以后会把错题上报到服务器。

```yaml
schemaVersion: 1
id: 2026-11-30-1a2b3c4d
status: new # new / verified / absorbed / wontfix
scheme: { id: single-3xui, version: 0.1.0 }
step: { key: common/init/apt-prepare, originVersion: 1.0.0 }
env: { osId: ubuntu, osVersion: "24.04", arch: amd64, virt: kvm, provider: xxx }
errorCode: E_PKG_UPDATE
signature: "E_PKG_UPDATE|apt-get update 多次失败…"
symptom: | # 失败时输出的最后 40 行（已脱敏）
  ...
resolved: true
rootCause: 软件源镜像故障
fix:
  commands: [...]
  notes: 建议在 apt-prepare 里检测并切换到官方源
occurrences: 3
absorbedIn: null # 吸收进剧本后填写，例如 common/init@1.1.0
```

## 4. 脱敏（必须）

写入前所有文本字段都经过 `scrubForIncident()`：

- 密钥值 → `{{secret:名称}}`
- IPv4 / IPv6 → `<ip>` / `<ip6>`
- UUID → `<uuid>`

**不要在错题里手动写入任何 IP、域名、密码。** 新增可能泄露隐私的字段时，必须同时扩展脱敏规则并补测试。

## 5. 复盘流程（维护者）

1. 用 `vps-pilot incidents` 查看本地错题，按 `occurrences` 和是否已解决排序处理。
2. 对每条有价值的错题，判断应该：
   - **吸收进剧本**：在对应步骤的 `step_check` / `step_apply` 里提前处理；升级模块版本；
     把错题 `status` 改为 `absorbed`，`absorbedIn` 填写版本。
   - **写进平台知识**：属于某类环境的固定特点 → `knowledge/facts/`。
   - **写进 AGENT.md 速查表**：剧本无法提前处理，但排错方法固定。
   - **wontfix**：用户环境特殊，不值得处理。
3. 有通用价值的错题复制到 `knowledge/incidents/`，随新版本发布。
4. 提交信息引用错题 id，例如 `playbook(common/init): handle stale apt index (incident 2026-11-30-1a2b3c4d)`。

## 6. 导出与上报

### 导出包（已实现）

`vps-pilot incidents export [--out <文件>] [--unresolved] [--since <日期>]` 生成一个 JSON 文件（权限 0600，
默认 `vps-pilot-incidents-<日期>.json`），用户可以检查后手动发给维护者。格式见
`packages/core/src/incidents/export.ts` 的 `IncidentBundle`（schemaVersion 1）：

```json
{
  "schemaVersion": 1,
  "kind": "vps-pilot-incidents",
  "app": { "name": "vps-pilot", "version": "0.1.0" },
  "exportedAt": "2026-12-01T00:00:00.000Z",
  "installId": "<本地随机匿名 id>",
  "playbooks": { "single-3xui": "0.1.0", "common/init": "1.0.0" },
  "incidents": ["…第 3 节格式的错题（已脱敏）…"],
  "extraRedactions": 0
}
```

- `installId`：首次使用时随机生成，存数据目录 `install-id`（0600），不含任何个人信息。
- 导出前对每条文本字段再做一遍二次脱敏（IPv4 / IPv6 / UUID / 邮箱 / 24 位以上含字母和数字的长随机串），
  有新替换时 `extraRedactions` 记录处数，预览里会提示“导出前又发现并替换了 N 处疑似敏感信息”——
  这说明写入时的脱敏有漏网，应补规则。
- 按字面去掉本机的主机信息（导出时从主机库、计划、部署状态收集，长的先替换，计入 `extraRedactions`）：
  主机地址 / id → `<host>`，SSH 用户名 → `<user>`，计划名 → `<plan>`，CDN 域名和像域名的输入值
  → `<domain>`（`realityTarget` 是公开网站，保留）；另外 `unable to resolve host <名称>` 中的名称 → `<host>`。
  - 只按整词匹配（不区分大小写，两侧不能紧挨字母、数字、`_`、`-`），避免 `archive.ubuntu.com`、`nodejs` 这类误伤。
  - 不收集：厂商（`env.provider` 是公开字段）、云镜像默认用户名（ubuntu、admin、ec2-user 等）、
    少于 4 个字符或是常见单词（main、node、relay 等）的主机 id / 计划名。
  - `env.*` 是结构化字段，不做字面量替换，只查 IP / 邮箱 / Token。
  - 含 `/` 的标准 base64 整段识别为 `<token>`（像路径的除外）。
- 二次脱敏不会误伤 systemd 单元（`wg-quick@wg0.service`）、版本写法（`pnpm@9.12.3`）和构建目标
  （`x86_64-linux-gnu`）；`key=VALUE` 只替换值。
- 不包含：日志全文、密钥库内容；主机名、地址、计划名只是“尽量去除”，**发送前请打开文件检查**。

### 预览

`vps-pilot incidents preview [--unresolved] [--since <日期>] [--json]`：只打印将要导出 / 上报的内容
（默认中文摘要：条数、方案、错误码分布、每条的步骤 / 错误码 / 特征；`--json` 输出完整 JSON），不写文件。

### 上报（已实现）

流程：启用 → 预览 → 上传 → 服务端再检查 → 维护者聚合查看 → 吸收进剧本。

1. **启用**：默认关闭。`vps-pilot telemetry enable` 先展示将要上报的内容并确认一次；设置存
   `<数据目录>/telemetry.json`（`{ enabled, endpoint?, lastUploadAt? }`）。`telemetry endpoint <https 地址|none>`
   设置服务地址（只接受 https）；默认地址 `APP_TELEMETRY_ENDPOINT` 暂为空（服务端未部署），没有地址时上报直接跳过并提示“上报服务尚未配置”。
2. **预览**：`telemetry upload --dry-run` 打印将要发送的完整 JSON（每个请求的路径和请求体），不发送任何数据。
   未开启时手动 `telemetry upload` 会先展示摘要并确认，只对这一次有效。
3. **上传**：`telemetry upload`，或部署 / 计划运行结束后（已开启且有地址）在后台自动上传——不阻塞、不影响退出码，
   失败只在 `VPS_PILOT_DEBUG` 下提示。内容是自 `lastUploadAt` 之后的错题包（`POST /v1/incidents`，
   即上面的导出包，每批 ≤ 200 条）和运行摘要（`POST /v1/telemetry`，每批 ≤ 100 条）。成功后写 `lastUploadAt`；
   网络错误 / 5xx / 429 静默放弃，下次再试；其他 4xx（含 422）不重试并把原因告诉用户。
4. **运行摘要**（`incidents/run-summary.ts`，从 `<runId>.events.jsonl` 生成）：`runId`（原 id 的哈希）、`at`、
   `scheme { id, version }`、`topology`、`features`、`roles`（数量）、`ok`、`durationSec`、`steps[{ key, status, code?, durationSec? }]`、
   `failedStep?`、`errorCode?`、`os?`。不含主机 / 计划名 / 地址 / 报错文本，只保留错误码；每个文本字段再过一遍二次脱敏，
   有替换就丢弃该字段。没有 `run_end` 的运行（预检、被中断）不上报。
5. **服务端再检查**：服务端对所有文本再查 IPv4 / IPv6 / 邮箱 / 长随机串，命中则 422 `E_SENSITIVE`，拒绝整个请求，
   返回命中的字段路径（不回显内容）。这说明客户端脱敏有漏洞，应补规则。服务端不记录来源 IP；限流按匿名 installId
   （每种上传每天 ≤ 20 次）+ 全局上限。按 (installId, 错题 id) / (installId, runId) 去重。
6. **维护者聚合查看**：`GET /v1/admin/incidents`（按 step / errorCode / signature 聚合：次数、installId 数、最近时间、
   样例 rootCause / fix）、`GET /v1/admin/runs/stats`（按方案 / 版本 / 失败步骤 / 错误码统计成功率）。需要 `ADMIN_TOKEN`。
7. **吸收进剧本**：按第 5 节的复盘流程处理，修复随剧本新版本发布；`PUT /v1/admin/manifest` 更新 manifest，
   客户端 `vps-pilot version --check`（别名 `update-check`）显示新版本、剧本更新和公告（超时 5 秒，缓存 24 小时；
   主菜单只读缓存，不发请求）。manifest 只做提示，不自动更新。
