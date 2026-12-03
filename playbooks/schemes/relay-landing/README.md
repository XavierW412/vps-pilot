# 方案 relay-landing：中转 + 落地

> 版本 0.6.1（正式方案，入口：Reality + Hysteria2 + 可选 CDN；可选配置 `relayOwnNode`、`cdn`）。设计见 [docs/specs/next-phase.md](../../../docs/specs/next-phase.md)、[docs/specs/schemes.md](../../../docs/specs/schemes.md)。
> CDN（P4）还没有；转发 / 放行规则同时覆盖 TCP 和 UDP，Hysteria2 与 Reality 同端口号（UDP）。

## 结构

```
客户端 ──VLESS+Reality──▶ 中转机:relayPort ──nftables 四层转发──▶ 落地机:landingPort ──▶ 外网
                          （不解密，没有节点密钥）            （3x-ui + Reality，出口 IP）
```

- **为什么中转机不装 3x-ui**：两台都装 3x-ui 做链式代理，要加解密两次、维护两份配置，中转机还会握有节点密钥。
  四层转发由内核完成，延迟最低，中转机被攻破也拿不到节点密钥。
- **落地机只接受中转机**（固定执行）：落地机的节点端口只放行中转机 IP，直接扫描落地机看不到节点。
  只影响节点端口，不影响 SSH。

## 使用逻辑

1. 准备两台 VPS（建议都是刚重装的；不重装也可以，会先做完整备份再按当前状态执行）。
2. 在向导里选择拓扑“中转 + 落地”，分别给 relay、landing 指定主机（可以现场添加）。
3. 选择安全选项（默认：密钥登录、关闭密码登录、SSH 端口随机 10000–19999、已改过端口的主机沿用现有端口，可指定（含 22 = 不改））和节点参数。
4. 总览页确认一次，之后**无人值守**执行：

| 阶段      | 在哪   | 内容                                                                                                           | 并行            |
| --------- | ------ | -------------------------------------------------------------------------------------------------------------- | --------------- |
| prepare   | 两台   | 探测、基线备份、初始化、BBR、fail2ban、密钥登录、关闭密码登录、改 SSH 端口（与 single-3xui 同序同条件）        | ✅ 两台同时进行 |
| landing   | 落地机 | 出口指纹、安装 3x-ui、面板锁定、检测伪装目标、创建 Reality 入站和 Hysteria2 入站（landingPort）、xray 出站加固 |                 |
| relay-own | 中转机 | 仅 `relayOwnNode`：同上（出口指纹 + 3x-ui + Reality / Hysteria2 入站 relayOwnPort + 加固），用中转机自己的密钥 |                 |
| relay     | 中转机 | nftables 转发 relayPort（TCP + UDP）到落地机（先检查中转机能连上落地机）                                       |                 |
| lockdown  | 落地机 | 节点端口（TCP + UDP）只接受中转机（固定执行，不可关闭）                                                        |                 |
| finish    | 本机   | 经中转机做 TLS 握手验证（relayOwnNode 时再测自有节点）；导出客户端配置                                         |                 |

- **密钥**：面板与 Reality 密钥 `on: [relay, landing]`，每台机器各一份（名字相同、值不同，各存各的主机键，只注入该机的脚本）。中转机上永远没有落地机的密钥；本地的 finish 阶段通过 `secretsOfRole` 读取落地机的公钥等生成客户端配置。
- **Hysteria2 入口**：落地机（以及 relayOwnNode 时的中转机）用 single-3xui 的 `add-hysteria2` 步骤创建 UDP 入站，端口号与 Reality 相同；客户端连中转机的 `relayPort`（UDP），由中转机的 nftables 转发到落地机 `landingPort`。证书自签、客户端指纹钉扎、masquerade 反代伪装目标、不开混淆，详见 [single-3xui README](../single-3xui/README.md)。密钥 `hy2Password` 同样 `on: [relay, landing]`，每台机器一份，中转机脚本里没有落地机的密码。**中转机和落地机的云安全组都要放行对应端口的 UDP**（落地机端口只对中转机开放）。
- **导出**（0.5.0 起按“出口 → 入口”）：出口“落地”（组名 `<节点名称>`）的入口 = 经中转的 Reality + 经中转的 Hysteria2 [+ 落地直连 CDN]，名称 `<节点名称> · Reality` 等；开启 relayOwnNode 时再多一个出口“中转”（组名 `<节点名称>-中转`），入口是中转机自己的 Reality + Hysteria2。`share-link.txt` 是第一个出口的 Reality；`share-links.txt`、`entries.json`、`sing-box-outbounds.json`、`mihomo.yaml` 按出口顺序 × 入口顺序给出全部入口，文件说明见 [single-3xui README](../single-3xui/README.md)。
- **firewall 选项**：本方案 0.2.0 不执行 `common/firewall`（该模块只放行 TCP，且中转机还要处理 FORWARD）；`security.firewall` 对本方案暂无效果。

5. 完成后显示分享链接 / 二维码 / Mihomo 配置，地址是**中转机**。

## 步骤脚本

### relay-forward（中转机）

- 规则写在独立表 `ip vps_pilot_relay`（`/etc/vps-pilot/relay.nft`），由 `vps-pilot-relay.service` 开机加载；
  不改 `/etc/nftables.conf`，不影响其他防火墙。
- 开启 `net.ipv4.ip_forward`（`/etc/sysctl.d/90-vps-pilot-forward.conf`）。
- 规则：`meta l4proto { tcp, udp } th dport <relayPort> dnat ip to <落地机>:<landingPort>`；postrouting `masquerade` 限定落地机地址与端口（落地机看到的来源是中转机）。
- DNAT 规则带 `fib daddr type local`（只改写目的地址是本机的包，容器访问外部同端口不受影响）。
- **FORWARD 放行**：nftables 里一个链的 accept 不能阻止其他链的 drop，所以不在本表里放行：ufw 已开启时用 `ufw route allow proto tcp|udp to <落地机> port <landingPort>`（适配层 `fw_route_allow`，记录在 `/var/lib/vps-pilot/fw-route-allow`，reset 据此删除）；ufw 未开但 iptables FORWARD 默认 DROP（Docker）时，`vps-pilot-relay.service` 的 ExecStartPost 插入带 `vps-pilot-relay` 注释的 iptables 规则（落地机 tcp / udp 端口 + 已建立连接），ExecStop 按注释标记清理 FORWARD 里所有本工具的规则，重启后保留；换 unit 前先停旧服务，防火墙方式变化后不会残留旧规则。verify 检查规则真实存在（失败 `E_RELAY_FORWARD_BLOCKED`），并输出事实 `relay_egress_ip`（`ip route get <落地机>` 的 src）。
- **apply 先校验后替换**：解析出口清单 → 生成规则 → `nft -c` 校验 → 才停旧服务 / 换规则文件 / 重启。三个文件（出口清单、规则、unit）都原子替换（写临时文件再 mv）。
  - 校验失败（`E_RELAY_NFT`）或清单解析失败（`E_RELAY_EXITS` / `E_RELAY_RESOLVE`）时，旧的转发表、旧出口清单、旧服务都原封不动——新增落地机失败不会弄断已在用的出口。
  - 替换过程里任何失败（包括 Ctrl+C / SIGTERM / SIGHUP / SSH 断开）都会先恢复旧文件并重新拉起旧服务，再报错：恢复成功报 `E_RELAY_LOAD`（中途被中断时是 `E_RELAY_INTERRUPTED`）；恢复后服务仍起不来报 `E_RELAY_RECOVER`，明确提示“转发仍然中断，请人工检查”，并指出旧规则备份留在 `/etc/vps-pilot/.bak`（恢复失败时不会删；下一次部署会把它改名保留为 `.bak.<时间戳>.<pid>`，不会静默删掉；确认不再需要时可以手动清理这些目录）。
  - FORWARD 放行规则（ufw）在新规则加载成功之后才写，失败不会留下“给不存在的落地机开的口子”（`E_RELAY_FWD_ALLOW`）。
- 规则变化后（conntrack 命令存在时，包经适配层安装）执行 `conntrack -D -p udp --orig-port-dst <relayPort>` 清理旧 UDP 连接跟踪，失败忽略。
- **check**：规则文件与 unit 一致、表已加载、ip_forward=1、服务已启用。
- **apply 前置检查**：中转机本地没有程序占用该端口；中转机能连上落地机。
- **verify**：表已加载、ip_forward=1、中转机能连上落地机；FORWARD 放行规则真实存在；**已安装出口清单里的每一个出口**都要有对应的 DNAT 规则，计划里的每个对外端口也要有规则（加落地机时不能把旧出口挤掉）。出口地址事实按已安装的清单算（不重新解析域名，避免 DNS 抖动误报）。
- **错误码**：`E_RELAY_RESOLVE`、`E_RELAY_EXITS`、`E_PORT_IN_USE`、`E_RELAY_LANDING_UNREACHABLE`、`E_RELAY_NFT`（规则校验失败）、`E_RELAY_LOAD`（替换失败，已恢复旧规则）、`E_RELAY_INTERRUPTED`（替换被中断，已恢复旧规则）、`E_RELAY_RECOVER`（恢复后服务仍起不来，转发仍中断）、`E_RELAY_FWD_ALLOW`（FORWARD 放行失败）、`E_RELAY_NOT_LOADED`、`E_RELAY_FORWARD_OFF`、`E_RELAY_FORWARD_BLOCKED`

### landing-allow-relay（落地机）

- 独立表 `inet vps_pilot_landing`：节点端口列表（`ports`，逗号分隔）的 TCP + UDP 只接受中转机来源地址集合（配置地址解析结果 ∪ 探测到的公网地址 ∪ 中转机访问落地机的出口地址，NAT 时不一致会警告；出口地址是内网地址而落地机在公网时不放行；`public_ipv4` / `relay_egress_ip` 事实缺失时取空，单独 `--only` 执行也可以），其余丢弃（CDN 回源端口将来另加 Cloudflare 规则，不在这个列表）；由 `vps-pilot-landing-allow.service` 开机加载。规则写入时先写入同目录临时文件并通过 `nft -c` 校验，通过后再替换正式文件并重启服务；校验失败时旧规则文件与旧服务原样保留。
- **错误码**：`E_ALLOW_RESOLVE`、`E_ALLOW_PORTS`、`E_ALLOW_NFT`、`E_ALLOW_NOT_LOADED`

## CDN 备用入口（`features.cdn`）

落地机的备用入口：客户端 → Cloudflare → 落地机，**不经中转机**（中转机被墙时仍可用，出口 IP 仍是落地机）。步骤与说明见 [single-3xui 的“CDN 备用入口”](../single-3xui/README.md)，这里只写差异：

- 本地动作 `cdn-prepare` 在 `landing` 阶段里执行（上下文是落地机角色）：DNS 指向落地机的公网 IPv4，证书、私钥、UUID、路径都存在落地机的密钥键下，**只注入落地机的脚本**，中转机上没有任何 CDN 步骤或密钥。
- `add-cdn-inbound` 在 `landing` 阶段（xray-hardening 之前）；`common/cdn-allow` 在 `landing` 阶段最前面（早于任何入站监听）：回源端口只放行 Cloudflare 网段，与 `landing-allow-relay`（只放行中转机）是两张互不影响的 nft 表，CDN 端口不放进 `landing-allow-relay` 的 `ports`。
- `finish` 阶段的 `cdn-probe` 用 `exitRole: landing` 取落地机的域名与路径；导出的 `share-links.txt` 里多一条 `<节点名称> · CDN 备用` 链接（地址是 Cloudflare 域名，不是中转机）。
- 云厂商安全组：落地机要放行 `cdnPort`（TCP，对 Cloudflare 网段即可）。

## 注意

- 云厂商安全组：中转机要放行 relayPort，落地机要放行 landingPort（至少对中转机放行）。
- 中转机和落地机之间的线路质量决定最终速度，中转机一般选离用户近、到落地机线路好的机器。
- 撤销：`reset` 方案会停止两个服务、删除两张表和 `/etc/vps-pilot/*.nft`、`90-vps-pilot-forward.conf`，并把 ip_forward 恢复为基线值。
