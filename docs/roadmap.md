# 路线图与进度

**每个开发会话开始时先读这里，结束时更新这里。**

## 当前状态（2026-12-01，M2 + M3 核心开发完成，等待统一真机测试）

**本轮“先把核心做出来，最后统一真机测试”**（计划见 docs/specs/schemes.md 与 design.md D50–D57）：

- 已合并（M2）：P1 方案模型与端口（#13）、P5 安全出站（#14）、P2 中转 + 落地（#15）、P3 Hysteria2（#16）、P4 CDN 备用入口（#17）、P7 错题本导出（#18）、P6 客户端导出 v2（#19）
- 已合并（M3）：P10 服务端后台 + 主动上报 + 版本提示（#20，D57）、P9 常驻服务 `vps-pilot daemon`（#21，D56）、P8 本地 Web 界面 `vps-pilot ui`（#22，D55）
- 交接记录：docs/handoffs/2026-12-01-m3-p8-p10.md（P8–P10 部分由 Antigravity 会话接力开发）
- **接手的 agent（Claude Code / Antigravity / pi）先读根目录 `AGENTS.md`，再读 `docs/handoffs/next-agent-brief.md`（当前任务）**
- 已合并（真机测试后）：多出口中转（#32，D58）、客户端配置模板 v3（#33，D59：分流 + DNS 防泄漏，设置指引 docs/guides/client-setup.md）
- 已知问题（2026-12-02）：`~/vps-pilot-3vps` 的密钥库主密钥只存在系统钥匙串，现已读不到，三台测试 VPS 的 SSH 私钥无法导出
- 2026-12-03 已修（待合并）：主密钥持久化（#35，D60）、关密码登录前先交付私钥 + 自动交付包（#36）、口令加密的备份 / 恢复（#37）、API Key 与私钥逐行打码（#38）、命令行先确认指纹再发密码（#39）
- 第 4 批可靠性已修：4.1 relay-forward 先校验后替换（#41，已合并；校验失败时旧转发表 / 旧服务不动；替换失败先恢复旧规则，恢复不了报 E_RELAY_RECOVER 并保留 .bak 备份）
- 第 4 批可靠性已修：4.2 还原不再误报「还原完成」（#43，已合并；verify 真查四张 nftables 表、四个服务、FORWARD 规则、三类 ufw 放行规则、两个内核参数；删表失败不再被吞；残留的表 / 服务会主动清理，不再“已满足”就跳过）
- 节点 N1 可靠性收尾已完成（PR #46–#50）：4.3 落地放行先校验后替换（#46）、4.4 防火墙 SSH 端口不默认 22（#47）、4.5 持久回滚定时器（#48）、4.7 3x-ui 版本锁补面板包与 Xray sha256（#49，需真机验证安装）、4.9 时区探测改用 HTTPS（#50）
- 节点 N2 客户端导出已完成（PR #51–#58）：sing-box 1.12+ 完整配置、CDN 端口与指纹统一、跳过空出口组与输出 README、按用途分组、小火箭 `.conf` 与客户端兼容矩阵、规则集可用性 CI 与可选广告拦截
- 节点 N3 网页界面与巡检已完成（PR #59–#62）：服务器信息页与 zip/私钥二次确认下载（#59）、Reality 巡检措辞修正（#60）、daemon 临时路径提醒与 `referenceHosts` 入口（#61）、界面 `state.json` 损坏提示与二次确认还原清理（#62）
- 节点 N4 订阅托管已完成（PR #63）：Cloudflare Worker + KV 托管、按设备独立 Token 与吊销/轮换、部署后自动同步、支持 Mihomo v3 / sing-box 1.12+ 完整配置 / Base64 分享链接分发（待真机试订阅 3.3）
- 下一步：统一真机测试（新 VPS 单机；新 VPS 中转 + lisa 落地；界面走完整流程；Windows / macOS 常驻服务）

里程碑重排：**M2 = 方案 + 中转 + 入口 + 安全出站 + 客户端导出 + 错题本（P1–P7）**，**M3 = 界面 + 常驻服务 + 服务端（P8–P10）**；
原 M3（中转 + 落地）并入 M2，原 M5（图形界面）并入 M3。M1 的真机验证项仍保留在下面。

### 已完成

- 工程：pnpm monorepo（core + cli）、TypeScript 7、Biome、Vitest、shellcheck、GitHub Actions CI
- 剧本运行时：输出协议、check/apply/verify、错误码、自动回滚工具函数；单测扫描禁止“管道下游提前退出”
- 系统适配层：apt（Ubuntu 22.04 / 24.04，Debian 12 / 13）
- 通用模块：probe、baseline（基线备份）、init（软件源、升级、必要时重启、基础包、按位置设时区、时间同步、按配置计算 swap、journald 上限、安全自动更新）、
  optimize（bbr）、security（fail2ban）、firewall（默认关闭，带自动回滚）
- 方案：single-3xui v0.2.0（23 步）、reset（按基线撤销改动）
- 编排器：断线自动重连、失败即时写入状态和错题、Ctrl+C 保存进度、`--from / --only / --resume / --fresh / --input`
- 记录：带时间戳的完整运行日志 + 结构化事件流 `events.jsonl`（为遥测做准备）
- agent：先分类（environment / playbook_bug / needs_user），剧本缺陷不在服务器上做变通；系统目录写入需确认；断线不空转
- CLI：deploy、reset、exec、host（add / list / test / trust / password / remove）、provider、tunnel、show、schemes、incidents
- 文档：每个模块的 README、初始化基线清单（docs/guides/vps-baseline.md）
- **M1（PR #5–#9）**：
  - 部署计划（`plans/<名称>.yaml`，不含密钥）+ 多主机方案语法（stage / on / use / secrets.on / estimateSec）
  - 多主机并行引擎：stage 顺序、同 stage 并行，一台失败其他跑完本 stage；状态 v2；agent 只能用本角色密钥
  - SSH 安全：密钥登录（私钥只在本地密钥库）、关闭密码登录、改 SSH 端口（按当前实际端口集合，带回滚）、`host export-key`
  - 不重装的机器：只读预检 + 冲突检测、加强备份、reset 不碰原有服务（D49：已有外来 3x-ui 时拦下）
  - 链式向导 `vps-pilot new`：总览页只确认一次，之后无人值守；`plan list|show|run|remove`
  - 防失联：回滚计时中失败、新连接确认失败都不交给 agent；agent 禁止动回滚任务
  - `pnpm check` 与 CI 增加 CLI 启动冒烟检查

### 待验证（需要真实 VPS）

M1 完成标志（维护者，记录到 docs/test-reports/，格式见 docs/test-feedback.md）：

- [ ] lisa 重装后 `vps-pilot new` → 单机 + 推荐配置 → 总览确认一次 → 无人值守跑完（2026-12-01：等价计划在未重装的 lisa 上跑通，保留密码登录，见 docs/test-reports/2026-12-01-lisa-m1.md）
- [ ] 结束后 `host list` 显示密钥登录（✅ 2026-12-01）；关闭密码后只接受 publickey（✅ 2026-12-01）；`ssh -o PubkeyAuthentication=no root@<ip>` 被拒绝；`host export-key lisa` 导出的私钥能登录
- [ ] 改 SSH 端口（自定义安全选 2222）：新旧同时监听 → 测通 → 关 22（✅ 2026-12-01 全新 lisa 通过）；再改一次（2222 → 3333）不失联（✅ 2026-12-01）
- [ ] `sshd_config` 里留一行 `Port 22` 时改端口：提前停下并恢复（E_SSH_PORT_OTHER_CONFIG）
- [ ] 不重装模式：预检冲突展示；ufw 已开启时节点端口被放行，reset 只撤销本工具的规则
- [ ] 部署中途中断（Ctrl+C / 断网）后 `plan run <名称> --resume` 能续跑
- [ ] Ubuntu 24.04（ssh.socket）上改端口

- relay-landing（P2）：Docker 使用 nftables 后端时，`iptables -S FORWARD` 检测不到 FORWARD DROP（脚本会判为不需要放行，转发可能被拦）；`ufw route allow` 之后 `ufw status` 里 `ALLOW FWD` 行的输出格式需要真机确认（`fw_route_allows` 按 `IP 端口/协议 ALLOW FWD` 匹配）。
- relay-landing（多出口）：一台中转 + 多台落地机已实现并真机验证（2026-12-02：QQG 中转 + RackNerd / 丽萨 两个落地，9 条入口全部实测通），见 docs/test-reports/2026-12-03-three-vps-relay.md；待验证：还原后重装、Windows / macOS 客户端、向导里选多个出口。
- single-3xui（单机）：Ubuntu 22.04（重装）上 41 步跑通（Reality + Hysteria2 + CDN 备用入口）；Cloudflare Origin CA 证书与橙云 A 记录实测可用；`add-hysteria2` 的面板 JSON 形态缺陷已修（single-3xui 0.9.1 / relay-landing 0.5.1）；导出的 mihomo 配置缺 `support-x25519mlkem768` 导致 Reality 连不上（xray 26.x 只接受 X25519MLKEM768 混合握手）已修，见 docs/test-reports/2026-12-02-lisa-single.md。待验证：`reset` 后重装、Ubuntu 24.04 / Debian、Windows / macOS 客户端。
- daemon（P9）：Windows 计划任务（UTF-16LE XML + VBS 无黑窗口、开机/登录自启与重启恢复）及 macOS LaunchAgent（bootstrap / bootout、KeepAlive 恢复与桌面通知）真机验证。
- daemon（P9）：Windows 卸载 / 重装 daemon 服务后，任务管理器里没有残留的 node 进程（`schtasks /End` 只结束 wscript，需确认锁文件 pid 对应的 node 被 taskkill 结束）；常驻进程被杀后 VBS 循环 60 秒后重启。
- daemon（P9）：休眠唤醒后 60 秒内手动执行 `daemon run`，确认原实例会退出（日志“锁已被其他实例接管”），不会两个实例并存。
- daemon / client-probe：Reality 巡检是**假阳性**——只做普通 TLS 握手，未认证的连接会被伪装目标接管，握手照样成功，
  所以探测显示“Reality 握手成功”但客户端实际连不上（2026-12-02 真机发现）。待改进：改成用真实 Reality 客户端握手验证。
- ui（P8）：登录链接（#24 修复后）——浏览器预加载不会再作废一次性链接；已登录的浏览器再打开旧链接直接进首页，不报“已失效”；链接真的失效时页面提示切到自动打开的浏览器窗口，或用 `--no-open` 重新运行；终端在登录成功时打印“浏览器已用一次性链接登录”。
- ui（P8）：首次添加主机先只取指纹、确认后才发送密码（真实 VPS 上确认）；`vps-pilot ui` 在 Windows / macOS / Linux 上自动打开浏览器；向导 → 部署 → 客户端配置 → 还原完整走一遍。
  （✅ 2026-12-02 Linux 上：向导 → 部署（SSE 进度）→ 客户端配置已走通，见 docs/test-reports/2026-12-02-lisa-single.md；待验证：界面里的“添加主机”先取指纹再发密码、Windows / macOS 自动打开浏览器、界面里的“还原”）
- server（P10）：首次部署前 `pnpm dlx wrangler dev` 本地验证 Worker 入口与 D1 迁移；部署后 `telemetry endpoint <url>` → `telemetry upload --dry-run` → 正式上传 → admin 接口能看到聚合。

既有待验证项：

- [x] lisa（Ubuntu 22.04）重装后用 `--no-agent` 从头跑通 23 步
- [ ] `vps-pilot reset lisa` 后再次部署能跑通
- [x] 系统升级后自动重启并重连
- [x] 时区自动识别、swap 大小计算
- [x] SSH 隧道打开面板并登录
- [x] 客户端导入节点后实际上网（2026-12-02：本机 mihomo v1.19.34 / sing-box v1.14.7 实测三个入口全部通，出口 IP 67.214.178.60；见 docs/test-reports/2026-12-02-lisa-single.md）
- [ ] 防火墙断连的根因（问题 3）
- [ ] Ubuntu 24.04、Debian 12 / 13（另找 VPS）
- [ ] 打开 agent，人为制造环境故障，测试排错能力
- [ ] 非 root + 免密 sudo 用户

## 长期计划（里程碑）

每个里程碑结束时都要在真实 VPS 上跑通，并写测试记录（docs/test-reports/）。

| 里程碑         | 内容                                                                                                                                                                                     | 完成标志                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| M1 地基        | 部署计划 + 多主机并行引擎；SSH 密钥登录 / 关闭密码；CLI 向导（总览页确认一次）                                                                                                           | lisa 用向导跑通单机，全程无人值守，SSH 改为仅密钥                   |
| M2 完美单节点  | 安全出站、出口绑定单一 IPv4、IPv4 / IPv6 双入口、Hysteria2、Reality 目标自动挑选、CDN 入口（通配符证书）、客户端模板（Mihomo / 小火箭）+ 浏览器说明、Cloudflare 订阅自动更新、一致性复查 | 1ms.dog / browserleaks 检查全部通过（延迟指纹除外），四种入口都可用 |
| M3 中转 + 落地 | relay-landing 接入引擎、UDP 转发、中转机自己的节点、落地机只放行中转                                                                                                                     | 两台新机并行部署成功，客户端 fallback 自动切换                      |
| M4 运维        | 被墙检测、凭据轮换、组件升级、换 IP、加密备份导出、到期提醒                                                                                                                              | 模拟封 IP / 换 IP 后能一键恢复                                      |
| M5 图形界面    | 本地 Web 界面（`vps-pilot ui`）                                                                                                                                                          | 不用命令行完成全部流程                                              |
| M6 开源发布    | 许可证、英文 README、打包（npm / 单文件）、agent 排错测试、可选遥测服务                                                                                                                  | 第一个公开版本                                                      |

## 维护者待办（开发之外）

- [x] 域名托管在 Cloudflare
- [ ] Cloudflare 账号开启二次验证；域名开启 WHOIS 隐私
- [ ] 准备一个 Cloudflare API Token（只授权这一个域名：Zone → DNS → Edit、Zone → SSL and Certificates → Edit；做订阅时再加 Account → Workers Scripts → Edit、Account → Workers KV Storage → Edit、Zone → Workers Routes → Edit；设置到期时间）。**不要发到聊天里**，等工具提示时在本机输入
- [ ] Cloudflare 该域名的 SSL/TLS 模式设为 Full (strict)
- [ ] （做中转时）准备第二台 VPS：离你近、到落地机线路好（例如香港 / 日本的优化线路），重装 Ubuntu 22.04 / 24.04
- [ ] 在 GitHub 建一个私有仓库，提交并推送代码（目前一次提交都没有）

## 下一步（按优先级）

**下一个会话从 docs/specs/next-phase.md 开工；所有细节要求见 docs/specs/perfection-checklist.md。**已经写好、等待引擎支持的剧本：
`common/ssh-key`、`common/sshd-harden`、`schemes/relay-landing`（P2 起为正式方案 0.2.0：Reality 入口 + relayOwnNode；真机待验证：nftables TCP+UDP 转发、ufw FORWARD 放行是否足够、conntrack 清理）。

1. A：部署计划模型 + 多主机并行引擎（含 F：不重装机器的现状模式）
2. B：SSH 安全本地动作（生成密钥、切换密钥登录）；可选改端口模块
3. C：中转 + 落地接入引擎；reset 覆盖转发规则
4. D：CLI 向导（拓扑 → 主机 → 安全 → 节点 → 总览一次确认 → 并行执行）
5. E：本地 Web 界面（`vps-pilot ui`）
6. G：节点多入口 + 中转机自己的节点
7. I：Reality 伪装目标自动挑选（RealiTLScanner）；有域名时“偷自己”
8. H：Cloudflare CDN 备用入口（XHTTP + TLS）：P4 已实现（分支 feat/cdn-entry，叠在 feat/hysteria2 之上）——本机生成 P-256 私钥 + 最小 PKCS#10 CSR 申请 Origin CA 证书、DNS 橙云 A 记录、SSL 模式只检查（`cdn.setSslStrict` 才改）、3x-ui VLESS + XHTTP(packet-up) + TLS 入站、回源端口只放行 Cloudflare 网段（`common/cdn-allow`）、cdn-probe、分享链接与 Mihomo（≥ v1.19.22）导出（sing-box 不支持 XHTTP，不导出）。未做：ACME / 通配符、Origin Rules、优选 IP、`cdn cleanup`（DNS 记录需手动删）。真机待验证：XHTTP 经 Cloudflare 的实际连通与客户端兼容、CF 网段放行（ufw + nft）、Origin CA 申请权限（Token 需 SSL and Certificates:Edit）
9. J：出口一致性（TTL / 时间戳 / 窗口缩放；客户端泄露检查说明）
10. 安全出站（perfection-checklist 第 3 节）：SSRF 拦截、BT / 25 端口、关闭访问日志、IPv4 单出口、每设备独立凭据、凭据轮换
11. Hysteria2（第 4 节）：P3 已实现入口（分支 feat/hysteria2）——3x-ui 自带 hysteria 入站、与 Reality 同端口号（UDP）、自签证书 + 指纹钉扎、masquerade；未做端口跳跃 / salamander / Brutal / ACME。真机待验证：3x-ui 是否接受同端口号的 TCP + UDP 入站、客户端 pinSHA256 连通、经中转 UDP 转发
12. 客户端配置模板升级（第 5 节）与部署后一致性复查（6.6）
13. 防火墙断连根因（测试记录问题 3）
14. 遥测上报（可选开启）、部署前 IP 体检提醒、`--dry-run`、端口被墙降级策略

## 已知限制

- 只支持 apt 系系统（Ubuntu / Debian）。
- sudo 需要密码的非 root 用户暂不支持。
- client-probe 在本机开着全局代理 / TUN 时结果可能不准。
- sing-box 已支持完整配置导出（要求 >= 1.12.0，见 PR #51），不含 CDN（XHTTP）备用入口；节点 N2 客户端导出全部项（PR #51–#58）已完成，待在 Clash Verge Rev / sing-box / Shadowrocket 实测导入。
- 项目名 `vps-pilot` 是暂定名，改名时改 `packages/core/src/app.ts` 的 `APP_NAME` 和各 package.json。
