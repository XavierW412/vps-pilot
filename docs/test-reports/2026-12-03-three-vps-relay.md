# 三台 VPS 中转方案：部署记录与客户端配置说明

日期：2026-12-02
工具：vps-pilot（`plan run three-vps`，中转 + 落地方案 relay-landing 0.6.0）
数据目录：`~/vps-pilot-3vps`（`VPS_PILOT_HOME`）
计划文件：`~/vps-pilot-3vps/plans/three-vps.yaml`

---

## 1. 目标与结果

三台机器构成"1 台中转 + 2 台落地"：

```
客户端 ──► QQG（中转机，线路优化）──► RackNerd（落地机 1）→ 出口 IP 23.254.248.249
       │                        └──► 丽萨（落地机 2）  → 出口 IP 67.214.178.60
       └──► QQG 自有节点（直连 QQG）              → 出口 IP 192.6.121.92
客户端 ──► Cloudflare ──► RackNerd（CDN 备用入口，不经中转）→ 出口 IP 23.254.248.249
```

最终客户端里一共 **3 个出口组 / 9 条入口**，全部实测可上网（出口 IP 与上表一致，Google 204 通过）：

| 出口组   | 入口             | 连到哪里                                         | 出口 IP        |
| -------- | ---------------- | ------------------------------------------------ | -------------- |
| racknerd | 经中转 Reality   | QQG:24001 → RackNerd:21733                       | 23.254.248.249 |
| racknerd | 经中转 Hysteria2 | QQG:24001/UDP                                    | 23.254.248.249 |
| racknerd | 直连 Reality     | RackNerd:21733                                   | 23.254.248.249 |
| racknerd | 直连 Hysteria2   | RackNerd:21733/UDP                               | 23.254.248.249 |
| racknerd | CDN 备用         | static-4971.xavierwang2618.de5.net:2087（XHTTP） | 23.254.248.249 |
| lisa     | 经中转 Reality   | QQG:24002 → 丽萨:21733                           | 67.214.178.60  |
| lisa     | 经中转 Hysteria2 | QQG:24002/UDP                                    | 67.214.178.60  |
| qqg      | 直连 Reality     | QQG:21734                                        | 192.6.121.92   |
| qqg      | 直连 Hysteria2   | QQG:21734/UDP                                    | 192.6.121.92   |

### 实测（真实流量，mihomo v1.19.34）

本机跑客户端时这台机器的出口恰好是 RackNerd（用户自己的客户端已经接管了流量），直连会形成回环，
所以改在**服务器上**跑客户端（每条路径找一个不是落地机自己的源站）：

| 源站     | 入口                                                                | 出口 IP        | google |
| -------- | ------------------------------------------------------------------- | -------------- | ------ |
| 丽萨     | racknerd 直连 Reality                                               | 23.254.248.249 | 204    |
| 丽萨     | racknerd 直连 Hysteria2                                             | 23.254.248.249 | 204    |
| 丽萨     | **racknerd 经中转 Reality**                                         | 23.254.248.249 | 204    |
| 丽萨     | racknerd CDN 备用                                                   | 23.254.248.249 | 204    |
| 丽萨     | qqg 直连 Reality / Hysteria2                                        | 192.6.121.92   | 204    |
| RackNerd | **lisa 经中转 Reality / Hysteria2**                                 | 67.214.178.60  | 204    |
| QQG      | racknerd 直连 Reality / CDN / qqg 直连 Reality / qqg 直连 Hysteria2 | 各自出口       | 204    |

> 「经中转」这条路径必须在**第三台**机器上测：从中转机自己发起会撞 NAT 回环（源和目的同一台机器）。
> 在 RackNerd 上测「丽萨 经中转」、在丽萨上测「RackNerd 经中转」都正常。

---

## 2. 三台机器分别做了什么

三台都是**刚重装完的 Ubuntu 22.04**（运行时间几分钟、只开 22 端口），工具按"全新机器"模式处理。

### 2.1 QQG（中转机，192.6.121.92）

| 项目     | 结果                                                                                                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 系统     | Ubuntu 22.04.5 LTS，x86_64，1 核 / 971 MB / 9.6 GB                                                                                                                                     |
| SSH      | 端口 22 → **16499**，只允许密钥登录（密码登录已关）                                                                                                                                    |
| 通用加固 | fail2ban（active）、BBR、swap 1 GB、journald 限 100M、安全自动更新、时区 America/Los_Angeles、出口指纹（TTL 128 / 关 TCP 时间戳）                                                      |
| 3x-ui    | 面板只监听 127.0.0.1（隧道访问）；对外节点端口 **21734**（Reality + Hysteria2），即"QQG 直连"入口                                                                                      |
| 中转转发 | nftables 表 `ip vps_pilot_relay`（systemd 服务 `vps-pilot-relay` 开机自动加载）<br>· 24001/TCP+UDP → 23.254.248.249:21733（RackNerd）<br>· 24002/TCP+UDP → 67.214.178.60:21733（丽萨） |
| 出口指纹 | nftables 表 `inet vps_pilot_exit`（防 IP 泄漏）                                                                                                                                        |

### 2.2 RackNerd（落地机 1，23.254.248.249）

| 项目         | 结果                                                                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 系统         | Ubuntu 22.04.5 LTS，x86_64，1 核 / 969 MB / 19 GB                                                                                                                 |
| SSH          | 端口 22 → **16500**，只允许密钥登录                                                                                                                               |
| 通用加固     | fail2ban、BBR、swap、journald、自动更新、时区、出口指纹（`inet vps_pilot_exit`）                                                                                  |
| 3x-ui        | 面板只监听 127.0.0.1；节点端口 **21733**（Reality + Hysteria2，同端口 TCP/UDP）                                                                                   |
| CDN 备用入口 | 回源端口 **2087**，只放行 Cloudflare 网段（nftables 表 `inet vps_pilot_cdn`）；证书是本机现生成的 Origin CA 证书（有效期到 2041 年），写在 `/etc/x-ui/cf-origin/` |
| 直连放开     | 这个落地机**允许直连**（节点端口不对来源做限制），所以既有"直连"入口，也能被中转连                                                                                |

### 2.3 丽萨（落地机 2，67.214.178.60）

| 项目     | 结果                                                                                                     |
| -------- | -------------------------------------------------------------------------------------------------------- |
| 系统     | Ubuntu 22.04.5 LTS，x86_64，1 核 / 971 MB / 9.6 GB                                                       |
| SSH      | 端口 22 → **16501**，只允许密钥登录                                                                      |
| 通用加固 | fail2ban、BBR、swap、journald、自动更新、时区、出口指纹                                                  |
| 3x-ui    | 面板只监听 127.0.0.1；节点端口 **21733**（Reality + Hysteria2）                                          |
| 只走中转 | 节点端口**只接受中转机**（192.6.121.92）的连接（nftables 表 `inet vps_pilot_landing`），直连访问会被丢弃 |

> 说明：丽萨原本跑的是"单机方案"（带自己的 CDN 记录 `cdn-f12d.…`），这次改作落地机，
> 旧的 CDN 记录还留在 Cloudflare 里（已不再使用，可以手动删）。

### 2.4 Cloudflare 侧

| 记录                                                            | 指向              | 说明                               |
| --------------------------------------------------------------- | ----------------- | ---------------------------------- |
| `static-4971.xavierwang2618.de5.net`（A，橙云）                 | 23.254.248.249    | 本次新建：RackNerd 的 CDN 备用入口 |
| `cdn-f12d.xavierwang2618.de5.net`（A，橙云）                    | 67.214.178.60     | 上一轮单机方案留下的，现已不用     |
| `cdn.xavierwang2618.de5.net`、`api.xavierwang.de5.net`（CNAME） | Cloudflare Tunnel | **你原有的，没动**                 |

域名的 SSL/TLS 模式在上一轮已改成 **Full (strict)**（Origin CA 证书需要）。

---

## 3. 客户端配置怎么用

导出目录：`~/vps-pilot-3vps/deployments/_plans/three-vps/outputs/`

| 文件                      | 用途                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------ |
| `mihomo.yaml`             | **Clash Verge Rev / FlClash / Clash Meta for Android** 导入这个（一份全含 3 个出口组、9 条入口） |
| `share-links.txt`         | 每行一条分享链接（v2rayN / v2rayNG / Shadowrocket / NekoBox 逐条导入）                           |
| `sing-box-outbounds.json` | sing-box 出站片段（没有 CDN 那条，sing-box 不支持 XHTTP）                                        |
| `entries.json`            | 结构化清单（出口组 → 入口），便于脚本处理                                                        |

**分组结构**：`PROXY`（总开关，选项是三个出口组）→ 出口组（racknerd / lisa / qqg）→ 具体入口。
默认不做自动测速、不自动切换，节点全部手动选。

**规则（国内白名单，其余走代理）**：

```
RULE-SET,private_domain,DIRECT   # 内网域名直连
RULE-SET,private_ip,DIRECT       # 内网 IP 直连
RULE-SET,cn_domain,DIRECT        # 国内域名直连
RULE-SET,cn_ip,DIRECT            # 国内 IP 直连
MATCH,PROXY                      # 其余全部走代理
```

规则集来自 MetaCubeX/meta-rules-dat（仓库里固定了 commit 版本）。

**客户端版本要求**（很重要）：

- **Reality 入口需要客户端支持 X25519MLKEM768 混合握手**：Mihomo 需 **v1.19.9+**（本文件已写 `support-x25519mlkem768: true`，更早的 Mihomo 会静默忽略这个键，表现为 `REALITY authentication failed`）；sing-box 需 **1.12+**（默认已开）。
- **CDN 备用入口需要 Mihomo v1.19.22+**（XHTTP）。
- 其他客户端（v2rayN / Shadowrocket / NekoBox 等）请用较新版本；分享链接无法携带 ML-KEM 开关，是否支持要看客户端内核。

---

## 4. 部署过程里踩到的三个真问题（都已修）

### 4.1 中转转发规则互相覆盖（多出口才暴露）

`relay-forward` 步骤每次都**重建**整张 nftables 表（服务启动时会先 `nft delete table`），
所以第二个落地机（丽萨，24002）把第一个（RackNerd，24001）的规则冲掉了 → 探测 24001 失败。

修法：转发规则改成**按出口累加**（`/etc/vps-pilot/relay-exits` 记录每个出口的"对外端口 落地机IP 落地机端口"，
规则文件按这份清单生成，多个落地机各一条 DNAT / masquerade 规则，共用一张表）。

### 4.2 幂等检查把"还没配的出口"判成已满足

修 4.1 时又暴露：check 拿"已记录的出口"跟规则文件比对，而**本次这个出口还没记录**，
于是期望值里缺了它 → 看起来"文件已经对上了" → 跳过执行，规则没写进去。

修法：check 时把本出口也算进期望值（`relay__ruleset "$落地机IP"`）。

### 4.3 多出口的转发规则会互相覆盖 / 幂等检查把"还没配的出口"判成已满足

见上一节 4.1 / 4.2（这两个是多出口才暴露的）。

---

## 5. 排错 agent 这次的表现

第一次跑（4.1 的 bug 还在）时，部署在"从本机经中转机验证连通性"这一步失败，**内置排错 agent 自动介入**：

- 正确判断出"中转机的 DNAT 规则监听的是 24001，但记录的事实是 24002"（事实被第二个出口覆盖了）；
- 主动做只读诊断：对比两个落地机 IP 的开放端口、用 `openssl s_client` 分别测直连与经 DNAT 的 TLS 握手；
- 尝试装 tcpdump 抓包定位探测流量（需要确认，被自动放行）。

最终没能修好（它把本地探测当成了 VPS 上的脚本去找），但**诊断方向是对的**，真正的根因（规则被覆盖）
是我复核转发规则时发现的。agent 的价值在于"把可疑点摆出来"，最终修剧本这一步仍然由人/开发会话来做。

---

## 6. 现在的状态与后续

- 三台机器都已部署完成，全部只允许密钥登录。**SSH 私钥在 `~/vps-pilot-3vps` 的密钥库里**，
  自己要登录时：`VPS_PILOT_HOME=~/vps-pilot-3vps vps-pilot host export-key qqg`（可指定路径）。
- 计划可重复执行：`VPS_PILOT_HOME=~/vps-pilot-3vps vps-pilot plan run three-vps --resume`（续跑），
  改了端口或开关就 `--fresh` 重来。
- 还原（撤销本工具的改动）：`vps-pilot reset three-vps`（会按出口逐台撤销，包括转发表、放行名单、3x-ui、证书）。
- **待做**：向导（界面 / 命令行）还没有"多个出口"的选项，本次是手写计划文件部署的；
  界面里选"中转 + 落地"目前只支持 1 台落地机。
- **待换**：聊天里出现过的 Cloudflare Token / DNSHE Key / VPS root 密码建议全部轮换。
