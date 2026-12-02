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

### 上报（P10 实现，当前只有设置）

- 默认关闭，用户主动开启：`vps-pilot telemetry status|enable|disable`，设置存 `<数据目录>/telemetry.json`
  （`{ enabled, endpoint?, lastUploadAt? }`）。`enable` 前展示预览并确认一次。
- 只上报错题记录本身（已脱敏），不上报日志全文；上报内容就是上面的导出包。
- 上报服务（P10）上线后：开启状态下，在运行结束时把自上次上报以来新增 / 更新的错题打包上传，
  成功后写入 `lastUploadAt`；失败静默重试，不影响部署。当前版本开启后不会发送任何数据。
- 服务器聚合后由维护者统一复盘，修复随剧本新版本发布。
