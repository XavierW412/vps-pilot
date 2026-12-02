# 剧本编写规范

剧本（playbook）是本项目的核心资产：编排器按剧本执行，agent 只在失败时介入。
**剧本必须稳定、可复现、可重复执行。** 本文是编写和修改剧本时必须遵守的规则。

## 1. 目录结构

```
playbooks/
  versions.lock.yaml        # 外部组件版本锁定 + 支持的系统列表
  AGENT.md                  # 通用排错指南（给 agent 看）
  lib/
    common.sh               # 步骤运行时：输出协议、vp_main、通用工具函数
    os/apt.sh               # 系统适配层：Ubuntu / Debian
  common/<模块>/            # 通用模块，可被任何方案引用
    module.yaml
    <step>.sh
  schemes/<方案>/
    scheme.yaml             # 方案：输入、密钥、pipeline
    AGENT.md                # 方案专属排错指南
    steps/<step>.sh
knowledge/
  facts/                    # 平台知识（固定特点）
  incidents/                # 已整理、随仓库发布的错题
```

方案里需要 TypeScript 参与的部分（生成复杂 JSON、本地动作）放在
`packages/core/src/schemes/<方案>.ts`，并在 `schemes/index.ts` 里导入。

## 2. 步骤脚本的结构

每个步骤是一个 bash 片段，定义三个函数：

```bash
# shellcheck shell=bash
# 一句话说明这个步骤做什么；列出用到的输入变量。

step_check() {   # 可选。返回 0 = 已经满足，跳过 apply
  ...
}

step_apply() {   # 必需（除非 check 永远为真）。执行变更
  ...
}

step_verify() {  # 必需。用机器可判断的条件确认成功，失败就 vp_fail
  ...
}
```

执行顺序（由 `vp_main` 控制）：`check` 为真 → `verify` → 结果 `satisfied`；否则 `apply` → `verify` → 结果 `ok`。

### 必须遵守

| 规则                                                                                                                                                        | 原因                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **幂等**：重复执行不出错、不重复变更                                                                                                                        | 断点续跑、agent 重跑都依赖它                                                                      |
| **verify 必须真正检查结果**，不能只是 `true`（纯探测步骤除外）                                                                                              | 否则失败会被带到后面的步骤                                                                        |
| **非交互**：任何可能读 stdin 的子进程都加 `</dev/null`                                                                                                      | 脚本本身通过 stdin 传给 bash，子进程读 stdin 会“吃掉”脚本                                         |
| **不要在 `$(...)` 里调用 `vp_fail`**                                                                                                                        | 子 shell 里的 exit 不会结束步骤                                                                   |
| **管道里不要让下游提前退出**：不用 `\| grep -q`、`\| head`、`awk '{…; exit}'`；改成 `\| grep … >/dev/null`、`awk 'NR == 1'`、`awk '… && !f {print; f = 1}'` | 下游提前退出时上游收到 SIGPIPE（退出码 141），`pipefail` 会让整个步骤失败。单元测试会扫描所有脚本 |
| **函数最后一条不要写 `[[ 条件 ]] && 命令`**                                                                                                                 | 条件不成立时函数返回 1，步骤会被判失败。用 `if` 写                                                |
| 失败用 `vp_fail E_XXX "说明"`，错误码全大写、`E_` 开头                                                                                                      | 错题本按错误码匹配                                                                                |
| 不适用的情况（例如容器无法开 BBR）用 `vp_not_applicable "原因"`                                                                                             | 不算失败，后续步骤继续                                                                            |
| 和发行版有关的命令（包管理、防火墙）只能调用适配层函数                                                                                                      | 以后加新系统时剧本不用改                                                                          |
| 下载外部脚本或文件必须**固定版本 + 校验 sha256**                                                                                                            | 防止被篡改或悄悄变化                                                                              |
| 通过 shellcheck（`pnpm lint:sh`）                                                                                                                           |                                                                                                   |

### 可用的变量（由编排器注入）

| 前缀       | 来源                                               | 例子                                    |
| ---------- | -------------------------------------------------- | --------------------------------------- |
| `IN_*`     | 方案输入（用户填写）                               | `IN_INBOUND_PORT`                       |
| `FACT_*`   | 之前步骤输出的事实                                 | `FACT_OS_ID`、`FACT_VIRT_CONTAINER`     |
| `WITH_*`   | pipeline 里 `with:` 传入的参数                     | `WITH_OPEN_TCP_PORTS`                   |
| `SECRET_*` | 密钥库里的值（**不会出现在日志和给模型的内容里**） | `SECRET_PANEL_PASSWORD`                 |
| `VP_*`     | 运行信息                                           | `VP_STEP_ID`、`VP_MODE`、`VP_STATE_DIR` |

camelCase 名称会转换成大写下划线：`inboundPort` → `IN_INBOUND_PORT`。

### 输出协议

| 函数                    | 输出                         | 含义                              |
| ----------------------- | ---------------------------- | --------------------------------- |
| `vp_fact key value`     | `::fact::key=value`          | 记录事实，后续步骤可读 `FACT_KEY` |
| `vp_warn msg`           | `::warn::msg`                | 警告，不影响结果                  |
| `vp_fail CODE msg`      | `::error::CODE::msg`         | 失败                              |
| `vp_not_applicable msg` | `::result::not_applicable`   | 不适用                            |
| （vp_main 自动输出）    | `::result::ok` / `satisfied` | 成功                              |

其余输出都视为普通日志。

### 常用工具函数（lib/common.sh）

`vp_log`、`vp_retry 次数 间隔 命令…`、`vp_wait_until 超时 间隔 命令…`、`vp_have 命令`、
`vp_port_listening 端口 [地址]`、`vp_schedule_rollback 名称 秒 命令…`、`vp_cancel_rollback 名称`。

## 3. 风险等级与防失联

| 等级        | 含义                                  | 编排器的处理                                           |
| ----------- | ------------------------------------- | ------------------------------------------------------ |
| `safe`      | 只读                                  | 直接执行                                               |
| `normal`    | 有变更，但不会导致失联                | 直接执行                                               |
| `dangerous` | 可能导致失联（防火墙、SSH、网络配置） | 不逐步确认（D25 无人值守）；必须满足下面三条防失联要求 |

`dangerous` 步骤**必须**：

1. 在变更前用 `vp_schedule_rollback` 安排自动回滚；
2. 后面紧跟本地动作 `ssh-recheck`（用新连接确认能登录）；
3. 再跟一个取消回滚的步骤。

参考 `common/firewall`。

## 4. module.yaml / scheme.yaml

字段定义见 `packages/core/src/playbook/types.ts`（zod schema，加载时校验）。要点：

- 步骤 id 用 kebab-case；全局键为 `<模块或方案>/<步骤>`。多主机方案的状态里再加角色前缀：`landing:common/init/upgrade`。
- 步骤可写 `estimateSec`（典型耗时，总览页估算总时间用）。
- `when:` 为假时整个模块（或步骤）跳过，例如 `when: ${security.firewall}`。
- 方案的 `secrets:` 声明需要生成的密钥（token / hex / uuid / port / x25519），首次部署时生成，之后保持不变。
  多主机方案的每个密钥必须写 `on: <角色>`，只注入到该角色的脚本。`on` 可以是数组（`on: [relay, landing]`）：每个角色各生成一份，名字相同、值不同，各存 `deploy/<该角色主机>/<方案>/<名>`，只注入该角色（日志脱敏占位符同名时写成 `{{secret:角色.名}}`）。
- 方案的 TypeScript 钩子（`registerSchemeHooks` 的 `extraSecrets`）按**步骤来源方案**（`use:` 的步骤用被引用方案的钩子）查找，并收到步骤的 `with` 参数；复用步骤的参数化约定：脚本优先读 `WITH_*`，没有再退回 `IN_*`。
- 本地动作（`on: local`）可用 `secretsOfRole(ctx, 角色)` 读取其他角色的密钥；远程脚本只会拿到本角色的密钥。

- 方案的 `inputs:` 里 `type: port` 的输入可以写 `random: { min, max }`（缺值时在范围内随机）或
  `choices: ["2053", ...]`（从候选里随机），不要再写固定 `default`。端口由编排侧的 `allocatePorts` 在生成计划时分配
  （同机不冲突、沿用上次部署的端口），`resolveInputs` 只对**当前拓扑和已开启的可选配置会用到**的端口要求有值
  （例如 `cdnPort` 只在 `features.cdn` 时需要）。
- 方案的 `capabilities:` 声明剧本**目前真正实现**的东西：`features`（`cdn` / `relayOwnNode`）和 `protocols`
  （`reality` / `hysteria2` / `cdn-xhttp`），默认都是空。入口、向导选项、总览按它过滤，`validatePlan` 会拒绝方案没声明的可选配置；
  剧本加入对应功能时再把声明打开。

### 模板作用域

| 写法                      | 含义                                                                                                                                                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `${inputs.x}`             | 方案输入                                                                                                                                                                                                    |
| `${facts.x}`              | 当前主机的事实                                                                                                                                                                                              |
| `${facts.<角色>.x}`       | 其他角色的事实（第一段是角色名时按角色解析）；路径末尾加 `?`（`${facts.relay.x?}`）表示事实缺失时取空串，不报错                                                                                             |
| `${host.address}`         | 当前主机：`id` / `address` / `sshPort` / `username`                                                                                                                                                         |
| `${hosts.<角色>.address}` | 指定角色的主机，字段同上                                                                                                                                                                                    |
| `${security.x}`           | 部署计划的安全选项：`sshKeyLogin` / `disablePassword` / `sshPort` / `fail2ban` / `firewall`，以及派生的 `sshPortChanged`；`sshPort` / `sshPortChanged` 按**当前主机**取值（`sshPorts[主机 id] ?? sshPort`） |
| `${features.x}`           | 部署计划的可选配置：`cdn` / `relayOwnNode`，值为 `'true'` / `'false'`，例如 `when: ${features.cdn}`                                                                                                         |
| `${exit.x}`               | 当前出口（落地机）的属性：`id` / `role` / `host` / `address` / `relayPort` / `direct` / `cdn`；多出口方案里每个落地机不同。没有出口的方案里没有这个作用域                                                   |
| `${plan.exits}`           | 本次计划的全部出口清单（`对外端口 落地机IP 落地机端口`，分号分隔）；用于按计划裁剪历史残留的转发规则                                                                                                        | （中转机的转发规则以**当前计划**为准：同一台中转机跑另一个计划会覆盖它） |
| `${lock.a.b}`             | `versions.lock.yaml`                                                                                                                                                                                        |

### 多主机方案（stage）

```yaml
hosts: [relay, landing] # 角色：kebab-case，不能重复，不能叫 local
pipeline:
  - stage: prepare
    on: [relay, landing] # 不同主机并行；同一主机内顺序执行
    modules:
      - module: common/init
  - stage: landing
    on: landing
    when: ${inputs.x} # stage 级条件，与步骤自己的 when 同时生效
    steps:
      - use: single-3xui/add-inbound # 复用其他方案的步骤，只能覆盖 with / when
        with:
          inboundPort: ${inputs.landingPort}
  - stage: finish
    on: local # 只能放本地动作
    steps:
      - step: export
        title: 导出客户端配置
        local: export-reality
  - stage: relay
    on: relay
    forEach: landing # 角色组里的每个角色各跑一次（多出口方案）；参数里用 ${exit.*} 取当前出口
    steps:
      - step: relay-forward
        title: 配置转发
        script: steps/relay-forward.sh
        with:
          listenPort: ${exit.relayPort}
          landingAddress: ${exit.address}
```

模板值不要写进流式映射（`{ a: ${x} }`），`${` 里的花括号会被 YAML 当成映射边界；用块状写法或加引号。

- stage 之间顺序执行；一台主机失败时，其他主机跑完当前 stage 再停。
- 同一个方案的 pipeline 要么全用旧写法（视为一个 stage，`on` 为第一个角色），要么全用 stage，不能混用。

## 5. 版本

- 每个模块和方案都有 `version`（semver）。**修改脚本行为时必须升版本号**：
  修复问题升 patch，新增步骤或参数升 minor，不兼容的变化升 major。
- 错题记录会记下发生时的版本，用来判断问题是否已经修复。

## 6. 组件升级（例如 3x-ui）

1. 阅读新版本的 release notes 和安装脚本的变化（尤其是非交互参数、API 变化）。
2. 更新 `versions.lock.yaml` 的版本号和安装脚本的 sha256。
3. 升级相关方案的版本号。
4. 在 Ubuntu 22.04 / 24.04、Debian 12 / 13 上各跑一次完整部署（由维护者在真实 VPS 上测试）。

## 7. 新增系统支持

1. 新建 `lib/os/<family>.sh`，实现与 `apt.sh` 同名的函数。
2. 在 `common/probe/system.sh` 里识别该系统并输出对应的 `os_family`。
3. 在 `versions.lock.yaml` 的 `supportedOs` 里加入已验证的版本。
4. 只有确实差异很大的步骤，才写 `<step>.<family>.sh` 单独覆盖（目前尚未需要，编排器支持时再加）。
