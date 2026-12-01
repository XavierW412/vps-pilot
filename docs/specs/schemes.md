# 方案、可选配置与自动入口

> 对应决策：D50（主流方案 + 可选配置 + 自动入口）、D51（端口全部随机高位）。
> 计划模型与向导见 [next-phase.md](next-phase.md)（A1、D、G、H）。

## 1. 两种主流方案

方案由**拓扑**决定（`schemeForTopology`），计划文件里的 `scheme` 字段必须与 `topology` 一致：

| 拓扑 `topology` | 方案 `scheme`   | 机器                            | 说明                                                                      |
| --------------- | --------------- | ------------------------------- | ------------------------------------------------------------------------- |
| `single`        | `single-3xui`   | 1 台（角色 `main`）             | 单机直连，推荐                                                            |
| `relay`         | `relay-landing` | 2 台（角色 `relay`、`landing`） | 客户端连中转机，出口 IP 是落地机；剧本已在 P2 接入（relay-landing 0.2.0） |

## 2. 可选配置与自动入口

`features`（计划里的布尔开关）决定有哪些**入口**。入口是客户端连接节点的一种方式，用户不直接选。
每个出口（出口 IP 所在的机器）都有 Reality（TCP）+ Hysteria2（UDP，**端口号与 Reality 相同**）；
`cdn` 开启时再加一个 CDN（XHTTP + TLS）入口。IPv6 不做。

| 拓扑   | 可选配置       | 自动添加的入口（`entriesFor`）                                                                                     |
| ------ | -------------- | ------------------------------------------------------------------------------------------------------------------ |
| single | （无）         | `main-reality`（TCP）、`main-hysteria2`（UDP），端口都是 `inboundPort`                                             |
| single | `cdn`          | 上面两个 + `main-cdn-xhttp`（客户端连 Cloudflare 域名 443，回源 `cdnPort`）                                        |
| relay  | （无）         | `landing-reality-via-relay`、`landing-hysteria2-via-relay`：客户端连中转机 `relayPort`，转发到落地机 `landingPort` |
| relay  | `cdn`          | 再加 `landing-cdn-xhttp`：落地机的 CDN 备用入口，**不经中转**，回源 `cdnPort`                                      |
| relay  | `relayOwnNode` | 再加 `relay-reality-own`、`relay-hysteria2-own`：中转机自己的节点，端口 `relayOwnPort`（≠ `relayPort`）            |

`cdn` 需要 `cdn.domain`（托管在 Cloudflare 的域名）和本机密钥库里的 Cloudflare API Token
（`cloudflare/api-token`，权限：Zone:Read、DNS:Edit、SSL and Certificates:Edit、Zone Settings:Read；
由 CLI 在执行前让用户在本机输入，加入 Redactor，不进日志、不给模型）。Token 是否存在不在 `validatePlan` 里检查。

模板作用域：`${features.cdn}`、`${features.relayOwnNode}`（取值 `'true'` / `'false'`）。

## 3. 端口表

所有端口默认随机高位，用户可以指定；凭证（密码、UUID 等）固定生成。

| 用途                      | 输入名（scheme inputs）         | 默认                                       |
| ------------------------- | ------------------------------- | ------------------------------------------ |
| SSH                       | `security.sshPort` / `sshPorts` | 10000–19999 随机（沿用主机现有非 22 端口） |
| single 节点 Reality + Hy2 | single-3xui `inboundPort`       | 20000–29999 随机                           |
| relay 中转对外 TCP + UDP  | relay-landing `relayPort`       | 20000–29999 随机                           |
| relay 落地节点 TCP + UDP  | relay-landing `landingPort`     | 20000–29999 随机                           |
| relay 中转自有节点        | relay-landing `relayOwnPort`    | 20000–29999 随机，≠ `relayPort`            |
| CDN 回源                  | 两个方案的 `cdnPort`            | 2053 / 2083 / 2087 / 2096 / 8443 随机      |
| 3x-ui 面板                | secrets `panelPort`             | 40000–59999 随机（只影响新生成）           |

- 输入定义用 `random: { min, max }` 或 `choices: [...]`（只用于 `port` 类型），不再写固定默认值。
- **分配时机**：向导生成计划时、`deploy` 快捷方式新部署时、`plan run` 读到缺端口的计划时（补齐并写回计划文件）。
  续跑沿用上次的 inputs。`resolveInputs` 遇到缺值只报“缺少端口 X”，不随机（保持确定性）。
- **同机不冲突**：同一台机器上的所有端口（含该主机的 SSH 端口）互不相同；冲突时在范围内顺延
  （random 到 max 后回绕，choices 按列表循环）。不同机器的端口可以相同。
- 只分配**当前会用到**的端口：没开 cdn 时没有 `cdnPort`，没开 relayOwnNode 时没有 `relayOwnPort`；
  `resolveInputs` / `validatePlan` 也只要求这些端口有值（旧部署状态里没有 `cdnPort` 也能续跑）。
- **已部署的机器不换端口**：分配前先用同主机同方案上次部署状态的 inputs 补缺（用户显式值优先），没有上次值才随机；
  `deploy`（含 `--fresh`）、向导新建计划、`plan run` 补端口都遵守。v1 的 `single-3xui` 计划省略 `inboundPort` 时，迁移补回旧默认 443。
- **每台主机的 SSH 端口**：`security.sshPort` 是默认值，`security.sshPorts[主机 id]` 覆盖；
  某台主机的实际端口 = `sshPorts[id] ?? sshPort`。`${security.sshPort}` / `${security.sshPortChanged}` 按当前主机取值。
- `cdnPort` 必须是 Cloudflare 支持的 HTTPS 端口（443 / 2053 / 2083 / 2087 / 2096 / 8443）。
- 总览页的“需要放行的端口”按机器列出 TCP / UDP（含 SSH）；CDN 回源端口标注“只需对 Cloudflare 开放”。

## 4. 方案的能力声明（capabilities）

`scheme.yaml` 的 `capabilities: { features: [...], protocols: [...] }` 声明剧本**目前真正实现**的可选配置和协议（默认空）。
当前 `single-3xui`（0.8.0）是 `protocols: [reality, hysteria2, cdn-xhttp]`、`features: [cdn]`；`relay-landing`（0.4.0）是 `protocols: [reality, hysteria2, cdn-xhttp]`、`features: [cdn, relayOwnNode]`：

- `entriesFor` / `openPorts` 只生成方案声明的协议（Reality、Hysteria2 同端口号走 UDP、CDN XHTTP 入口）。
- 向导里方案没声明的可选配置，“是”选项禁用并提示“下一版提供”；`validatePlan` 拒绝方案没声明的 `features`。
- 没声明 cdn 时不要求、也不提示 Cloudflare Token。
- P3 已加入 Hysteria2（3x-ui 自带 hysteria 入站，自签证书 + 指纹钉扎，见 `playbooks/schemes/single-3xui/README.md`）；P4 已加入 CDN（`playbooks/schemes/single-3xui/README.md` 的“CDN 备用入口”）：plan.cdn 另有可选 `setSslStrict`（默认 false：SSL 模式不是 Full (strict) 时只提示，不擅自修改整个域名的设置）。

## 5. validatePlan 的规则（节选）

- `topology` 与方案一致（`single` 方案有 1 个角色，`relay` 有 2 个；已知方案 id 必须与拓扑对应）；`relayOwnNode` 只用于 relay；`cdn=true` 必须有 `cdn.domain`。
- 每台机器上的端口（SSH + 节点）互不相同；端口与 SSH 端口不同；`sshPorts` 只能含计划里的主机。
- 改 SSH 端口（任一主机非 22）需要 `sshKeyLogin`。

## 6. 扩展预留（本次不实现）

出口类型 × 入口提供方的组合方式，以后按这个思路扩展，计划模型里的 `features` / 入口表保持可加：

| 组合            | 出口              | 入口提供方           | 说明                                        |
| --------------- | ----------------- | -------------------- | ------------------------------------------- |
| 中转 + 单独 IP  | 落地机上的单独 IP | 中转机               | 同一台落地机多个出口 IP，各自一组端口与入口 |
| 机场 + 单独 IP  | 单独 IP 的 VPS    | 第三方机场（入口）   | 机场提供入口，出口是自己的 VPS（链式代理）  |
| 机场 + 落地 VPS | 落地 VPS          | 机场节点作为前置代理 | 客户端 → 机场 → 落地 VPS，工具只部署落地机  |

届时 `Entry` 增加“入口提供方”维度（自建中转 / CDN / 第三方），`openPorts` 只统计自己管理的机器。
