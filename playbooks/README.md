# 剧本总览

剧本就是“部署步骤清单”。编排器在你本机按顺序执行这些步骤：远程步骤通过 SSH 在 VPS 上以 root 运行，本地步骤在你的电脑上运行。
**正常情况下全程不调用大模型**，只有某一步失败时才启动排错 agent。

## 目录

| 目录                    | 作用                                                            | 说明文档                                                           |
| ----------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------ |
| `lib/common.sh`         | 步骤运行时：输出协议、check → apply → verify 流程、通用工具函数 | 见本文“每一步是怎么执行的”                                         |
| `lib/os/apt.sh`         | 系统适配层（Ubuntu / Debian）：装包、防火墙                     | 见本文“系统适配层”                                                 |
| `common/probe`          | 环境探测（只读）                                                | [common/probe/README.md](common/probe/README.md)                   |
| `common/baseline`       | 基线备份（供 reset 还原）                                       | [common/baseline/README.md](common/baseline/README.md)             |
| `common/init`           | 系统初始化                                                      | [common/init/README.md](common/init/README.md)                     |
| `common/optimize`       | 网络优化（BBR）                                                 | [common/optimize/README.md](common/optimize/README.md)             |
| `common/security`       | fail2ban                                                        | [common/security/README.md](common/security/README.md)             |
| `common/ssh-key`        | 密钥登录（待引擎支持）                                          | [common/ssh-key/README.md](common/ssh-key/README.md)               |
| `common/sshd-harden`    | 关闭密码登录（带回滚）                                          | [common/sshd-harden/README.md](common/sshd-harden/README.md)       |
| `common/firewall`       | 防火墙（带防失联回滚）                                          | [common/firewall/README.md](common/firewall/README.md)             |
| `schemes/single-3xui`   | 方案：单机 3x-ui + Reality                                      | [schemes/single-3xui/README.md](schemes/single-3xui/README.md)     |
| `schemes/reset`         | 方案：还原（撤销本工具的改动）                                  | [schemes/reset/README.md](schemes/reset/README.md)                 |
| `schemes/relay-landing` | 方案：中转 + 落地（草案，待多主机引擎）                         | [schemes/relay-landing/README.md](schemes/relay-landing/README.md) |
| `versions.lock.yaml`    | 3x-ui 版本、安装脚本 sha256、支持的系统列表                     |                                                                    |
| `AGENT.md`              | 给排错 agent 看的通用指南                                       |                                                                    |

## 完整流程（single-3xui）

```
  你的电脑                                   VPS（root）
┌──────────────────┐
│ 生成密钥并保存   │  面板账号密码、端口、路径、UUID、Reality 密钥对、shortId
│ （本地加密库）   │
└────────┬─────────┘
         │ SSH
         ▼
 ┌─ common/probe（只读）──────────────────────────────────────────┐
 │ 1  system         系统 / 架构 / 虚拟化 / 资源 / SSH 端口       │
 │ 2  network        公网 IP / NAT / IPv6 / GitHub / 时钟偏差     │
 ├─ common/baseline ──────────────────────────────────────────────┤
 │ 3  snapshot       记录系统原始状态（只记第一次，供 reset 用）  │
 ├─ common/init ──────────────────────────────────────────────────┤
 │ 4  apt-prepare    关 needrestart 弹窗，刷新软件源              │
 │ 5  upgrade        升级系统软件包                               │
 │ 6  reboot         需要时重启并重连                  （本地）   │
 │ 7  base-packages  curl、jq、openssl 等                         │
 │ 8  timezone       按 VPS 位置设置时区                          │
 │ 9  time-sync      NTP 时间同步                                 │
 │ 10 swap           按内存和磁盘计算 swap，swappiness=10         │
 │ 11 journald       日志上限 100M                                │
 │ 12 auto-upgrades  安全自动更新                                 │
 ├─ common/optimize / security ───────────────────────────────────┤
 │ 13 bbr            BBR + fq（容器自动跳过）                     │
 │ 14 fail2ban       保护 SSH                                     │
 ├─ single-3xui ──────────────────────────────────────────────────┤
 │ 15 install-3xui   官方脚本非交互安装 3x-ui v3.12.0             │
 │ 16 panel-lockdown 面板只监听 127.0.0.1                         │
 │ 17 reality-target 检查伪装网站支持 TLS1.3 + h2                 │
 │ 18 add-inbound    面板 API 创建 VLESS+Reality+Vision 入站      │
 ├─ common/firewall（默认关闭）───────────────────────────────────┤
 │ 19 enable         ⚠ 开启 ufw，先安排自动回滚                   │
 │ 20 ssh-recheck    新 SSH 连接确认没失联             （本地）   │
 │ 21 confirm        取消回滚                                     │
 └────────────────────────────────────────────────────────────────┘
         │
         ▼
 22 client-probe  本机连入站端口 + TLS 握手（端口+TLS可达，不验密钥） （本地）
 23 export        生成分享链接 / Mihomo / sing-box 配置      （本地）
```

还原：`vps-pilot reset <主机>` 运行 [reset 方案](schemes/reset/README.md)，按基线撤销上面的改动。

## 每一步是怎么执行的

编排器把下面几部分拼成一个脚本，通过 stdin 交给 VPS 上的 `bash -s`（非 root 用户用 `sudo -n bash -s`）：

```
set -Eeuo pipefail
export IN_* / FACT_* / WITH_* / SECRET_*   ← 输入、之前步骤的事实、参数、密钥
lib/common.sh                               ← 运行时
lib/os/apt.sh                               ← 系统适配层（probe 不加载）
<步骤脚本>                                   ← 定义 step_check / step_apply / step_verify
vp_main </dev/null
```

`vp_main` 的逻辑：

```
step_check 返回 0（已经满足）？
   ├─ 是 → step_verify → 结果 satisfied（跳过，不做改动）
   └─ 否 → step_apply → step_verify → 结果 ok
任何地方 vp_fail E_XXX → 结果 failed，带错误码
不适用（例如容器里开不了 BBR）→ 结果 not_applicable，继续下一步
```

所以**每一步都可以重复执行**：已经做过的会被 check 识别出来直接跳过。断点续跑和 agent 重跑都靠这一点。

## 开发模式（--no-agent）

开发和调试剧本时用 `--no-agent`：失败就停下，保留现场，不让工具里的 agent 在服务器上做变通（见 docs/design.md D16、D17）。

```bash
vps-pilot deploy <主机> --no-agent --fresh -y -d -v     # 从头完整执行
vps-pilot deploy <主机> --no-agent --resume -y -v       # 从中断处继续
vps-pilot deploy <主机> --no-agent --only add-inbound -y -v   # 只重跑一步
vps-pilot deploy <主机> --no-agent --from install-3xui -y -v  # 从某一步开始
vps-pilot exec <主机> journalctl -u x-ui -n 50          # 上机排查（输出打码）
```

## 失败时发生什么

```
步骤失败（错误码 + 输出）
   │
   ├─ 没配置模型 → 直接停下，记一条错题，告诉你从哪继续
   │
   └─ 已配置模型 → 启动排错 agent
         ├─ 读：错误、输出末尾、步骤脚本、AGENT.md、错题本里相似的问题
         ├─ 诊断：在 VPS 上跑只读命令
         ├─ 修复：最小改动（危险命令会被拦截或先问你）
         ├─ rerun_step：重跑这一步，通过 → 继续后面的步骤
         └─ 修不好 → give_up，告诉你需要做什么
   │
   └─ 结果写入错题本（已脱敏）
```

下次用 `vps-pilot deploy <主机>` 会询问是否从中断处继续，已经成功的步骤直接跳过。

## 系统适配层（lib/os/apt.sh）

只包装在不同发行版上确实不一样的操作：

| 函数                                                                                                               | 作用                                                                                    |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `pkg_update`                                                                                                       | `apt-get update`，失败重试 3 次                                                         |
| `pkg_install 包…`                                                                                                  | 只装缺少的包；等 dpkg 锁（最多 10 分钟）、不弹交互、失败时刷新索引再试                  |
| `pkg_installed 包`                                                                                                 | 是否已安装                                                                              |
| `os_quiet_needrestart`                                                                                             | 永久关闭 needrestart 的交互弹窗                                                         |
| `fw_ensure_installed` / `fw_enable` / `fw_allow_tcp` / `fw_allows_tcp` / `fw_allows_tcp_anywhere` / `fw_is_active` | ufw 操作（`fw_allows_tcp_anywhere`：对任意来源放行且前面没有 DENY / REJECT 才算已放行） |

## 本地数据在哪

| 内容                       | 位置（Linux 举例：`~/.config/vps-pilot/`）        |
| -------------------------- | ------------------------------------------------- |
| 部署状态（每步结果、事实） | `deployments/<主机>/single-3xui/state.json`       |
| 运行日志（已脱敏）         | `deployments/<主机>/single-3xui/logs/*.log`       |
| 客户端配置                 | `deployments/<主机>/single-3xui/outputs/`         |
| 错题本                     | `incidents/*.yaml`                                |
| 密钥（加密）               | `vault.json`（主密钥在系统钥匙串或 `master.key`） |

Windows 在 `%APPDATA%\vps-pilot`，macOS 在 `~/Library/Application Support/vps-pilot`。
