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

## 6. 以后：上报服务器（未实现）

- 默认关闭，用户主动开启；开启前可以预览将要发送的内容。
- 只上报错题记录本身（已脱敏），不上报日志全文。
- 服务器聚合后由维护者统一复盘，修复随剧本新版本发布。
