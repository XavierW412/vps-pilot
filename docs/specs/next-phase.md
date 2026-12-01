# 下一阶段设计：部署计划、多机并行、SSH 安全、中转落地、向导与 Web 界面

> 写于 2026-11-30。下一个开发会话从这里开工，按“实施顺序”逐项完成，每完成一项更新 docs/roadmap.md。
> 相关决策：docs/design.md D21–D28。

## 0. 总体顺序

```
A 部署计划 + 多主机并行引擎 ──┬── B SSH 安全（密钥登录 / 关闭密码 / 可选改端口）
                             ├── C 中转 + 落地（剧本已写好，接入引擎）
                             └── D CLI 向导（基于部署计划） ── E 本地 Web 界面
另：F 不重装系统的机器（现状模式）随 A 一起做
```

每个阶段都要：单元测试 + shellcheck + 在 lisa（或新 VPS）上用 `--no-agent` 跑通，再更新测试记录。

---

## A. 部署计划 + 多主机并行引擎

### A1. 部署计划（Plan）

用户的所有选择统一成一份可保存的计划，CLI 向导和 Web 界面都只编辑它，引擎只执行它。
保存在 `<数据目录>/plans/<名称>.yaml`，不含任何密钥。

```yaml
schemaVersion: 1
name: hk-relay-us-landing
scheme: relay-landing # 或 single-3xui
hosts: # 角色 → 主机 id（hosts.json 里的）
  relay: hk-1
  landing: lisa
systemState: # 每台机器：fresh（刚重装）/ existing（不重装，先备份）
  hk-1: fresh
  lisa: fresh
security:
  sshKeyLogin: true
  disablePassword: true
  sshPort: 22 # 不是 22 时走“改端口”流程
  fail2ban: true
  firewall: false # 根因查明前默认关闭（测试记录问题 3）
inputs: # 方案输入（scheme.yaml 的 inputs）
  relayPort: "443"
  landingPort: "443"
  realityTarget: www.microsoft.com
options:
  agent: true # 失败时是否调用排错 agent
```

- 类型定义：`packages/core/src/plan/types.ts`（zod），`plan/store.ts` 读写，`plan/validate.ts` 做跨字段校验
  （例如 disablePassword 需要 sshKeyLogin；角色必须齐全；同一主机不能同时担任两个角色）。
- `Orchestrator.run(plan)` 取代 `deploy(opts)`；旧的 `deploy` 内部转成单主机计划，CLI 参数保持兼容。
- security 选项决定是否插入 `common/ssh-key`、`common/sshd-harden`、`common/firewall`、改端口模块
  （以 `when:` 条件实现，模板里可读 `${security.xxx}`）。

### A2. 多主机方案语法

见 `playbooks/schemes/relay-landing/scheme.draft.yaml`：

- 顶层 `hosts: [relay, landing]` 声明角色；
- pipeline 由 **stage** 组成：`on: <角色>`、`on: [角色...]`（并行）或 `on: local`；
- stage 内是 `modules:`（引用通用模块）或 `steps:`（方案步骤，或 `use: 其他方案/步骤` 复用）；
- 模板新增作用域：`${hosts.<角色>.address}`、`${facts.<角色>.<key>}`、`${security.<key>}`；
- secrets 增加 `on: <角色>`：只注入到该角色的脚本；
- 步骤全局键带角色前缀：`landing:common/init/upgrade`。

单主机方案（single-3xui）继续可用：没有 stage 的旧写法视为一个 stage、`on: main`。

### A3. 执行模型

```
for stage in pipeline:            # stage 之间顺序执行
  并行 for role in stage.on:      # 同一 stage 的不同主机并行
    for step in steps:            # 同一主机内顺序执行
      runStep(hostCtx[role], step)
```

- 每个角色一个 `HostRunContext`（自己的 SSH 连接、事实、日志前缀），共享同一个 `RunRecorder`（日志行带 `[角色]`）。
- 事实存储改为 `state.facts[role][key]`；脚本里本主机事实仍是 `FACT_*`，其他角色的通过 `with:` 模板传入。
- 并行中一台失败：另一台**跑完当前 stage 再停**（不打断正在执行的步骤），整体结果为失败，状态可续跑。
- 状态文件（D48）：单角色计划沿用 `deployments/<主机>/<方案>/state.json`；多角色计划用 `deployments/_plans/<计划名>/state.json`（主机 id 不能叫 `_plans`）。
- UI：`stepStart/stepEnd` 增加 `role` 参数；CLI 用分组显示两台机器各自的进度。

### A4. 无人值守（减少确认）

- 只在**总览页**确认一次（列出每台机器要做的事、哪些是有风险的步骤、预计时间）。
- 之后不再逐步确认：dangerous 步骤都有自动回滚 + 新连接确认（`yes` 默认为真）。
- 只有两种情况会中途停下问人：agent 的 `ask_user`，以及 agent 想执行“需确认”的命令（可在计划里设置 `options.agentConfirm: false` 改为一律拒绝）。

### F. 不重装的机器（systemState: existing）

- probe 增加“现状盘点”：已有的 Web 服务、占用的端口、已有的面板 / xray / sing-box、防火墙状态、Docker。
- baseline 在 existing 模式下额外备份：`/etc/ssh`、`/etc/ufw`、`/etc/nftables.conf`、已有面板的数据库（如有）。
- 冲突策略（写进总览页让用户确认）：
  - 端口被占用 → 换端口或停止；不自动停别人的服务；
  - 已有 3x-ui → M1 直接拦下（D49：先自行备份卸载或换机器），选项“接管”（沿用其数据库，只新增我们的入站）留作后续；
  - reset 只撤销本工具做的改动，不碰原有服务。

---

## B. SSH 安全

剧本已写好：`playbooks/common/ssh-key`、`playbooks/common/sshd-harden`（见各自 README）。待实现：

1. 本地动作 `ssh-keygen`：ssh2 `utils.generateKeyPairSync('ed25519')`，私钥存 `host/<id>/ssh-private-key`（OpenSSH 格式），
   公钥作为 `SECRET_SSH_PUBLIC_KEY` 注入（Redactor 注册私钥）。
2. 本地动作 `ssh-key-switch`：用私钥新建连接 → 成功后 `HostRecord.auth` 增加 `'vault-key'`（私钥在密钥库里，不是文件路径），
   输出事实 `ssh_key_verified=1`；`sshTargetFor` 支持 vault-key。
3. `ssh-recheck` 已支持；sshd-harden 的 verify 使用 `sshd -T`。
4. 改 SSH 端口（`security.sshPort != 22`）新模块 `common/ssh-port`：
   1. 先算出**当前实际端口集合 OLD**（`sshd -T` 的 port 行；socket-dropin 模式读 `systemctl show ssh.socket -p Listen`），
      保存到状态目录（重跑沿用）；机器可能已改过端口，所以 OLD 不一定是 22。
      `00-vps-pilot-port.conf` 写 OLD ∪ {新}（每个一行 `Port`），reload / restart ssh.socket；放行 fail2ban / ufw（若开启）；
      生效后若实际端口集合里多出我们没写的端口（其他配置里的 `Port`），报 `E_SSH_PORT_OTHER_CONFIG` 并恢复配置；新端口已在 OLD 里则无需改端口；
   2. 本地动作：从本机连新端口；**连不上就停下提示去云厂商安全组放行**（needs_user），不关旧端口；
   3. 连上后去掉 OLD 里的端口（只留新端口），安排回滚（恢复 OLD ∪ {新}）→ reload → 新连接确认 → 取消回滚；更新本地 HostRecord.sshPort 和 fail2ban。
5. 导出私钥：`vps-pilot host export-key <id>`（写到用户指定路径，0600），方便用户自己 ssh。

---

## C. 中转 + 落地

剧本已写好：`playbooks/schemes/relay-landing/`（`scheme.draft.yaml` + 两个步骤脚本 + README）。待实现：

- 引擎支持 A2/A3 后改名为 `scheme.yaml`；
- `client-probe` / `export-reality` 支持 `with.server`、`with.port`（导出地址为中转机）；
- 验证分两层：中转机 → 落地机（relay-forward 的 verify 已做）；本机 → 中转机（client-probe）；
- reset 增加：删除 `vps-pilot-relay`、`vps-pilot-landing-allow` 服务和 `/etc/vps-pilot/*.nft`、`90-vps-pilot-forward.conf`；
- 以后可选：多落地机 / 多中转机、中转到落地之间加密（SS2022 / VLESS）用于线路不可信的场景。

---

## D. 向导：链式选择（决策树，D42）

每一步只问一个问题，选择决定下一步问什么，逐步收窄到最终方案；每步有“推荐”默认值，可以随时返回上一步。
Web 界面使用同一棵决策树（树定义放在 core，CLI 与 Web 只负责渲染）。

```
1 几台机器？
  ├─ 一台 ─────────────────────────────▶ 拓扑 = 单机
  └─ 两台 ─▶ 1a 中转机也要自己的节点吗？ ─▶ 拓扑 = 中转 + 落地（± 中转自有节点）
2 给每个角色选主机（列表 / 现场添加）
  └─ 每台：刚重装 / 不重装（先备份）
3 入口（同一个出口的多条入口，客户端手动选择）
  ├─ Reality / IPv4（必选）
  ├─ 有 IPv6？（自动探测）─▶ 加 Reality / IPv6 入口？
  ├─ 加 Hysteria2（UDP）入口？
  └─ 有 Cloudflare 域名？─▶ 加 CDN 入口？ ─▶ 选域名 / 输入 API Token（本机输入，存密钥库）
4 出口
  ├─ 用途：日常 / AI / 流媒体（决定 IP 质量检查的严格程度）
  └─ 出口指纹调成接近 Windows？（推荐：是）
5 安全
  ├─ 推荐配置（密钥登录、关闭密码、SSH 端口随机高位 10000–19999、fail2ban、安全出站）─▶ 直接下一步
  └─ 自定义 ─▶ 逐项选择（改 SSH 端口 / 防火墙 / BT 与 25 端口拦截）
6 客户端
  └─ 选导出格式：Mihomo / 小火箭 / 通用链接（可多选）
7 总览页：每台机器要做什么、有风险的步骤、需要你自己做的事、预计时间 ─▶ 确认一次 ─▶ 无人值守执行
```

实现：`packages/core/src/wizard/`（节点定义：问题、选项、推荐值、条件、写入计划的哪个字段），
单元测试覆盖每条路径都能生成合法的部署计划。

**实现状态（M1）**：已实现节点：拓扑（两台为禁用项，M3 提供）、方案（单一可选时自动跳过）、
各角色主机（列表 / 现场添加）、每台主机系统状态、方案输入、安全（推荐 / 自定义逐项）、失败时 agent 排错、计划名称；
总览页含自动回滚保护标注、预计时间、需要你做的事、冲突与预检失败（blocking 时不允许执行）。
**留到 M2**：IPv6 入口、Hysteria2、CDN 入口、出口用途与指纹、客户端导出格式、BT / 25 端口拦截。
代码：`packages/core/src/wizard/`（tree / runner / overview），CLI 渲染在 `packages/cli/src/wizard.ts`。

命令：`vps-pilot new`（走决策树生成计划并执行）、`vps-pilot plan list|show|run <名称>`；`deploy` 保留为快捷方式。

---

## E. 本地 Web 界面

- `vps-pilot ui`：在 127.0.0.1 随机端口启动 HTTP 服务并打开浏览器；一次性访问 Token 防止本机其他程序调用。
- 后端：直接调用 core（计划读写、主机管理、执行、事件流）；进度通过 SSE 推送 `RunRecorder` 的事件。
- 前端：一个单页应用（向导 + 进度 + 结果 + 主机 / 模型供应商管理 + 错题本），打包进 cli 包，不需要单独安装。
- 不做账号体系、不对外监听；以后需要桌面应用时用 Electron / Tauri 包一层。

---

## 测试要求

- 引擎：用假 SSH（`SshSession` 接口 mock）跑多主机 stage，验证并行、失败传播、续跑、事实跨角色引用。
- 剧本：shellcheck；拼接后 `bash -n`；relay-forward 的 nft 规则用 `nft -c` 在 CI（Ubuntu runner，需要 sudo）校验。
- 真机：lisa 作为落地机 + 一台新 VPS 作为中转机，`--no-agent` 跑通后再开 agent 测排错。

---

## G. 节点 = 一个出口 + 多个入口

用户关心的是“出口 IP”，入口可以有多条。计划里用 `nodes` 描述：

```yaml
nodes:
  - name: us-landing # 出口：落地机
    exit: landing
    entries:
      - type: reality-relay # 经中转（中转机 443 → 落地机 443）
      - type: reality-direct # 直连落地机（落地机只放行中转时自动关闭）
      - type: cdn-xhttp # Cloudflare CDN 备用入口（需要域名）
  - name: hk-relay # 出口：中转机自己（可选）
    exit: relay
    entries:
      - type: reality-direct
        port: 8443 # 中转机 443 已用于转发，自己的节点换端口
```

- 中转机自己的节点：中转机也装 3x-ui（单独端口），复用 single-3xui 步骤；`relay-forward` 的端口与之不冲突即可。
- 导出：每个入口一个客户端节点，Mihomo 里按出口分组（`select` 手动选择，D41），组内列出该出口的各个入口。

## H. Cloudflare CDN 备用入口（IP 被墙时，不管线路，只要出口）

- 协议：**VLESS + XHTTP + TLS**（Reality 不能过 CDN）。端口用 Cloudflare 支持的 HTTPS 端口：443 / 2053 / 2083 / 2087 / 2096 / 8443。
- 需要：托管在 Cloudflare 的域名 + 最小权限 API Token（Zone.DNS 编辑 + 源站证书），存本地密钥库。
- 步骤：
  1. 本地动作：用 API 创建 `<子域名>` 的 A 记录（橙色云朵代理开启）；SSL 模式要求 Full (strict)；
  2. 本地动作：申请 Cloudflare Origin CA 证书（15 年），证书和私钥作为密钥注入；
  3. 落地机：写入证书（0600），3x-ui 新增 XHTTP + TLS 入站（与 Reality 入站不同端口）；
  4. 可选：该端口只放行 Cloudflare 的 IP 段（官方列表，固定版本）；
  5. 验证：本机通过域名访问（经 CDN）完成 TLS 握手并收到 xray 的响应。
- 客户端：地址填域名（或 Cloudflare 优选 IP，`host`/`sni` 为域名）；导出时注明“备用 / 慢速”。
- 中转机被墙时同理：落地机的 CDN 入口不经过中转机，直接可用。

## I. Reality 伪装目标加固

规则（写进 reality-target 步骤的 verify）：

| 要求                                                                                     | 原因                                                       |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 非 CDN 原站：目标域名解析出的 IP 不属于 Cloudflare / Akamai / Fastly / CloudFront 等 ASN | CDN 域名的证书和你的 VPS IP 网段对不上，容易被主动探测识别 |
| 与 VPS 同地区，最好同 ASN / 同网段                                                       | IP 与 SNI 的地理和网络位置一致                             |
| TLS 1.3 + h2 + X25519                                                                    | Reality 的要求                                             |
| 证书域名确实解析到该 IP，主页不跳转到其他域名                                            | 跳转和证书不一致都是破绽                                   |
| 从 VPS 握手延迟低（同机房通常 < 5ms）                                                    | 回源延迟过高会被时序分析识别                               |
| 排除大品牌、政府、金融等敏感站点                                                         | 降低被重点关注的概率                                       |

实现：

- `realityTarget: auto`（新默认）：在 VPS 上运行 XTLS 官方 **RealiTLScanner**（固定版本 + sha256）扫描本机同网段，
  得到候选域名 → 逐个检查上表 → 按延迟排序选第一个；结果和备选写入事实，总览页可以改。
- `realityTarget: self`（有域名时的满分方案）：VPS 本机跑一个 nginx 小站（127.0.0.1:8443，真实证书），Reality 的 target 指向它，
  SNI 用自己的域名（A 记录指向 VPS、**不开** CDN 代理）。SNI、证书、IP 完全一致。
- 手动指定仍然支持，但同样要通过上表检查（不通过时警告，而不是静默接受）。

## J. 出口一致性（1ms.dog 之类检测）

网站看到的 TCP 连接由出口 VPS（Linux）发起，所以 **TCP/IP 层指纹是 Linux**；浏览器的 TLS、HTTP/2 指纹端到端透传，本来就是 Windows。

服务器端（新模块 `common/exit-fingerprint`，可选，目标配置 `windows`）：

| 项         | Linux 默认         | 调整为                            | 说明                                                |
| ---------- | ------------------ | --------------------------------- | --------------------------------------------------- |
| 初始 TTL   | 64                 | 128（`net.ipv4.ip_default_ttl`）  | 最显眼的差异，改后多数检测判为 Windows              |
| TCP 时间戳 | 开                 | 关（`net.ipv4.tcp_timestamps=0`） | Windows 默认不带；对性能影响很小                    |
| 窗口缩放   | 7–9（随 tcp_rmem） | 8（调 tcp_rmem 上限）             | 接近 Windows                                        |
| 选项顺序   | mss,sok,ts,nop,ws  | Windows：mss,nop,ws,nop,nop,sok   | sysctl 改不了，需要 eBPF 改写 SYN（高级选项，后做） |

- 只影响出口机器自己发起的连接；中转机只转发，不需要改。
- 如实告诉用户：TTL + 时间戳 + 窗口缩放能让大多数检测判为 Windows；选项顺序和握手时延（RTT）无法通过 sysctl 完全伪装。

客户端（导出说明 + Mihomo 配置）：

- DNS：fake-ip + 远程解析，避免 DNS 泄露；
- WebRTC：浏览器关闭或限制 WebRTC（扩展 / 设置），否则会暴露真实 IP；
- 时区和语言：浏览器时区和出口 IP 所在地一致（时区不一致是常见的检测项）；
- 用 1ms.dog / browserleaks 复查，结果写进测试记录。
