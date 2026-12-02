# 真机测试第 1 轮：单机（single-3xui）

日期：2026-12-02
执行：开发会话（Claude Code 会话 → pi 会话接力）+ 维护者提供机器与 Cloudflare 权限
数据目录：`~/vps-pilot-test1`（`VPS_PILOT_HOME`）

## 测试环境

- 方案：single-3xui v0.9.0（首轮）→ v0.9.1（修复后续跑）
- 机器：67.214.178.60（root，SSH 22 → 部署后改到 16498），重装后的 Ubuntu 22.04 LTS（jammy），amd64，kvm，1 核 / 971 MB
- 本机：Linux（WSL），无代理
- 排错模型：MiniMax-M3.1-Flash（OpenAI 兼容接口）——`provider test` 通过（连通性 + 工具调用）
- Cloudflare：账号 `xavierwang2618@icloud.com`，域名 `xavierwang2618.de5.net`（NS 已指向 Cloudflare，DNS 托管在 Cloudflare）
- 入口：计划 `lisa-single`（`single` 拓扑、`features.cdn=true`、推荐安全配置、启用 agent 排错）

## 结果

- [x] 界面（`vps-pilot ui`）走完整向导 → 总览 → 部署 → 导出，登录 / 添加主机 / SSE 进度都正常
- [x] 单机 41 步全部跑完（首轮在第 33 步 `add-hysteria2` 失败，修复剧本后续跑通过）
- [x] 三个入口都创建成功：Reality（TCP 21733）、Hysteria2（UDP 21733）、CDN 备用（XHTTP，回源 2087）
- [x] 本机探测：`client_probe=ok`、`cdn_probe=ok`（经 Cloudflare 回源可达）
- [ ] 客户端实际上网（维护者导入 mihomo.yaml / 分享链接后验证）
- [x] 内置排错 agent 正确判定“剧本缺陷”，没有在服务器上乱改

## 第 1 轮发现的缺陷（已修）

### 1. `add-hysteria2` / `add-cdn-inbound` 必定失败：E_XUI_INBOUND_MISMATCH

- 现象：首轮部署在 `single-3xui/add-hysteria2` 失败（`E_XUI_INBOUND_MISMATCH`）。
- agent 的诊断（原文要点）：3x-ui 3.12.0 的 `GET /inbounds/list` 返回的 `settings` / `streamSettings` **已经是 JSON 对象**，
  而剧本用 `.settings | fromjson` 解析（jq 的 `fromjson` 只接受字符串），jq 退出码 5、stdout 为空 → 比较恒为 false → 每次重跑都删建入站。
  agent 判定为 **playbook_bug**，按规则没有在服务器上做变通，只记录了错题。
- 修复：分支 `playbook/fix-panel-json-form`（single-3xui 0.9.1 / relay-landing 0.5.1）：
  归一化过滤器 `VP_JQ_ASOBJ` 放进 `playbooks/lib/common.sh`，三处步骤统一引用；比较时同时看 jq 退出码与两侧非空，
  解析失败一律判为“不一致”；错误文案保持不变（错题本按文案匹配），面板返回的形态写进日志。
- 错题：`knowledge/incidents/2026-12-02-8ba20dbb.yaml`（status: absorbed）。
- 验证：修复后续跑，`add-hysteria2` 状态 **satisfied**（没有删重建），`add-cdn-inbound` 一次通过。

## 部署后的实际状态（事实）

| 项        | 值                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------ |
| SSH       | 仅密钥登录，端口 16498（22 已关），fail2ban 已装                                                                         |
| 系统      | 时区 America/Los_Angeles、swap 1024 MB、BBR、journald 100M、安全自动更新已开                                             |
| 面板      | 3x-ui 3.12.0，只监听 127.0.0.1:2096                                                                                      |
| Reality   | 入站 `vps-pilot-21733`（TCP 21733），伪装目标 www.microsoft.com                                                          |
| Hysteria2 | 入站 `vps-pilot-hy2-21733`（UDP 21733），自签证书钉扎（pinSHA256 见 state.json）                                         |
| CDN       | `cdn-f12d.xavierwang2618.de5.net` → 67.214.178.60（橙云），Origin CA 证书到 2041-11-28，回源 2087 只放行 Cloudflare 网段 |
| 出口指纹  | TTL 128、关闭 TCP 时间戳、sendThrough = 67.214.178.60                                                                    |

## Cloudflare 侧改动（本轮由维护者授权）

- `xavierwang2618.de5.net` 的 SSL/TLS 模式：`full` → **strict**（Origin CA 证书需要）。
- 新增 DNS 记录：`cdn-f12d.xavierwang2618.de5.net` A → 67.214.178.60（代理开启，由工具创建）。
- Bot Fight Mode：该 zone 没有这个设置项（未开启），无需处理。
- 另一个 zone `xavierwang.de5.net` 未改动。

## 客户端实测（2026-12-02，用本机 mihomo v1.19.34 / sing-box v1.14.7 跑真实流量）

用导出的 `outputs/mihomo.yaml` 起本地代理（mixed-port 7890），分别选中三个入口访问 `api.ipify.org` 与
`google.com/generate_204`：

| 入口                         | 结果                | 出口 IP       |
| ---------------------------- | ------------------- | ------------- |
| Reality（TCP 21733）         | ✅ 通（修完导出后） | 67.214.178.60 |
| Hysteria2（UDP 21733）       | ✅ 通               | 67.214.178.60 |
| CDN 备用（XHTTP，回源 2087） | ✅ 通               | 67.214.178.60 |

### 第 2 个缺陷（已修）：导出的 mihomo 配置缺 `support-x25519mlkem768`，Reality 入口连不上

- 现象：mihomo 用工具导出的配置连 Reality 报 `REALITY authentication failed`；同一个节点用 sing-box（v1.14.7）
  却正常。mihomo debug 日志：`REALITY Authentication: false` / `is using X25519MLKEM768 ...: false`。
- 根因：3x-ui 3.12.0 自带 **xray 26.11.9**，新的 REALITY 服务端要求客户端用 **X25519MLKEM768 混合密钥交换**
  （客户端 ClientHello 要和最新 Chrome 指纹一致）；mihomo 默认不启用这个（要显式开 `support-x25519mlkem768: true`），
  sing-box 1.12+ 默认就开。结论来自客户端日志与对照实验，xray 侧未逐行确认。
- 排查过程中确认过的（都不是原因）：密钥对本身正确（服务端私钥推导出的公钥与客户端配置一致）、xray 要的是
  base64url 无填充（用标准 base64 会直接报 `invalid "privateKey"`）、shortId / uuid / serverNames / target 都对得上、
  3x-ui 生成给 xray 的配置里少了 `realitySettings.settings`（手动补上也不影响）。
- 修复：导出的 mihomo 配置里加上 `support-x25519mlkem768: true`，并在文件头注明 Reality 需要客户端支持该握手
  （mihomo 需支持该选项，sing-box 需 1.12+）。
- 验证：修完重新导出 `outputs/mihomo.yaml`，三个入口全部通。
- 附带发现：内置巡检对 Reality 是**假阳性**——它只做普通 TLS 握手，未认证的客户端会被“伪装目标”接管，握手照样成功，
  所以探测显示“Reality 握手成功”但客户端其实用不了。待改进。

## 待维护者验证

- [ ] 客户端（mihomo / 小火箭 / v2rayN）导入 `outputs/mihomo.yaml` 或分享链接，实际上网是否正常（Windows / macOS / 手机端）
  - 已在本机 Linux 验证内核：**mihomo v1.19.34**（用导出的 mihomo.yaml）与 **sing-box v1.14.7**（用导出的出站片段）都通；
  - **分享链接（vless://）只在 Xray 内核上测过 mihomo 之外的情况还没测**（Xray 内核客户端如 v2rayN 是否需要额外开关，待验证）
- [x] Hysteria2 入口在客户端可用（证书钉扎）
- [x] CDN 备用入口在客户端可用（XHTTP，需 mihomo ≥ v1.19.22）
- [ ] `vps-pilot reset lisa`（还原）后再部署能否跑通

## 顺带验证的（同一台 VPS / 本机 Linux）

- `vps-pilot daemon check`（一次性巡检）：Reality 握手成功（ALPN=h2）、CDN 备用握手成功（HTTP 404 = 已到达 xray）、SSH 16498 端口 TCP 通；Hysteria2（UDP）本机无法检测，跳过。
- `vps-pilot daemon install`（Linux）：写成 systemd **用户**服务 `~/.config/systemd/user/vps-pilot-daemon.service`，
  `systemctl --user enable --now` 后状态 `active (running)`，日志有“常驻巡检启动”“巡检完成：1 个出口，0 条通知”。
  默认只在你登录期间运行；未登录也要跑需要自己执行 `loginctl enable-linger $USER`（需要权限）。
- 部署后的 SSH：仅密钥登录、端口 16498。本机生成的私钥可用 `vps-pilot host export-key lisa` 导出（`~/vps-pilot-test1` 里的私钥别删）。

## 备注

- 本轮只测了“全新重装的 Ubuntu 22.04 / apt 系 / root 密码登录”这一种环境。
- 防火墙默认关闭（推荐配置），`common/firewall` 未覆盖。
- 未测：中转 + 落地（relay-landing）、Ubuntu 24.04 / Debian、Windows / macOS 常驻服务。
