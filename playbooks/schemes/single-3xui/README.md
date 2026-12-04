# 方案 single-3xui：单机 3x-ui（VLESS + Reality + Vision，加 Hysteria2）

一台全新的 Ubuntu 22.04 / 24.04 或 Debian 12 / 13 VPS，部署完成后得到：

- 一个 **VLESS + Reality + Vision** 节点（不需要域名和证书）；
- 一个 **Hysteria2** 节点（UDP，端口号与 Reality 相同，自签证书 + 指纹钉扎，见下文“Hysteria2 入口”）；
- **3x-ui 面板**，只监听 VPS 的 127.0.0.1，只能通过 `vps-pilot tunnel <主机>` 建 SSH 隧道访问；
- 可选：**Cloudflare CDN 备用入口**（VLESS + XHTTP + TLS，`features.cdn`，见下文“CDN 备用入口”）；
- 客户端配置：分享链接 + 二维码、Mihomo（Clash Meta）完整配置、sing-box 出站片段。

## 你需要填写的

| 输入              | 说明                                                           | 默认              |
| ----------------- | -------------------------------------------------------------- | ----------------- |
| `inboundPort`     | 节点端口（Reality TCP；Hysteria2 UDP 同号）。可指定，如 443    | 20000–29999 随机  |
| `cdnPort`         | CDN 回源端口（开启 CDN 备用入口时用）                          | 2053 等随机       |
| `realityTarget`   | 伪装目标网站，必须支持 TLS 1.3 + HTTP/2，部署时会从 VPS 上检测 | www.microsoft.com |
| `fingerprint`     | 客户端 TLS 指纹                                                | chrome            |
| `remark`          | 节点名称                                                       | vps-pilot-reality |
| `timezone`        | 时区；`auto` = 按 VPS 位置自动设置                             | auto              |
| `allowUntestedOs` | 是否允许未验证过的系统版本                                     | false             |

## 安全选项（来自部署计划，不是方案输入）

SSH 与防火墙相关的选项由部署计划的 `security` 提供（模板 `${security.*}`），方案按它们决定是否执行对应模块：

| 选项                       | 控制的模块                                                                                  | 默认                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `security.fail2ban`        | `common/security`（fail2ban）                                                               | 由计划决定                                                                       |
| `security.sshKeyLogin`     | `common/ssh-key`（装公钥并切换为密钥登录，登录用户取 `${host.username}`）                   | 由计划决定                                                                       |
| `security.disablePassword` | `common/sshd-harden`（关闭密码登录，依赖密钥登录已验证）                                    | 由计划决定                                                                       |
| `security.sshPortChanged`  | `common/ssh-port`（新端口 `security.sshPort`；需要你去云厂商安全组放行新端口）              | 默认随机 10000–19999（已改过端口的主机沿用；可指定，含 22；手写计划省略时为 22） |
| `security.firewall`        | `common/firewall`（ufw，带自动回滚）；测试中发现会断开已建立的 SSH 连接，原因查明前默认关闭 | 关闭                                                                             |

执行顺序：fail2ban → exit-fingerprint → ssh-key → sshd-harden → ssh-port，之后才安装 3x-ui，防火墙（若开启）放行的 SSH 端口是改后的端口。
原来的输入 `enableFirewall` 已删除（方案 0.3.0），改由 `security.firewall` 控制。

## 工具自动生成的（保存在本地加密库，不会发给大模型）

| 密钥                                     | 用途                                      |
| ---------------------------------------- | ----------------------------------------- |
| `panelUsername` / `panelPassword`        | 面板登录账号（12 位 / 24 位随机字母数字） |
| `panelPort`                              | 面板端口（40000–59999 随机）              |
| `panelBasePath`                          | 面板访问路径（18 位随机）                 |
| `clientUuid`                             | VLESS 用户 ID                             |
| `realityPrivateKey` / `realityPublicKey` | Reality X25519 密钥对（在你本机生成）     |
| `realityShortId`                         | Reality shortId（8 位十六进制）           |
| `hy2Password`                            | Hysteria2 认证密码（32 位随机字母数字）   |

同一台主机重新部署时沿用这些值，客户端配置不用改。

## 完整流程

| #     | 步骤                    | 在哪执行   | 做什么                                                                                                                      |
| ----- | ----------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1–2   | common/probe            | VPS        | 探测系统、网络（[说明](../../common/probe/README.md)）                                                                      |
| 3     | common/baseline         | VPS        | 记录系统原始状态（[说明](../../common/baseline/README.md)）                                                                 |
| 4–12  | common/init             | VPS + 本机 | 软件源、系统升级、必要时重启、基础工具、时区、时间同步、swap、日志上限、自动安全更新（[说明](../../common/init/README.md)） |
| 13    | common/optimize         | VPS        | BBR（[说明](../../common/optimize/README.md)）                                                                              |
| 14    | common/security         | VPS        | fail2ban，`security.fail2ban` 为真时（[说明](../../common/security/README.md)）                                             |
| 15    | common/exit-fingerprint | VPS        | 出口 TTL 128、关闭 TCP 时间戳（[说明](../../common/exit-fingerprint/README.md)）                                            |
| 16–18 | common/ssh-key          | VPS + 本机 | 生成并安装公钥、切换为密钥登录，`security.sshKeyLogin` 为真时（[说明](../../common/ssh-key/README.md)）                     |
| 19–21 | common/sshd-harden      | VPS + 本机 | 关闭密码登录（带自动回滚），`security.disablePassword` 为真时（[说明](../../common/sshd-harden/README.md)）                 |
| 22–26 | common/ssh-port         | VPS + 本机 | 修改 SSH 端口（带自动回滚），`security.sshPortChanged` 为真时（[说明](../../common/ssh-port/README.md)）                    |
| 27    | install-3xui            | VPS        | 安装 3x-ui                                                                                                                  |
| 28    | harden-3xui-service     | VPS        | 3x-ui 服务加固：自动重启 / OOM 保护 / 句柄上限（systemd drop-in）                                                           |
| 29    | panel-lockdown          | VPS        | 面板只监听 127.0.0.1                                                                                                        |
| 30    | reality-target          | VPS        | 检测伪装目标（TLS1.3+H2、非 Cloudflare、非国内 CDN）                                                                        |
| 31    | add-inbound             | VPS        | 创建入站                                                                                                                    |
| 32    | add-hysteria2           | VPS        | 创建 Hysteria2 入站（UDP，自签证书）                                                                                        |
| 33    | cdn-prepare             | 本机       | `features.cdn` 为真时：Cloudflare DNS 记录 + Origin CA 证书（见“CDN 备用入口”）                                             |
| 34    | add-cdn-inbound         | VPS        | `features.cdn` 为真时：写证书、创建 VLESS + XHTTP + TLS 入站                                                                |
| 35    | xray-hardening          | VPS        | 加固 xray 出站（屏蔽 BT / 邮件端口、仅 IPv4）                                                                               |
| 36–38 | common/firewall         | VPS + 本机 | `security.firewall` 为真时（[说明](../../common/firewall/README.md)）                                                       |
| 39    | common/cdn-allow        | VPS        | `features.cdn` 为真时：回源端口只放行 Cloudflare 网段（[说明](../../common/cdn-allow/README.md)）                           |
| 40    | client-probe            | 本机       | 从你的电脑验证端口 + TLS 可达（不验证 Reality 密钥）                                                                        |
| 41    | cdn-probe               | 本机       | `features.cdn` 为真时：经 Cloudflare 验证回源                                                                               |
| 42    | export                  | 本机       | 生成客户端配置                                                                                                              |

序号按全部模块都启用时计算；未启用的模块整段跳过。

## 方案自己的步骤

### install-3xui：安装 3x-ui

版本固定为 `versions.lock.yaml` 里的 **v3.12.0**。

- **check**：本工具的安装标记 `/var/lib/vps-pilot/xui-installed` 存在且不是 `pending`、`/usr/local/x-ui/x-ui` 存在、版本一致、`x-ui` 服务在运行（没有标记的外来 3x-ui 一定走到 apply，由 `E_XUI_FOREIGN` 拦下）。
- **apply**：
  1. 已经有 3x-ui 但不是本工具装的（没有标记文件）→ 失败，要求重装系统；
  2. 面板端口被占用 → 失败；
  3. 通过上面两项检查后、运行安装脚本之前，先写标记文件（内容 `pending`）：安装被中断后重跑，不会把本工具装了一半的 3x-ui 当成外来的；
  4. 从 GitHub 下载对应架构（amd64 / arm64）的**固定版本官方 release 压缩包**（内含面板二进制、Xray 内核、`x-ui.sh` 与 systemd unit），**校验 sha256**，不一致就停止（防篡改）；
  5. 解压安装到 `/usr/local/x-ui/`、`/usr/bin/x-ui` 与 `/etc/systemd/system/x-ui.service`，调用 `x-ui setting` 写入随机面板账号、密码、端口与路径，并启用启动 `x-ui` 服务；
  6. 清理临时目录与 `/etc/x-ui/install-result.env`；
  7. 安装完成后把标记文件 `/var/lib/vps-pilot/xui-installed` 覆盖为时间戳。
- **verify**：二进制存在，版本一致，服务在运行（最多等 30 秒）。
- **输出的事实**：`xui_version`
- **错误码**：`E_XUI_FOREIGN`、`E_PORT_IN_USE`、`E_ARCH_UNSUPPORTED`、`E_DOWNLOAD`、`E_CHECKSUM`、`E_XUI_INSTALL`、`E_XUI_VERSION`、`E_XUI_NOT_RUNNING`

> 面板先按默认监听所有网卡（HTTP，无证书）启动，端口、路径、账号都是随机的，下一步会马上改成只监听本地，暴露时间只有几秒。

### harden-3xui-service：3x-ui 服务加固

面板和 xray 是同一个 systemd 服务（xray 由面板拉起），面板被 OOM 杀掉等于节点掉线。这一步写一个 drop-in，
**不改官方 unit 文件**（3x-ui 升级 / 重装 unit 时不会被覆盖）：

```
/etc/systemd/system/x-ui.service.d/90-vps-pilot.conf
[Unit]
StartLimitIntervalSec=0
[Service]
Restart=always
RestartSec=3s
LimitNOFILE=1048576
OOMScoreAdjust=-500
```

- **check**：drop-in 内容与生成内容一致，并且 `systemctl show` 里 `Restart=always`、`OOMScoreAdjust=-500`、
  `LimitNOFILE >= 65536`（systemd 可能按 `fs.nr_open` 下调，提上去了就算满足）。
- **apply**：原子写入 drop-in → `daemon-reload` → 重启 `x-ui`（内存参数只在进程启动时生效；此时还没建入站，重启代价最小）。
- **verify**：服务在运行（最多等 30 秒），上面三个参数确实生效。
- **输出的事实**：`xui_oom_score_adjust`
- **错误码**：`E_XUI_SERVICE_HARDEN`

### panel-lockdown：面板只监听 127.0.0.1

- **check**：`x-ui setting -getListen` 是 127.0.0.1；`x-ui setting -show` 里的端口、路径和本地保存的一致，且不是默认账号；面板正在 127.0.0.1 上监听。
- **apply**：设置不一致就重新写入账号、密码、端口、路径；设置 `-listenIP 127.0.0.1`；重启 `x-ui`。
- **强制重置凭据**（`WITH_FORCE_CREDENTIAL_RESET=true`，只有凭据轮换 `vps-pilot rotate` 会用）：check 直接判定为“需要重跑”，apply 只重写用户名与密码（不动端口与路径），并**检查 x-ui 的输出**确认更新成功（`x-ui setting` 更新用户失败时仍然退出 0，只打印一行 `Failed to update…`；只看退出码会漏掉失败）→ `E_PANEL_CREDENTIALS`。3x-ui v3.12.0 的 `setting` 子命令只认命令行参数（没有从 stdin 读密码的入口），所以密码会**短暂出现在 VPS 本机的进程参数里**（同机其他用户 `ps` 能看到，命令执行完就消失）；输出只用来判断成败，不进日志。这是与 `AGENTS.md` 第 6 节“密钥不进命令行参数”的已知偏差，原因是上游面板不提供其他入口。
- **verify**：上面几项都满足，并且面板端口**没有**在任何非本地地址上监听。
- **错误码**：`E_PANEL_LISTEN`、`E_PANEL_SETTINGS`、`E_PANEL_NOT_LISTENING`、`E_PANEL_EXPOSED`、`E_PANEL_CREDENTIALS`（强制重置凭据时 x-ui 没有确认更新）

### reality-target：检测伪装目标

Reality 会把未认证的连接转发给伪装目标网站，所以目标必须稳定、支持 TLS 1.3 和 HTTP/2，
**不能是 Cloudflare 前置的站点**（否则主动探测看到的是 CF 的证书链，也容易被当成“偷 CF”的肉鸡），
**不能走国内 CDN**（境外 VPS 回源绕路，证书也可能不一致）。

- 在 VPS 上执行 `openssl s_client -connect <目标>:443 -tls1_3 -alpn h2`：
  - 协商不出 TLS 1.3 → `E_REALITY_TARGET_TLS13`
  - ALPN 不是 h2 → `E_REALITY_TARGET_H2`
- 读 HTTP 响应头：有 `cf-ray` 或 `server: cloudflare` → `E_REALITY_TARGET_CDN`
- 解析 CNAME 链（`dig` / `host`，都没有时只告警跳过）：命中常见国内 CDN 后缀 → `E_REALITY_TARGET_CN_CDN`
- 记录从 VPS 到目标的 TLS 握手耗时、HTTP 状态码、CNAME（仅供参考）；目标跳去的不是同一个站点时只告警。
- 第四项“中国大陆可直连”没法从境外 VPS 验证，靠候选域名（默认 `www.microsoft.com` 等）本身保证，最终以客户端实测为准。
- **输出的事实**：`reality_target_handshake_sec`、`reality_target_http_code`、`reality_target_cname?`
- 失败时 agent 不会自己换目标，只会问你。

### add-inbound：创建入站

入站 JSON 在你本机生成（包含 Reality 私钥），base64 编码后作为密钥变量传给脚本。

- 获取面板 API Token：`x-ui setting -getApiToken -tokenName vps-pilot`。这是一个名为 vps-pilot 的专用 Token，每次获取都会轮换，不影响你自己在面板里创建的 Token。
- 面板 API 地址：`http://127.0.0.1:<面板端口>/<路径>/panel/api/inbounds/...`，请求头带 `Authorization: Bearer <token>`（Token 写进 0600 临时文件，用 `curl -H @文件` 读取，用完删除，不出现在命令行参数里）。
- **check**：已存在 tag 为 `vps-pilot-<端口>` 的入站，已启用，xray 正在该端口监听；并且 ufw 若已开启，节点端口已放行（“放行”指对任意来源放行且前面没有 DENY / REJECT；限定来源的规则如 `443/tcp ALLOW 10.0.0.0/8` 不算）。另外要比对**凭据**：客户端 UUID、Reality 私钥、short id 与本机生成的入站 JSON 一致（不一致 → 重建，凭据轮换后靠这一条触发重建）。
- **apply**：
  1. 端口被面板里的其他入站或其他程序占用 → `E_PORT_IN_USE`；
  2. 之前创建过同 tag 的入站（断点续跑）→ 先删除再重建，保证和本地保存的密钥一致；
  3. `POST /inbounds/add`，返回 `success` 不为 true → `E_XUI_ADD_INBOUND`；
  4. ufw 已开启时（即使 `security.firewall` 为假，例如现状模式下原本就开着）：先把端口记到 `/var/lib/vps-pilot/fw-inbound-port`，再通过适配层放行节点端口（原来就有的“对任意来源放行”规则不记录；reset 据此撤销）。
- **verify**：入站存在且已启用；面板在后台重启 xray，最多等 90 秒直到 xray 在入站端口监听。
- **错误码**：`E_PORT_IN_USE`、`E_XUI_API_TOKEN`、`E_XUI_API`、`E_XUI_ADD_INBOUND`、`E_XUI_INBOUND_MISSING`、`E_XUI_INBOUND_DISABLED`、`E_XRAY_NOT_LISTENING`、`E_FW_RULE_MISSING`（ufw 已开启但节点端口没有对任意来源放行；0.4.0 新增）
- **输出的事实**：`inbound_id`、`inbound_tag`

入站配置要点：

```
协议   vless，flow = xtls-rprx-vision，decryption = none
传输   tcp（无伪装头）
安全   reality：target = <伪装目标>:443，serverNames = [<伪装目标>]，
       privateKey / shortIds 来自本地密钥库，fingerprint = 你选的指纹
嗅探   开启（http / tls / quic / fakedns）
```

### add-hysteria2：Hysteria2 入口

用 3x-ui 自带的 `hysteria` 入站（Xray 原生实现，version 2），**不安装 apernet 二进制**。入站 JSON 在本机生成（含 `hy2Password`），base64 传给脚本（`SECRET_HY2_INBOUND_JSON_B64`）。

- **端口**：与 Reality 同一个端口号，走 UDP（single 用 `inboundPort`；relay-landing 的落地机用 `landingPort`、中转自有节点用 `relayOwnPort`，中转机已按 TCP + UDP 转发 `relayPort`）。**云厂商安全组要放行该端口的 UDP**（总览会列出）。
- **证书钉扎**：自签 ECDSA P-256 证书（10 年），CN / SAN 取 Reality 伪装目标域名，放在 `/etc/x-ui/vps-pilot-hy2/server.{crt,key}`（目录 0700、key 0600）。证书已存在且 CN 与当前伪装目标一致（并与私钥成对、有效期 ≥ 30 天）就复用，指纹不变；否则重新生成并重建入站。客户端用证书 SHA-256 指纹校验（`pinSHA256` / mihomo `fingerprint`），**不使用 `insecure`**；sing-box 配置里内嵌这张证书。
- **masquerade**：`type: proxy`，反代到 `https://<伪装目标>`，被主动探测时看起来像一个普通的 HTTP/3 网站。ALPN 固定 `h3`。
- **为什么不开 salamander 混淆**：混淆会让流量不再像 QUIC，反而更显眼，且需要额外的共享密码；默认只靠 QUIC 本身 + masquerade。也不做端口跳跃、不声明带宽（服务端用系统默认的 BBR，不启用 Brutal）。
- **sniffing** 开启（http / tls / quic），让 xray 的 BT 屏蔽规则对该入站也生效。
- **check**：证书满足要求且权限正确；已存在 tag 为 `vps-pilot-hy2-<端口>` 的入站，已启用，关键字段（端口、密码、证书路径、masquerade、ALPN）与本地期望一致；xray 在该 UDP 端口监听；ufw 已开启时 UDP 端口已放行。
- **面板返回的 JSON 形态**：3x-ui 的 `GET /inbounds/list` 在 3.12.0 上返回的 `settings` / `streamSettings` 已经是**对象**，而提交入站（`POST /inbounds/add`）要求**字符串**，老版本列表接口也返回字符串。剧本统一用 `playbooks/lib/common.sh` 里的 `VP_JQ_ASOBJ` 归一化成对象再比较，两种形态都能比对；解析失败一律当作“不一致”（不会因为“两边都读不出来”就判成一致）。真实事故见 `knowledge/incidents/2026-12-02-8ba20dbb.yaml`。
- **apply**：端口被面板里的其他入站（同端口的 Reality 入站除外）或其他程序占用 UDP → `E_PORT_IN_USE`；经适配层安装 openssl；复用或生成证书；已有入站且配置一致、证书没变则保留，否则删除重建；`POST /inbounds/add`；ufw 已开启时先把端口记到 `/var/lib/vps-pilot/fw-inbound-udp-port`，再通过适配层放行 UDP（reset 据此撤销）。
- **verify**：证书与私钥成对、CN 正确、权限正确；入站存在、启用、配置一致；最多等 90 秒直到 xray 在 UDP 端口监听（`ss -Hlunp "sport = :<端口>"`）；ufw 规则存在。
- **错误码**：`E_PORT_IN_USE`、`E_HY2_CERT`、`E_HY2_CERT_PERM`、`E_HY2_TARGET_MISSING`、`E_HY2_INBOUND_JSON`、`E_XUI_API_TOKEN`、`E_XUI_API`、`E_XUI_ADD_INBOUND`、`E_XUI_INBOUND_MISSING`、`E_XUI_INBOUND_DISABLED`、`E_XUI_INBOUND_MISMATCH`、`E_XRAY_NOT_LISTENING`、`E_FW_RULE_MISSING`
- **输出的事实**：`hy2_pin_sha256`（冒号分隔大写十六进制）、`hy2_cert_b64`（证书 PEM 的 base64，公开内容）、`hy2_sni`、`hy2_inbound_tag`
- **client-probe 不探测 UDP**（Node 没有 QUIC 客户端），日志里会写明；以服务端确认监听为准。真正的连通性请用客户端测试。
- **reset**：删除证书目录与记录的 UDP 放行规则；入站随 3x-ui 卸载消失。

### CDN 备用入口（cdn-prepare / add-cdn-inbound / cdn-allow / cdn-probe）

IP 被墙时的最后一条退路：客户端 → Cloudflare → 出口机，出口 IP 不变（网站仍看到出口机的 IP）。只在计划里开启 `features.cdn` 时执行。

- **需要什么**：托管在 Cloudflare 的域名（`cdn.domain`）+ 最小权限 API Token（Zone:Read、DNS:Edit、SSL and Certificates:Edit、Zone Settings:Read；
  要让工具改 SSL 模式（`cdn.setSslStrict: true`）时 Zone Settings 需要 Edit）。Token 由 CLI 在本机输入、存本机密钥库，不进日志、不给模型。
- **做了什么**：
  1. `cdn-prepare`（本机）：取 zone；域名的 SSL/TLS 模式必须是 **Full (strict)**——不是的话**不擅自修改**（这是整个域名的设置），
     步骤失败并提示“到 Cloudflare 设为 Full (strict)，或在计划里设置 `cdn.setSslStrict: true` 让工具修改”；
     创建 / 更新 `<子域名>.<域名>` 的 A 记录（指向出口机 IPv4，**橙云代理开启**）；在本机生成 ECDSA P-256 私钥 + CSR，
     向 Cloudflare 申请 **Origin CA 证书**（15 年，私钥不离开本机，只发 CSR），证书与私钥存本机密钥库（按出口机隔离）。
     子域名：`cdn.subdomain` 有就用，否则随机生成普通名字（`static-3f2a`、`img-…`、`cdn-…` 等，避免 vpn / proxy / node），记入密钥库和事实 `cdn_hostname`，续跑不变。
     已有证书主机名一致、与私钥成对、至少还有 30 天有效期时复用，不重复申请。Cloudflare 不会提醒 Origin CA 到期，到期时间记在事实 `cdn_cert_expires`。
  2. `add-cdn-inbound`（出口机）：证书写到 `/etc/x-ui/cf-origin/<域名>.{crt,key}`（目录 0700、私钥 0600），通过 3x-ui API 创建 tag `vps-pilot-cdn-<端口>` 的入站：
     VLESS，network `xhttp`（`mode: packet-up`），TLS（alpn h2 / http/1.1，证书用文件），独立 UUID（密钥 `cdnClientUuid`）和随机路径（密钥 `cdnPath`，16 位）。
     续跑按 tag 识别：关键字段一致、证书没变、xray 在监听就保留，否则删掉重建。端口冲突只算占用 TCP 的其他入站（与 add-inbound 相同）。放在 xray-hardening 之前，让嗅探 / 屏蔽规则覆盖新入站。
  3. `common/cdn-allow`（出口机）：回源端口只对 Cloudflare 的 IPv4 网段开放（固定在 `versions.lock.yaml` 的 `components.cloudflare`，来源 https://www.cloudflare.com/ips-v4）。
     独立 nftables 表 `inet vps_pilot_cdn`（其他来源包括 IPv6 直接丢弃），ufw 已开启时再逐段加放行规则。
     放在 `add-cdn-inbound` **之前**，入站一开始监听就已经只接受 Cloudflare；如果 ufw 是后面的 `common/firewall` 才开启的，
     firewall 会按 cdn-allow 输出的事实（`cdn_allow_ports` / `cdn_allow_cidrs`）补上逐段放行规则。
     端口或域名变了（重跑时）：旧的 `vps-pilot-cdn-<旧端口>` 入站、旧端口的 ufw 规则（按记录）和旧证书文件会被清理。
  4. `cdn-probe`（本机）：访问 `https://<域名>:<端口>/<路径>`，只要不是 52x 就说明回源成功；521 源站拒绝 / 522 超时 / 523 DNS 记录不对 / 525、526 SSL 握手或证书问题（检查 Full (strict) 与证书）分别给出原因。
- **为什么 packet-up**：`stream-up` 需要 Cloudflare 开启 gRPC 且只能用 443；`packet-up` 在 Cloudflare 的任意 HTTPS 回源端口（443 / 2053 / 2083 / 2087 / 2096 / 8443）都能工作，保留默认的保活（Cloudflare 约 100 秒断开空闲连接）。
- **速度**：经过 Cloudflare 的免费线路，通常比直连慢、延迟高，只作为备用入口（客户端节点名 `<节点名称> · CDN 备用`）。
- **客户端**：导出分享链接（`share-links.txt`，带 `alpn=h2,http/1.1`）和 Mihomo 节点（`mihomo.yaml`，`network: xhttp` + `xhttp-opts`，**需要 Mihomo ≥ v1.19.22**，
  文件开头有注释；节点在出口组的最后，手动选择）。sing-box（v1.14.7 / v1.15 alpha）不支持 XHTTP，**不导出**；NekoBox 基于 sing-box，同样不支持。
  分享链接可用于 v2rayN、v2rayNG、Clash Verge Rev（Shadowrocket 内核支持，链接导入待实机确认）。（查证 2026-12-01：Mihomo adapter/outbound/vless.go、transport/xhttp/config.go。）
- **DNS 记录安全**：不覆盖别人的记录——同名的 CNAME / AAAA，或内容不是出口 IP 且不是本工具创建的 A 记录，都会以 `E_CF_DNS_CONFLICT` 停下（换子域名或先删除该记录）。
  子域名在确定后立刻记进密钥库，证书申请等后面的步骤失败后重跑，子域名不变、DNS 记录不会重复创建。
- **私钥**：Origin CA 私钥（密钥 `cdnKey`）只脱敏、不可被 agent 还原（占位符 `{{secret:cdnKey}}` 无法还原）；PEM 的每一行单独脱敏。
- **事实**：`cdn_hostname`、`cdn_cert_expires`、`cdn_inbound_tag`、`cdn_cert_not_after`、`cdn_probe`
- **错误码**：`E_CF_TOKEN_MISSING` / `E_CF_TOKEN_INVALID` / `E_CF_PERMISSION` / `E_CF_ZONE_NOT_FOUND` / `E_CF_SSL_NOT_STRICT`（以上都需要用户处理，不交给 agent）、
  `E_CF_RATE_LIMIT`、`E_CF_API`、`E_CDN_NO_IP`、`E_CDN_CERT_MISSING`、`E_CDN_CERT_PERM`、`E_CDN_PROBE_ORIGIN`、`E_CDN_PROBE_NET`
- **reset**：删除证书目录、CDN 放行规则（nft 表、服务、ufw 规则）。3x-ui 是原来就有的（保留）时，先通过面板 API 删除 `vps-pilot-*` 入站（Reality、hy2、cdn）再删证书目录；
  面板不可用时保留证书目录并警告（面板恢复后重跑 reset）。**DNS 记录不会自动删除**（reset 会在输出里提示域名）：
  到 Cloudflare 控制台 → 该域名 → DNS → 删除 `<子域名>` 这条 A 记录（本期没有 `cdn cleanup` 命令）；Origin CA 证书也可在 SSL/TLS → Origin Server 里吊销。

### xray-hardening：安全出站

出口机的流量会被滥用（BT 下载、发垃圾邮件、扫描内网），这些会给 VPS 带来滥用投诉甚至封机。本步骤通过面板 API 修改 xray 配置模板（不直接改数据库）：

- 读取：`POST /panel/api/xray/`（返回的 `obj` 是 JSON 字符串，要解析两次，取 `xraySetting`）；打补丁后写回：`POST /panel/api/xray/update`（表单字段 `xraySetting`，保留原有 `outboundTestUrl`）；写回成功后**显式** `POST /panel/api/server/restartXrayService`（update 是否自动重启没有证实，重启幂等）。鉴权与 add-inbound 相同（专用 Token，写入 0600 临时文件用 `curl -H @文件` 传递，不进命令行参数）。步骤脚本不能互相 source，所以 token / API 的最小实现各保留一份。
- 补丁内容（保留模板里其他内容，重复执行结果相同）：

| 项                                | 做什么                                                                                                                                                                                    | 为什么                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `log`                             | `loglevel=warning`、`access=none`                                                                                                                                                         | 不记录访问日志（隐私，也省磁盘）                               |
| 路由 `geoip:private` → blocked    | 缺则加（`ruleTag: vps-pilot-private`）；模板里已有等价规则就不重复加                                                                                                                      | 防止通过节点访问 VPS 所在内网 / 本机回环                       |
| 路由 bittorrent → blocked         | 缺则加（`ruleTag: vps-pilot-bittorrent`）；依赖入站嗅探（本方案已开）                                                                                                                     | BT 流量是滥用投诉的主要来源                                    |
| 路由 tcp 25 / 465 / 587 → blocked | `ruleTag: vps-pilot-smtp`，`port` 精确为 `25,465,587`                                                                                                                                     | 防止被用来发垃圾邮件                                           |
| 规则位置                          | 以上本工具加的规则插在开头连续的 `api` 规则之后（不是追加到末尾），先于用户的分流规则                                                                                                     | 不被前面的分流规则抢先匹配                                     |
| `direct` 出站（freedom）          | `streamSettings.sockopt.domainStrategy=UseIPv4`；删除已废弃的 `settings.domainStrategy`；`finalRules` 最前面保证有 `{action: block, ip: [geoip:private]}`，再追加 25 / 465 / 587 的 block | 出站只用 IPv4；废弃字段会绕过 UseIPv4；SSRF 兜底（第二道保险） |
| `direct.sendThrough`              | 设为本机默认网卡上的 IPv4（事实 `local_ipv4`；没有就不设置并警告）。不用公网地址：NAT 机上公网地址不在网卡上，绑定会失败                                                                  | 多地址网卡上固定出口地址                                       |
| `blocked` 出站（blackhole）       | 不存在则添加                                                                                                                                                                              | 路由规则的去向                                                 |

- **check**：模板里以上各项都满足；`/usr/local/x-ui/bin/config.json`（实际生效的配置，先确认是合法 JSON）里 SMTP 规则 `port` 精确等于 `25,465,587`、direct 的 `sendThrough` 等于本机 IPv4（有本机 IPv4 时）、`log.access` 为 `none`、direct 有 private 的 finalRule 和 `UseIPv4`；xray 在入站端口监听。
- **apply**：
  1. 没有本机 IPv4（`local_ipv4` 与 `public_ipv4` 都空）→ `E_NO_LOCAL_IPV4`（本工具暂不支持纯 IPv6 出口）；
  2. 读模板 → jq 打补丁；模板里没有 tag 为 `direct` 的 freedom 出站时不擅自添加，直接失败；
  3. 备份：本次读到的模板保存为 `/var/lib/vps-pilot/xray-template.prev.json`（0600，每次覆盖，回滚写它）；`xray-template.orig.json` 只在第一次保存（0600，已存在不覆盖），作为最初状态的参考；
  4. 预检：用 3x-ui 自带的 `/usr/local/x-ui/bin/xray-linux-<当前架构>` 执行 `run -test -format json -c <新模板>`（临时文件带 `.json` 扩展名，并显式指定格式），失败 → `E_XRAY_TEMPLATE` 且**不写回**（找不到二进制时警告并跳过预检）；
  5. 写回，`success` 不为 true → `E_XUI_API`；显式重启 xray（面板 API 失败时退回 `systemctl restart x-ui`，仍失败则回滚）；
  6. 等待 `config.json` 生效、xray 在节点端口监听（最长 90 / 60 秒）；任一项不满足（含重启失败）→ 写回 prev 模板并重启，报 `E_XRAY_HARDENING_ROLLED_BACK`。
- **verify**：重新读取模板确认各项存在；`config.json` 已更新；xray 仍在节点端口监听。
- **错误码**：`E_XUI_API_TOKEN`、`E_XUI_API`、`E_NO_LOCAL_IPV4`、`E_XRAY_TEMPLATE`（模板读不出来、结构不符合预期或预检失败）、`E_XRAY_HARDENING_ROLLED_BACK`（加固没有生效，已回滚到原模板）、`E_XRAY_HARDENING_MISSING`（verify 发现缺项，消息里列出缺什么）、`E_XRAY_NOT_LISTENING`
- **输出的事实**：`xray_hardened`、`xray_send_through`

怎么看：面板「Xray 设置」里的完整配置（模板）；或在 VPS 上 `jq '.routing.rules, .outbounds' /usr/local/x-ui/bin/config.json`。
这些规则只在 3x-ui 里，随 3x-ui 卸载一起消失；在面板里手动改模板后重新部署，本步骤会再次补齐缺项。

### client-probe：从你的电脑验证（本地）

1. **TCP 连接** `<VPS 地址>:<入站端口>`（8 秒超时）
   - 超时 → `E_CLIENT_TCP_TIMEOUT`：多半是云厂商安全组没放行，或端口被干扰
   - 拒绝等 → `E_CLIENT_TCP_REFUSED`
2. **TLS 握手**，SNI 设为伪装目标。Reality 对没有通过认证的连接会转发给真实网站，所以应该拿到**伪装目标网站的真实证书**：
   - 证书域名不匹配或证书链不可信 → `E_CLIENT_TLS_FAIL`
   - 通过 → 证明端口 + TLS 可达、xray 在监听、伪装目标握手正常（**不验证 Reality 密钥**；真实可用性请用客户端实测）

> 如果你的电脑正开着全局代理或 TUN 模式，探测会经过代理，结果可能不准。

### export：生成客户端配置（本地）

写入 `<数据目录>/deployments/<主机>/single-3xui/outputs/`：

导出按“出口 → 入口”组织（0.9.0 起）：单机只有一个出口，入口固定顺序为 Reality → Hysteria2 → CDN（开启时）。
节点名统一为 `<节点名称> · Reality`、`<节点名称> · Hysteria2`、`<节点名称> · CDN 备用`（出口组名是 `<节点名称>`），名字里没有 IP，重复导出不变。
所有文件都是 0600，每次导出全部重写。

| 文件                      | 用途                                                                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `share-link.txt`          | `vless://…` 分享链接（主出口的 Reality），兼容旧版                                                                                                                 |
| `share-links.txt`         | 每行一个入口（出口顺序 × 入口顺序），`#备注` 与节点名一致                                                                                                          |
| `entries.json`            | `{ exits: [{ id, name, entries: [{ kind, name, backup, shareLink }] }] }`，供 CLI / 以后的界面展示                                                                 |
| `mihomo.yaml`             | 完整的 Mihomo 配置：每个出口一个手动选择组、`PROXY` 选出口；国内直连用 rule-providers（MetaCubeX/meta-rules-dat，固定 commit）；**没有任何自动测速 / 切换**（D41） |
| `sing-box-outbounds.json` | sing-box 出站片段数组：各入口 + 每个出口一个 `selector` + `proxy` selector（不含 urltest 与 CDN；Hysteria2 内嵌服务端证书）                                        |
| `sing-box-outbound.json`  | 只含主出口 Reality 的 sing-box 出站片段，兼容旧版                                                                                                                  |

规则集的 commit 与 URL 模板在 `playbooks/versions.lock.yaml` 的 `client-rules`（经 jsDelivr 分发）。
找不到出口的 Hysteria2 事实（例如旧部署没有跑过 add-hysteria2）时只导出 Reality 入口并给出警告。

部署完成后 CLI 按出口分组显示每个入口的分享链接和终端二维码，之后可以随时用 `vps-pilot show <计划或主机>` 再看（`--no-qr` 只看链接，`--json` 输出 entries.json）。

> 从 0.8.x 升级：节点名改成了 `<节点名称> · Reality` / `· Hysteria2` / `· CDN 备用`（`sing-box-outbound.json` 的 tag 也随之改变），客户端重新导入时会新增节点而不是更新原有节点，请删掉旧节点；引用旧 tag 的自定义配置需要同步修改。

## 部署之后

| 想做什么             | 命令                                                  |
| -------------------- | ----------------------------------------------------- |
| 看节点配置和二维码   | `vps-pilot show <主机>`                               |
| 打开面板             | `vps-pilot tunnel <主机>`，然后在浏览器打开显示的地址 |
| 重新部署（凭据不变） | `vps-pilot deploy <主机>`                             |
| 查看失败记录         | `vps-pilot incidents`                                 |

## VPS 上会留下什么

| 位置                                                                                            | 内容                                                                            |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `/usr/local/x-ui/`、`/etc/x-ui/`                                                                | 3x-ui 程序和数据库                                                              |
| `/etc/x-ui/vps-pilot-hy2/`                                                                      | Hysteria2 自签证书和私钥（reset 会删除）                                        |
| `/etc/x-ui/cf-origin/`                                                                          | CDN 备用入口的 Origin CA 证书和私钥（开启 cdn 时；reset 会删除）                |
| `/etc/vps-pilot/cdn-allow.nft`、`vps-pilot-cdn-allow.service`                                   | CDN 回源端口只放行 Cloudflare 网段（开启 cdn 时；reset 会删除）                 |
| `/var/backups/vps-pilot/baseline/`                                                              | 基线记录（reset 用，不会被 reset 删除）                                         |
| `/var/lib/vps-pilot/`                                                                           | 标记文件（apt 刷新时间、安装标记）                                              |
| `/etc/sysctl.d/90-vps-pilot-net.conf`、`90-vps-pilot-swap.conf`                                 | BBR、swappiness                                                                 |
| `/etc/sysctl.d/90-vps-pilot-exit.conf`                                                          | 关闭 TCP 时间戳（reset 会删除并恢复）                                           |
| `/etc/vps-pilot/exit-fingerprint.nft`、`/etc/systemd/system/vps-pilot-exit-fingerprint.service` | 出口 TTL 128 的 nftables 规则和开机加载服务（reset 会删除）                     |
| `/etc/needrestart/conf.d/90-vps-pilot.conf`                                                     | 关闭 needrestart 弹窗                                                           |
| `/etc/systemd/journald.conf.d/90-vps-pilot.conf`                                                | 日志上限                                                                        |
| `/etc/fail2ban/jail.d/90-vps-pilot-sshd.local`                                                  | fail2ban sshd                                                                   |
| `/etc/ssh/sshd_config.d/01-vps-pilot.conf`                                                      | 关闭密码登录（reset 会删除）                                                    |
| `~/.ssh/authorized_keys`                                                                        | vps-pilot 公钥一行（reset 保留）                                                |
| `/etc/ssh/sshd_config.d/00-vps-pilot-port.conf` 等                                              | 修改过的 SSH 端口（reset 保留，见 [ssh-port](../../common/ssh-port/README.md)） |
| `/etc/apt/apt.conf.d/20auto-upgrades`                                                           | 自动安全更新                                                                    |
| `/swapfile-vps-pilot`                                                                           | swap（需要时）                                                                  |
| ufw 规则                                                                                        | 仅开启防火墙时                                                                  |

撤销这些改动：`vps-pilot reset <主机>`（见 [reset 方案](../reset/README.md)）。

## 被其他方案复用（参数）

`add-inbound`、`add-hysteria2`、`xray-hardening`、`client-probe`、`export` 的入站端口优先取 `with.inboundPort`（脚本里是 `WITH_INBOUND_PORT`），没有再退回方案输入 `inboundPort`；本方案显式传 `inboundPort: ${inputs.inboundPort}`。`client-probe` / `export` 另支持 `with.server`、`with.port`、`with.exitRole`（客户端连的地址 / 端口，以及密钥所属角色），供 relay-landing 经中转模式使用。
