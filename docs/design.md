# VPS 自动化搭建工具：设计讨论稿

> 状态：讨论中，未进入 MVP。本文汇总已经确定的方向和还没定下来的问题，下一个窗口从这里接着完善。
> 最后更新：2026-11-30

## 决策记录（已确定）

| #   | 决策                                              | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | 项目开源                                          | 默认不收集任何数据；以后的遥测必须由用户主动开启                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D2  | 只有一个 agent，模型由用户自己配置                | 参考 CC Switch 的做法：可以保存多个模型供应商配置，一键切换当前使用的那个，见 9.3                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D3  | VPS 前置条件 = 刚购买或刚重装系统的机器           | 只使用厂商提供的信息：IP、SSH 端口、用户名、密码或密钥。见 2.0                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D4  | 第一版支持 Ubuntu 22.04 / 24.04 和 Debian 12 / 13 | 代理场景基本都是这两个发行版，都属于 apt 系，共用同一个适配层 `lib/os/apt.sh`。其他系统以后按“系统适配层”逐步加，见 1.3                                                                                                                                                                                                                                                                                                                                                                             |
| D5  | 第一版协议只做 VLESS + Reality + Vision           | 其他协议以后加                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D6  | 开发和测试分工                                    | Claude 只负责开发（包括类型检查、单元测试）；真实 VPS 上的测试由你来做                                                                                                                                                                                                                                                                                                                                                                                                                              |
| D7  | 错题本第一版只存在本地                            | 以后加后台服务：可选遥测，把错题上报到服务器统一维护。见 3.3                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| D8  | agent 运行时用 pi 的底层库，外面加一层适配        | 见 9.2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| D9  | 先做 CLI，以后做桌面应用                          | 核心是一个 Node/TS 库，CLI 和以后的桌面端都基于同一个核心                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D10 | 3x-ui 面板只能通过 SSH 隧道访问                   | 面板只监听 127.0.0.1，不在防火墙放行面板端口。工具提供一键打开隧道的命令，其他访问方式以后再说                                                                                                                                                                                                                                                                                                                                                                                                      |
| D11 | 许可证最后再定                                    | 开源发布前确定                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D12 | 暂定名 `vps-pilot`                                | 改名时改 `packages/core/src/app.ts` 的 `APP_NAME` 和各 package.json                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| D13 | 技术栈与规范                                      | 见 `docs/conventions.md`：pnpm monorepo、TypeScript、Biome、Vitest、shellcheck；标识符英文，注释和文档中文                                                                                                                                                                                                                                                                                                                                                                                          |
| D14 | 剧本规范                                          | 见 `docs/playbook-spec.md`；错题本规范见 `docs/incident-spec.md`                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D15 | 3x-ui 固定 v3.12.0                                | 用官方安装脚本的非交互模式（`XUI_NONINTERACTIVE=1` + `XUI_*` 变量），安装脚本校验 sha256；入站通过面板 API + 专用 Token（`-tokenName vps-pilot`）创建                                                                                                                                                                                                                                                                                                                                               |
| D16 | 运行循环与开发循环分开                            | 工具内置 agent 只处理**环境问题**（apt 锁、网络、端口占用等）；判断为**剧本缺陷**时不在服务器上做变通，直接停下并标记 `playbook_bug`，交给开发循环修剧本                                                                                                                                                                                                                                                                                                                                            |
| D17 | 开发阶段用 `--no-agent` 跑真实 VPS                | 由开发会话（Claude）执行部署、盯日志、修剧本，直到跑通；之后维护者再打开 agent 测试排错能力                                                                                                                                                                                                                                                                                                                                                                                                         |
| D18 | 备份与还原                                        | 首选厂商快照或重装；工具提供基线记录（`common/baseline`）和尽力而为的还原方案（`reset`），见 docs/guides/vps-baseline.md                                                                                                                                                                                                                                                                                                                                                                            |
| D19 | 遥测                                              | 每次运行输出结构化事件流（`events.jsonl`，已脱敏），本地留存；以后由用户开启后，把事件流和错题上报到后台服务器统一分析                                                                                                                                                                                                                                                                                                                                                                              |
| D20 | 初始化基线                                        | 参考 vpsknow 教程整理，见 docs/guides/vps-baseline.md：系统更新（必要时自动重启）、按位置设时区、按内存和磁盘计算 swap、journald 上限、安全自动更新、fail2ban；防火墙默认关闭（lisa 上开启时会断开已建立的 SSH 连接，原因待查）                                                                                                                                                                                                                                                                     |
| D21 | 部署计划（Plan）是唯一的交互模型                  | 用户的选择统一存成计划文件；CLI 向导和 Web 界面只编辑计划，引擎只执行计划，交互逻辑不写两遍。见 docs/specs/next-phase.md A1                                                                                                                                                                                                                                                                                                                                                                         |
| D22 | 多主机方案 + 并行                                 | 方案由 stage 组成，同一 stage 的不同主机并行执行（例如中转机和落地机同时初始化），stage 之间顺序执行                                                                                                                                                                                                                                                                                                                                                                                                |
| D23 | 中转机只做 nftables 四层转发，不装 3x-ui          | 客户端与落地机直接完成 Reality 握手；中转机不解密、没有节点密钥，延迟最低、维护一份配置。落地机默认只接受中转机连接                                                                                                                                                                                                                                                                                                                                                                                 |
| D24 | SSH 默认：密钥登录开、关闭密码开、端口随机高位    | 默认随机 10000–19999 的端口（与 3x-ui 面板端口 20000–60000 不重叠），用户可指定任意端口（含 22 = 不改），已改过端口的主机沿用现有端口；新旧端口并存，测通后才关旧端口；连不上新端口时重试 3 次，并提示放行安全组。手写计划省略 sshPort 仍为 22（不改）                                                                                                                                                                                                                                              |
| D25 | 无人值守                                          | 只在总览页确认一次，有风险的步骤靠自动回滚 + 新连接确认保护，不再逐步确认                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D26 | 不重装的机器                                      | 先做加强备份，再按现状执行；不自动停止已有服务，冲突在总览页说明                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D27 | 图形界面                                          | 先完成计划模型、多机引擎、SSH 安全、中转落地和 CLI 向导，再做本地 Web 界面（`vps-pilot ui`，复用 core）                                                                                                                                                                                                                                                                                                                                                                                             |
| D28 | sshd 配置文件名用 01- 前缀                        | sshd 以第一次出现的值为准，云镜像的 50-cloud-init.conf 会覆盖排在后面的设置；verify 用 `sshd -T` 检查实际生效值                                                                                                                                                                                                                                                                                                                                                                                     |
| D29 | 节点 = 一个出口 + 多个入口                        | 每个出口可以有直连 Reality、经中转 Reality、CDN 备用入口；中转机也可以作为自己的出口（单独端口）。见 next-phase.md G                                                                                                                                                                                                                                                                                                                                                                                |
| D30 | IP 被墙时走 Cloudflare CDN                        | VLESS + XHTTP + TLS，域名 + 最小权限 API Token，源站证书用 Cloudflare Origin CA；作为同出口的备用入口提前配好。见 next-phase.md H                                                                                                                                                                                                                                                                                                                                                                   |
| D31 | Reality 伪装目标默认自动挑选                      | 用 RealiTLScanner 扫同网段，选非 CDN、同地区、TLS1.3+h2+X25519、低延迟的正规原站；有域名时用“偷自己”的本机站点。见 next-phase.md I                                                                                                                                                                                                                                                                                                                                                                  |
| D32 | 出口一致性                                        | 可选把出口机的 TTL、TCP 时间戳、窗口缩放调成接近 Windows；选项顺序需 eBPF，后做；客户端处理 DNS / WebRTC / 时区泄露。见 next-phase.md J                                                                                                                                                                                                                                                                                                                                                             |
| D33 | 分流全部在客户端，服务端只做安全出站              | 服务端不做任何按域名 / 地区的分流；只保留安全拦截：私有地址 / 回环 / 元数据（防 SSRF，强制）、BT 和 25 端口（默认开，可关）；关闭访问日志                                                                                                                                                                                                                                                                                                                                                           |
| D34 | 协议：VLESS Reality（TCP）+ Hysteria2（UDP）      | 只做最好的两种。hy2 用官方 apernet/hysteria 服务端，443/udp、端口跳跃、masquerade、自签证书时客户端固定证书指纹；默认 BBR，不默认 Brutal（**服务端实现、端口、跳跃的部分已被 D52 取代**）                                                                                                                                                                                                                                                                                                           |
| D35 | 单一出口身份                                      | 服务端出站固定 IPv4（UseIPv4），避免 v4 / v6 两个出口；客户端同样不走 v6 代理                                                                                                                                                                                                                                                                                                                                                                                                                       |
| D36 | 完美清单                                          | 所有细节（指纹、出口一致性、安全、hy2、客户端、运维）统一维护在 docs/specs/perfection-checklist.md，逐项标注状态                                                                                                                                                                                                                                                                                                                                                                                    |
| D37 | 出口与入口分离                                    | 每个节点固定一个出口 IP（默认主 IPv4，`sendThrough` 绑定）；IPv6、UDP（hy2）、CDN 都是同一出口的备用入口，在客户端手动选择（D41）。见完美清单第 7 节                                                                                                                                                                                                                                                                                                                                                |
| D38 | 域名用法                                          | 通配符证书（避免 CT 日志暴露子域名）、随机子域名；Reality 默认用自动挑选的邻居站点（不暴露自己的域名），hy2 与 CDN 用自己的域名（**hy2 部分已被 D52 取代：自签证书 + 客户端钉扎**）。见第 8 节                                                                                                                                                                                                                                                                                                      |
| D39 | SSH 密钥                                          | 工具自动生成，每台机器一把；主存储为本地加密密钥库；可选导出到独立目录 `~/.ssh/vps-pilot/` 并生成 ssh config。见第 9 节                                                                                                                                                                                                                                                                                                                                                                             |
| D40 | 客户端默认“国内白名单”                            | 国内直连、其余代理；规则用 MetaCubeX/meta-rules-dat（Mihomo）与 blackmatrix7（Shadowrocket），固定 commit；附 DNS 和浏览器设置说明。见第 11 节（**Mihomo 部分已实现**：rule-providers（`.mrs`）固定到 `versions.lock.yaml` 的 `client-rules.commit`，经 jsDelivr 下载，不再用 geosite.dat；Shadowrocket 未做）                                                                                                                                                                                      |
| D41 | 客户端节点全部手动选择                            | 不用 url-test / fallback 自动切换；每个出口一个 select 组列出各入口，用途组手动指定出口。避免频繁换 IP 触发风控，行为可预期（**已实现**：mihomo.yaml 与 sing-box 导出都按出口 → 入口分组，`PROXY` 手动选出口，用途组尚未做）                                                                                                                                                                                                                                                                        |
| D42 | 链式选择方案                                      | 向导是一棵决策树：每一步的选择决定下一步问什么，逐步收窄到最终方案，每步有“推荐”默认值，可以返回上一步。见 next-phase.md D                                                                                                                                                                                                                                                                                                                                                                          |
| D43 | 多模型编排开发                                    | 开发会话按 docs/ai-workflow.md 分工：Opus 规划与审查，Sonnet 实现，Haiku 搜索与跑检查；质量由规格、测试和 Opus 审查把关                                                                                                                                                                                                                                                                                                                                                                             |
| D44 | 订阅托管在 Cloudflare Worker + KV                 | 每台设备一个随机 Token 的订阅地址，按客户端返回对应格式，部署 / 换凭据后自动上传，客户端定时拉取；VPS 被墙时订阅照样可用。见完美清单第 12 节                                                                                                                                                                                                                                                                                                                                                        |
| D45 | 开源采用双仓库                                    | 现有私有仓库作为开发仓库（所有分支）；开源时新建公开仓库，GitHub Action 只把 main 和版本标签同步过去，外人只看到 main。见 git-workflow.md                                                                                                                                                                                                                                                                                                                                                           |
| D46 | 每次回复附“下一步提示”                            | 状态记录在 docs/status.yaml，`pnpm next` 打印完整提示；CLAUDE.md 规定每次回复结尾附简短提示块                                                                                                                                                                                                                                                                                                                                                                                                       |
| D47 | 部署计划存选择，不存密钥                          | `plans/<名称>.yaml` 只记录角色、主机、安全选项和输入；安全默认值即推荐配置（密钥登录、关密码、SSH 端口随机高位、fail2ban、防火墙关；向导 / deploy 生成计划时显式写入端口）。`deploy` 快捷方式也默认推荐配置                                                                                                                                                                                                                                                                                         |
| D48 | 多主机状态路径                                    | 单角色计划沿用 `deployments/<主机>/<方案>/`（兼容 show / tunnel / reset）；多角色计划用 `deployments/_plans/<计划名>/`；状态里的步骤键带角色前缀，事实按角色分开                                                                                                                                                                                                                                                                                                                                    |
| D49 | 不重装的机器：已有 3x-ui 时拒绝部署               | 预检（只读）发现已有 3x-ui 时作为 error 级冲突拦下，不默认停止或覆盖（覆盖安装可能破坏已有节点）；“接管”留到以后。本工具自己之前部署的不算冲突。其他已有服务只提示、不改动                                                                                                                                                                                                                                                                                                                          |
| D50 | 主流方案只有两种 + 可选配置 + 自动入口            | 方案由拓扑决定：single（单机直连，`single-3xui`）、relay（中转 + 落地，`relay-landing`）。可选配置：single → cdn；relay → relayOwnNode、cdn（落地机的 CDN 备用入口，不经中转）。入口按配置自动添加、用户不选：每个出口都有 Reality(TCP) + Hysteria2(UDP，与 Reality 同端口号)，cdn 开启时再加 CDN(XHTTP+TLS)。IPv6 不做。计划 schemaVersion 2（`topology`、`features`、`cdn`），v1 读取时自动迁移。见 docs/specs/schemes.md                                                                         |
| D51 | 端口全部随机高位 + 端口表                         | SSH 10000–19999（每台主机各取各的，`security.sshPorts`）；节点 / 中转 / 落地 / 中转自有节点端口 20000–29999；CDN 回源端口从 2053 / 2083 / 2087 / 2096 / 8443 随机；3x-ui 面板 40000–59999。同一台机器上的端口互不相同，冲突时在范围内顺延；用户可指定，凭证固定。端口在生成计划时分配（向导、deploy 新部署、`plan run` 读到缺端口的计划时补齐并写回），`resolveInputs` 不随机以保持确定性。见 docs/specs/schemes.md                                                                                 |
| D52 | Hysteria2 用 3x-ui 自带 hysteria 入站             | 不装 apernet 二进制：3x-ui 的 `hysteria` 入站（Xray 原生，version 2）、与 Reality 同端口号（UDP；TCP / UDP 互不冲突）、自签 ECDSA P-256 证书（10 年）、CN / SAN = Reality 伪装目标、客户端用证书指纹钉扎（pinSHA256 / mihomo fingerprint / sing-box 内嵌证书，不用 insecure）、masquerade 反代伪装目标、ALPN h3；默认不做端口跳跃、salamander 混淆、Brutal、ACME / IP 证书（以后可选）。ufw 开启时放行同端口的 UDP（common/firewall 的 `openUdpPorts`）。见 playbooks/schemes/single-3xui/README.md |
| D54 | 安全出站默认开启                                  | 出口机默认开启：拦截私有 / 回环 / 链路本地 / 元数据地址（强制，不可关）；BT 与 SMTP 端口 25 / 465 / 587（默认开，暂不可关，以后加开关）；出口指纹 TTL 128 + 关闭 TCP 时间戳（默认开，`reset` 可撤销；只用于出口机，relay 中转机传 `exitHost: false`）。通过 3x-ui 的 xray 模板实现，写回前预检、失败回滚到原模板。见 playbooks/schemes/single-3xui/README.md                                                                                                                                        |
| D55 | 后台三件套的边界                                  | 本地界面（P8，`vps-pilot ui`）= 只监听 127.0.0.1 + 一次性启动 Token → HttpOnly / SameSite=Strict 会话 cookie + Host / Origin / CSRF 检查，只是 CLI 的另一个外壳（同一决策树、同一编排器，进度经 `Ui` 接口推给前端）；常驻服务（P9）另做，不复用界面的启动 Token；服务端（P10）只接收用户主动上报的脱敏数据，不下发指令、不碰 VPS 凭据。契约见 docs/specs/ui-api.md                                                                                                                                  |
| D56 | 常驻服务只做本机轻量巡检                          | 不读密钥库、不登录 VPS；Reality 测 TCP + TLS、CDN 测 TLS + HTTPS（CF 回源失败算失败）、SSH 只测 TCP、UDP 不测；直连与 SSH 都超时而 CDN 通才报“疑似被墙”；全部失败再测参照点，参照也不通才视为本机断网。见 README 的 daemon 一节                                                                                                                                                                                                                                                                     |
| D57 | 服务端边界：只收主动上报的脱敏数据                | `packages/server`（Cloudflare Worker + D1）只收用户 `telemetry enable` 后主动上报的脱敏错题包和运行摘要（无日志全文、主机、地址、计划名、密钥）；**不记录来源 IP**，限流只按匿名 installId + 全局上限；服务端对文本再检查一次（IP / 邮箱 / 长随机串），命中则 422 拒绝整个请求且只返回字段路径；manifest 只用来**提示**，客户端从不自动更新；上报默认关闭、只接受 https；维护者接口用 `ADMIN_TOKEN`（常量时间比较）。见 packages/server/README.md                                                   |
| D58 | 一台中转 + 多个落地机                             | 中转方案支持 1 中转 + N 落地：计划用 `exits` 列出每个落地机（主机、中转端口、直连、CDN），各出口独立角色与密钥；剧本阶段支持 `forEach` 与 `${exit.*}`，转发规则按计划累加并裁剪残留，导出按出口分组。见 docs/test-reports/2026-12-03-three-vps-relay.md                                                                                                                                                                                                                                             |
| D59 | 客户端配置模板 v3：海外站点前置代理 + DNS 防泄漏  | Mihomo 模板 v3：新增 geolocation-!cn / category-ai-!cn / telegram 规则集并前置到国内规则之前；DNS 分 default / proxy-server / nameserver-policy / 经代理的 nameserver 四层，直连出站用国内 DoH；cn_ip 不解析（防泄漏，有意取舍）；规则集直连下载；PROXY 组去掉 DIRECT；开 sniffer。见 docs/guides/client-setup.md                                                                                                                                                                                   |
| D60 | 主密钥以数据目录文件为准，钥匙串只做副本          | 密钥库主密钥写在 `<数据目录>/master.key`（0600；Windows 用 icacls 收紧 ACL），重启 / 换终端都不丢；系统钥匙串（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service）只存第二份副本，Linux 上必须确认 D-Bus 里有 `org.freedesktop.secrets` 才写（否则 `@napi-rs/keyring` 会退到只在内存的内核 keyutils，重启即丢）；钥匙串条目按数据目录区分并兼容旧的全局条目；写入后读不回来就报错中止；找不到主密钥时给出恢复指引。见 packages/core/src/secrets/vault.ts                                     |
| D61 | N5/N6 拍板：IPv6 可选入口、MIT、名称与首版遥测    | 补充 D50：允许默认关闭的 IPv6 备用入口 `features.ipv6`（出口仍守 D35 仅 IPv4）；D11 许可证定为 MIT；D12/D45 正式名沿用 `vps-pilot`，双仓同步地址通过 `PUBLIC_REPO_URL` 配置；D57 首版 `APP_TELEMETRY_ENDPOINT` 保持 `undefined`（仅支持自建）。见 docs/specs/n5-n6.md                                                                                                                                                                                                                               |

## 0. 目标

用户选择一个方案，填写少量信息，系统自动调用 agent，按方案剧本通过 SSH 在 VPS 上执行，直到搭建完成并验证可用，最后输出客户端配置。

方案路线图：

1. **单机直连**（第一个方案）：一台 VPS，3x-ui 面板 + 主协议
2. 中转 + 落地：两台以上机器，中转机做转发，落地机出口
3. 其他：CDN 救急方案、多协议备用、节点批量管理等

运行环境：用户自己的电脑（Windows / macOS / Linux 通用），不绑定 WSL。

---

## 1. 剧本体系（Playbook）

### 1.1 分层：通用剧本 + 方案剧本

```
playbooks/
  common/                     # 通用剧本，所有方案复用
    probe/                    # 环境探测（只读，不改动任何东西）
    init/                     # 初始化：依赖、时区、NTP、swap、语言
    optimize/                 # 优化：BBR+fq、sysctl 网络参数、ulimit
    harden/                   # 加固：SSH 密钥登录、fail2ban（可选，高风险，单独确认）
    firewall/                 # 防火墙抽象：ufw / firewalld / nftables / iptables
  schemes/
    single-3xui/              # 方案：单机 3x-ui
      scheme.yaml
      steps/*.sh
      AGENT.md
    relay-landing/            # 以后再做
```

方案在 `scheme.yaml` 里声明引用哪些通用剧本：

```yaml
id: single-3xui
name: 单机 3x-ui 直连
hosts: [main]                 # 主机角色；中转方案写成 [relay, landing]
inputs: { ... }               # 表单字段定义（类型、默认值、校验规则）
pipeline:
  - use: common/probe         on: main
  - use: common/init          on: main
  - use: common/optimize      on: main
  - step: install-3xui        on: main
  - step: config-panel        on: main
  - step: add-inbound         on: main
  - use: common/firewall      on: main   with: { open: ["${inbound_port}"] }
  - step: verify-local        on: main
  - step: verify-from-client             # 在用户本机执行
  - step: export
```

### 1.2 步骤的约定（每个 step 都必须满足）

| 约定                            | 说明                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **幂等**                        | 先检查再执行：已安装就跳过，重复跑不会出问题。断点续跑依赖这一点                                       |
| **check / apply / verify 三段** | `check` 判断是否需要执行，`apply` 执行，`verify` 判断是否成功。verify 必须是能用机器判断的条件         |
| **结构化输出**                  | 脚本最后输出一行 JSON（`{"ok":true,"facts":{...}}`），不让 agent 去猜日志的意思                        |
| **风险等级**                    | `safe` / `normal` / `dangerous`。dangerous（改 SSH、改防火墙默认策略、重启）必须用户确认，并带自动回滚 |
| **超时**                        | 每步声明超时，避免卡死                                                                                 |
| **版本锁定**                    | 3x-ui、xray 等组件锁定版本号，升级走单独的流程                                                         |

### 1.3 系统适配层

剧本步骤里不直接写 `apt`、`ufw` 这类和系统绑定的命令，而是调用适配层的函数（例如 `pkg_install`、`fw_allow`、`svc_restart`）：

```
playbooks/lib/os/
  ubuntu.sh        # 第一版只有这一个
  debian.sh        # 以后加
  rhel.sh          # 以后加（Alma/Rocky）
```

探测阶段识别出系统后加载对应的适配文件。以后支持新系统时，主要工作是新增一个适配文件，再在该系统上跑通错题本；不需要每个方案都复制一份剧本。只有差异确实很大的步骤，才写成 `step.<os>.sh` 的形式单独覆盖。

### 1.4 防失联机制（很重要）

改 SSH 端口、开启防火墙、禁用密码登录这类操作，一旦出错就连不上机器了。

- 执行前先在 VPS 上安排一个**定时回滚任务**（例如用 `systemd-run --on-active=5min` 在 5 分钟后恢复原配置）
- 改完后用**新开的 SSH 连接**验证能登录，验证通过再取消回滚任务
- 全程保留原来的那条 SSH 会话不断开

---

## 2. VPS 前置信息怎么获取

原则：**能自动探测的绝不让用户填；只有机器内部看不到的才问用户。**

### 2.0 前提假设（D3）

VPS 是刚买或刚重装的，用户手里只有厂商提供的信息。常见有两种情况：

- **root + 密码**（大多数 VPS 厂商）：第一版必须支持密码登录。连上后可以选择生成专用密钥、改为密钥登录
- **普通用户 + 密钥**（例如 AWS 的 `ubuntu` 用户、Oracle 等云厂商）：需要支持 sudo 提权

因为是全新系统，不考虑“已经装了其他面板或服务”的冲突情况。探测阶段一旦发现系统不干净，直接提示“请先重装系统”，不去兼容。

### 2.1 用户必须填写的（最少）

| 字段        | 说明                      |
| ----------- | ------------------------- |
| IP / 主机名 |                           |
| SSH 端口    | 默认 22                   |
| 用户名      | root 或有 sudo 权限的用户 |
| 认证方式    | 私钥（推荐）或密码        |

### 2.2 用户可选填写的（填了更好，不填就用默认值或探测）

| 字段                                       | 为什么系统自己拿不到                                               |
| ------------------------------------------ | ------------------------------------------------------------------ |
| 厂商 / 是否有安全组                        | 云厂商的安全组在机器外部，机器内部看不到，只能从外部测试端口来推断 |
| 每月流量配额、带宽                         | 用来调优 TCP 缓冲区、提醒流量用量                                  |
| 用户所在地区和运营商（电信 / 联通 / 移动） | 影响线路判断和端口选择                                             |
| 用途（日常 / 流媒体 / AI 服务 / 游戏）     | 影响是否需要检测 IP 质量和解锁情况、是否需要 UDP 协议              |
| 使用的客户端                               | 决定导出什么格式                                                   |

### 2.3 自动探测的（common/probe，只读）

| 类别            | 探测内容                                                              | 用途                                                          |
| --------------- | --------------------------------------------------------------------- | ------------------------------------------------------------- |
| 系统            | 发行版和版本、内核、架构（amd64/arm64）、init 系统                    | 判断是否支持、选安装包                                        |
| 虚拟化          | KVM / Xen / OpenVZ / LXC（`systemd-detect-virt`）                     | **OpenVZ/LXC 不能自己改内核参数，BBR 可能开不了**，要提前告知 |
| 资源            | CPU、内存、磁盘、是否有 swap                                          | 内存太小要先加 swap                                           |
| 网络            | 公网 IPv4/IPv6、是否 NAT 机（只开放部分端口）、默认网卡、MTU          | NAT 机只能用指定的端口段                                      |
| 端口            | 已被占用的端口                                                        | 避免冲突                                                      |
| 已有环境        | 是否已装 x-ui / xray / nginx / docker / 其他面板                      | 冲突检测，决定是覆盖还是复用                                  |
| 防火墙          | 是哪种、当前规则                                                      | 选择对应的防火墙实现                                          |
| 时间            | 时钟偏差                                                              | **Reality 等协议对时间敏感**，偏差大会连不上                  |
| IP 质量（可选） | 归属地、ASN、IP 类型（机房 / 家宽）、黑名单、流媒体和 AI 服务解锁情况 | 用途是流媒体或 AI 时才检测                                    |
| 线路（可选）    | 回程路由（例如 CN2 GIA / CMI / 9929），可用 nexttrace 检测            | 判断线路质量，仅供参考                                        |

### 2.4 从国内测试（关键）

工具运行在用户自己的电脑上，如果用户在国内，**用户本机就是天然的国内探测点**：

- 测 SSH 端口和候选端口的 TCP 连通性
- 判断 IP 是否已经被墙（ping 和所有端口都不通，但从海外能通）
- 部署后用真实的客户端配置测一次端到端可用性和速度

还可以辅助接入第三方多地拨测（例如 itdog 这类服务），但不作为必需。

---

## 3. 错题本（Incident Book）

### 3.1 流程

```
执行步骤失败
   │
   ├─ 1. 先查错题本：有没有相同“报错特征”的已知问题？
   │      有 → 按记录的修复方法处理（仍需执行 verify 验证）
   │      无 → agent 在允许范围内诊断、修复
   │
   ├─ 2. 修复成功 → 写一条错题记录（状态：new）
   │
   └─ 3. 定期复盘（人 + 开发期的 agent）
          → 把高频问题“吸收”进剧本（例如在 check 里提前处理）
          → 错题状态改为 absorbed，并注明吸收进了哪个剧本版本
```

**运行时的 agent 不能直接修改剧本**，只能写错题记录。修改剧本必须经过人审核（或在开发窗口里用 Claude Code 生成修改，你确认后提交）。这样剧本始终是可信、可复现的。

### 3.2 一条错题记录的结构

```yaml
id: 2026-11-30-001
status: new # new / verified / absorbed / wontfix
step: common/init
env: # 环境指纹，用来判断别的机器是否会遇到同样的问题
  os: debian-11
  virt: lxc
  provider: xxx
signature: "E: Unable to locate package ..." # 归一化后的报错特征（去掉 IP、时间等）
root_cause: 软件源过期 / 缺少 universe 源 / ...
fix:
  commands: [...] # 实际执行的修复命令
  verified: true
occurrences: 3 # 命中次数，用来决定优先吸收哪些
absorbed_in: null # 例如 playbooks/common/init@v1.3
```

### 3.3 演进路线（D7）

| 阶段   | 错题本存在哪                         | 谁来复盘                                                     |
| ------ | ------------------------------------ | ------------------------------------------------------------ |
| 第一版 | 只存在用户本地 `~/.<app>/incidents/` | 你自己用 Claude Code 复盘，修改剧本后提交                    |
| 以后   | 本地 + 可选上报到后台服务器          | 服务器端聚合所有用户的错题，维护者统一复盘，剧本随新版本发布 |

为了以后能平滑接入上报，第一版就要做到：

- 错题记录的格式**一开始就固定并带版本号**（`schema_version`），以后上报直接用这个格式
- 记录里**只保存脱敏后的内容**：IP、域名、UUID、密钥、密码、用户名、主机名统一替换成占位符；报错特征做归一化处理
- 上报功能必须由用户主动开启，开启前可以预览将要发送的具体内容（项目开源，隐私需要透明）
- 剧本要有版本号，错题记录里注明发生在哪个剧本版本，这样服务器端才能判断某个问题是否已经修复

### 3.4 知识分两类

- `knowledge/incidents/`：错题本，记录具体发生过的问题
- `knowledge/facts/`：平台知识，例如“某厂商默认开了安全组”、“某系统默认用 firewalld”、“LXC 不能开 BBR”。agent 执行时按需读取

---

## 4. 端口与被墙应对策略

不要简单认为“高位端口更好”。实际情况是：

- **Reality 用 443 往往最自然**，因为它就是模拟访问正常 HTTPS 网站。但 443 也最容易被重点关注
- 某些地区或运营商对非标准端口有 QoS 限速或封锁，表现因地区而异

所以要设计成一个**按顺序尝试的策略**，不能写死：

```
1. 部署前：从用户本机测试候选端口（443、8443、2053、2083、随机高位等）的 TCP 连通性
2. 部署后：用真实配置做端到端测试
3. 失败时按顺序降级：
   a. 换端口（443 → 常用 HTTPS 备用端口 → 随机高位）
   b. 换传输方式（TCP+Vision → XHTTP）
   c. 换 UDP 系协议（Hysteria2，可配合端口跳跃）
   d. IP 已经被墙 → 走 CDN 方案（VLESS+XHTTP/WS+TLS 套 Cloudflare），或提示用户更换 IP
4. 测试结果写入该 VPS 的档案，并汇入错题本和平台知识
```

部署之后可以选择开启**定期健康检查**：从用户本机定时探测，发现被墙就提醒或自动切换备用协议。

---

## 5. 协议选择

### 5.1 主流协议对比（截至 2026 年）

| 协议                             | 底层      | 特点                                                           | 适合场景                             | 3x-ui 支持                         |
| -------------------------------- | --------- | -------------------------------------------------------------- | ------------------------------------ | ---------------------------------- |
| **VLESS + Reality + Vision**     | TCP       | 不需要域名和证书；模拟真实网站的 TLS，抗检测能力强；当前最主流 | **默认首选**                         | ✅                                 |
| **VLESS + XHTTP + Reality**      | TCP/H2/H3 | Xray 新推的传输方式，流量特征更分散                            | 主协议的备用，或 Vision 被针对时使用 | ✅                                 |
| **VLESS + XHTTP/WS + TLS + CDN** | TCP       | 走 Cloudflare 等 CDN，IP 被墙也能用；需要域名                  | 救急、IP 被墙                        | ✅                                 |
| **Hysteria2**                    | UDP/QUIC  | 弱网和丢包环境下速度好，支持端口跳跃；部分运营商会限制 UDP     | 线路较差、追求速度                   | 新版 wiki 已列出，入站完整度待实测 |
| **TUIC v5**                      | UDP/QUIC  | 与 Hysteria2 类似                                              | 同上                                 | ❌（需要 sing-box）                |
| **AnyTLS**                       | TCP       | sing-box 生态的新协议，主要用来对抗 TLS-in-TLS 检测            | 备选                                 | ❌（需要 sing-box）                |
| **Shadowsocks 2022**             | TCP/UDP   | 简单、性能好，但直接对国内暴露容易被识别                       | **中转到落地之间的内部链路**         | ✅                                 |
| Trojan、VMess                    | TCP       | 老协议，已不推荐用于直连                                       | 兼容老客户端                         | ✅                                 |

### 5.2 建议

- **第一个方案**：VLESS + Reality + Vision 作为主协议，可选勾选 XHTTP + Reality 作为备用入站（同样在 3x-ui 内完成）
- **Hysteria2**：先实测 3x-ui 当前版本的入站支持情况。如果不完善，单独做一个用 sing-box 实现的通用剧本
- **TUIC / AnyTLS**：需要 sing-box，等有了 sing-box 剧本再加。也可以考虑 s-ui（sing-box 的面板）作为另一种方案的基础
- **Reality 伪装目标（dest/SNI）的选择**很影响效果：要求支持 TLS 1.3 和 H2，并且离 VPS 网络位置近。可以在 VPS 上跑扫描工具（例如 RealiTLScanner）自动挑选，不要所有人都用同一个热门网站

---

## 6. 节点优化

| 项               | 内容                                                                  |
| ---------------- | --------------------------------------------------------------------- |
| 拥塞控制         | BBR + fq（需要 KVM 一类的虚拟化）                                     |
| TCP 参数         | 根据带宽和 RTT 计算缓冲区大小（BDP），而不是套用固定的“优化脚本”      |
| Reality 伪装目标 | 自动扫描挑选，见 5.2                                                  |
| 出站优化         | IPv4/IPv6 优先级；IP 质量差时可选 WARP 出站，用于流媒体和 AI 服务分流 |
| 路由规则         | 屏蔽 BT、国内 IP 直连等（服务端和客户端两侧）                         |
| DNS              | 服务端 DNS 设置                                                       |
| 优化后验证       | 优化前后各测一次速度，有数据对比，没有提升就回滚                      |

---

## 7. 客户端配置输出

| 格式                         | 对应客户端                                          | 说明                                                                                     |
| ---------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 分享链接 + 二维码            | v2rayN、v2rayNG、Shadowrocket 等                    | 通用格式                                                                                 |
| **Mihomo (Clash Meta) YAML** | Clash Verge Rev、FlClash、Clash Meta for Android 等 | **原版 Clash 已经停止维护，并且不支持 Reality、Hysteria2**，所以导出要以 Mihomo 格式为准 |
| sing-box JSON                | sing-box 官方客户端、Karing 等                      |                                                                                          |
| 订阅链接                     | 以上全部                                            | 3x-ui 自带订阅服务；也可以由本工具生成。订阅地址本身也是敏感信息                         |

Clash 配置用模板生成：节点 + 代理组（自动测速选择、故障转移）+ 规则集。规则模板单独维护。

---

## 8. 密钥与凭据管理

### 8.1 需要管理的东西

| 类别        | 例子                                                 | 来源                           |
| ----------- | ---------------------------------------------------- | ------------------------------ |
| 访问凭据    | SSH 私钥 / 密码                                      | 用户提供，或由工具生成专用密钥 |
| 面板凭据    | 3x-ui 用户名、密码、端口、访问路径                   | 工具随机生成                   |
| 协议密钥    | UUID、Reality x25519 密钥对、shortId、Hysteria2 密码 | 工具生成                       |
| 外部令牌    | Cloudflare API Token（CDN 方案和证书申请用）         | 用户提供                       |
| LLM API Key | 各模型服务的密钥                                     | 用户提供                       |

### 8.2 建议的设计

- 定义一个 `SecretStore` 抽象接口，可以替换不同实现：
  - **默认实现**：本地加密文件（例如 age 加密），主密钥存放在系统钥匙串里（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service）
  - **可选实现**：1Password CLI、Bitwarden CLI，适合已经在用密码管理器的用户
- **密钥绝不发给 LLM**：剧本和工具参数里使用占位符 `{{secret:panel_password}}`，由工具层在执行时替换；命令输出返回给 agent 前先打码
- 可选：为每台 VPS 生成专用的 ed25519 密钥，装好公钥并确认能用密钥登录后，再询问用户是否禁用密码登录（属于 dangerous 操作，走第 1.3 节的防失联流程）
- 导出：支持加密备份和恢复，换电脑时不丢失

---

## 9. Agent 运行时：Claude Code / Agent SDK vs pi

### 9.1 对比

| 维度           | Claude Agent SDK（Claude Code 内核）                                                                                | pi（earendil-works/pi，原 badlogic/pi-mono）                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 开源           | SDK 可用，但 Claude Code 本体不开源                                                                                 | MIT 开源                                                                                      |
| 模型           | 只能用 Claude（官方 API / Bedrock / Vertex）                                                                        | 多家模型：Anthropic、OpenAI、Google、DeepSeek、OpenRouter、本地模型等                         |
| 国内可用性     | **需要能访问 Anthropic API，但搭代理本来就是为了解决访问问题，这里有“先有鸡还是先有蛋”的问题**                      | 可以接入国内能直接访问的模型                                                                  |
| 自带能力       | 很完整：权限系统、hooks、子 agent、skills、MCP、上下文压缩                                                          | 刻意保持精简，核心小，靠 TypeScript 扩展补充功能                                              |
| 可嵌入性       | SDK 模式可以嵌入                                                                                                    | 分层清楚：`pi-ai`（统一的模型接口）、`pi-agent-core`（agent 循环 + 工具调用），可以只用底层库 |
| 长期风险       | 官方维护，稳定，但版本迭代快、行为会随版本变化；分发给他人使用时受 Anthropic 条款约束（每个用户需要自己的 API Key） | 社区规模较小，依赖少数维护者；项目已改过一次名和包 scope，说明还在快速变化                    |
| 我们的实际需求 | 我们不是在“写代码”，而是让 agent 调用几个固定的工具，Claude Code 的大部分能力用不上                                 | 正好合适                                                                                      |

### 9.2 建议：自己掌控编排，agent 运行时可替换

**关键决定：剧本、状态、工具、密钥、错题本都放在我们自己的编排器里，agent 运行时只是其中一个可替换的组件。**

```ts
interface AgentRuntime {
  run(task: StepTask, tools: Tool[], ctx: Context): AsyncIterable<AgentEvent>;
}
// 实现一：PiRuntime（默认）
// 实现二：ClaudeAgentSdkRuntime（可选）
```

- **运行时默认用 pi 的底层库**（`pi-ai` + `pi-agent-core`）：支持多种模型，国内用户能用；开源，出问题可以自己修；我们的需求本来就很窄
- **开发和维护阶段用 Claude Code**：写剧本、复盘错题本、生成剧本修改。两者分工不冲突
- 因为有适配层，哪天 pi 停止维护，或者想换回 Claude Agent SDK，只需要改一个适配器
- 依赖锁定具体版本，因为 pi 的包名已经变过一次

### 9.3 模型供应商配置（D2，参考 CC Switch）

- 用户可以保存多个**供应商配置**，例如：

  ```yaml
  - id: deepseek
    type: anthropic-compatible   # 或 openai-compatible / anthropic / openai / google
    base_url: https://...
    api_key: "{{secret:provider.deepseek}}"   # 存在 SecretStore 里，不写明文
    model: xxx
  ```
- 一键切换当前使用的供应商，切换后从下一个步骤开始生效
- 内置常用供应商的预设（官方 Anthropic / OpenAI、国内常见的几家、OpenRouter），用户只需要填 Key；也可以自定义兼容接口
- **提供“测试连接”功能**：除了测试能否连通，还要测试**工具调用是否正常**。agent 完全依靠工具调用工作，不支持工具调用或者调用不稳定的模型不能用
- 文档里维护一份“已验证可用的模型”列表

### 9.4 Agent 的权限边界

- 只暴露自定义工具：`remote_exec`、`upload`、`run_step`、`probe_from_client`、`ask_user`、`record_incident`
- 不暴露本地 shell
- 危险命令黑名单 + dangerous 步骤必须用户确认
- 每个步骤限制 agent 最多重试几次、最多消耗多少 token，超出就停下来问用户
- 完整记录审计日志（命令、输出、agent 的判断理由），敏感信息打码

---

## 10. 其他需要考虑的点（之前没提到）

1. **工具自用还是分发给别人？** 这决定了 LLM Key 由谁提供、界面要做到什么程度、许可协议、是否需要账号体系
2. **从国内 SSH 到 VPS 的连通性**：22 端口有时会被干扰，SSH 本身要设置超时和重连，必要时提示用户使用厂商的 VNC 控制台
3. **多台 VPS 的档案管理**：每台机器一份档案（探测结果、已部署方案、端口、到期时间、流量），支持重新部署、卸载和回滚
4. **卸载 / 回滚剧本**：每个方案都要有对应的卸载步骤
5. **Dry-run 模式**：先展示将要执行的所有命令，确认后再执行
6. **面板安全**：3x-ui 面板直接暴露在公网会被扫描，历史上也出过漏洞。默认建议只通过 SSH 隧道访问面板，或者至少使用随机端口 + 随机路径 + 强密码，并及时更新
7. **证书**：TLS/CDN 方案需要域名和 ACME 证书（Cloudflare DNS 验证）
8. **剧本测试**：需要真实的 systemd 环境。用本地虚拟机（例如 Multipass）或便宜的按小时计费 VPS，按系统矩阵测试（Debian 11/12/13、Ubuntu 22.04/24.04、Alma/Rocky 9）
9. **支持的系统范围**：第一版建议只支持 Debian/Ubuntu，其他系统在探测阶段直接提示不支持
10. **组件升级**：3x-ui 和 xray 的升级单独做成剧本，升级前先备份数据库
11. **部署后的长期监控**：被墙检测、流量统计、到期提醒（可选）
12. **合规提醒**：在界面上提示用户遵守所在地和 VPS 所在地的法律法规及厂商服务条款

---

## 11. 待确认的问题

已解决：开源（D1）、界面形式（D9）、SSH 密码登录（支持，见 2.0）、面板访问方式（D10）、模型配置（D2）、协议范围（D5）。

剩余问题，都不影响开工：

- [ ] 项目正式名称（当前目录叫 `wps_proxy`）
- [ ] 许可证（D11，发布前确定）
- [ ] 密钥存储：第一版先只做“本地加密文件 + 系统钥匙串”，密码管理器以后再接
- [ ] 导出格式优先级：默认分享链接 + 二维码 + Mihomo YAML，sing-box JSON 次之
