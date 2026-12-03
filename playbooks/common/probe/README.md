# common/probe：环境探测

**只读，不改动 VPS 上的任何东西。** 结果以“事实”（fact）的形式保存，后续步骤通过 `FACT_*` 变量使用。
这个模块在拿到系统信息之前运行，所以不加载系统适配层。

## 步骤

### 1. system：探测系统与资源

| 做什么                                 | 说明                                                                                                                   |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 读 `/etc/os-release`                   | 只接受 Ubuntu / Debian，其他系统直接失败                                                                               |
| 对照 `versions.lock.yaml` 的已验证版本 | Ubuntu 22.04 / 24.04、Debian 12 / 13；其他版本失败（输入 `allowUntestedOs=true` 可放行）                               |
| 架构                                   | `dpkg --print-architecture`，只接受 amd64 / arm64                                                                      |
| 虚拟化                                 | `systemd-detect-virt`；LXC / OpenVZ 等容器标记出来，后面的 BBR、swap 会自动跳过                                        |
| PID 1 必须是 systemd                   | 3x-ui 和回滚任务都依赖 systemd                                                                                         |
| 资源                                   | CPU 核数、内存、swap、根分区剩余空间（< 1GB 直接失败）                                                                 |
| SSH 端口                               | `sshd -T` 读全部实际端口（ssh.socket 激活时改读 `systemctl show ssh.socket -p Listen`），探测不到时为空（不再默认 22） |
| 是否已有 3x-ui                         | 只记录，不判断（由安装步骤决定）                                                                                       |

**输出的事实**：`os_id`、`os_version`、`os_codename`、`os_pretty`、`os_family`（apt）、`os_tested`、`kernel`、
`arch`、`virt`、`virt_container`、`cpu_cores`、`mem_mb`、`swap_mb`、`disk_free_mb`、`ssh_port`、`ssh_ports`、`xui_present`

**错误码**：`E_OS_UNSUPPORTED`、`E_OS_UNTESTED`、`E_ARCH_UNSUPPORTED`、`E_NO_SYSTEMD`、`E_DISK_LOW`

### 2. network：探测网络

| 做什么                     | 说明                                                                        |
| -------------------------- | --------------------------------------------------------------------------- |
| 公网 IPv4                  | 依次请求 ipify / icanhazip / ident.me                                       |
| 默认网卡、MTU、网卡上的 IP | 网卡 IP ≠ 公网 IP 说明是 NAT（包括 AWS、GCP、Oracle 这类 1:1 NAT）          |
| IPv6                       | 有默认路由且能访问 IPv6 网站才算有                                          |
| GitHub 是否可达            | 3x-ui 要从 GitHub 下载，不可达会提前警告                                    |
| 时钟偏差                   | 和 Cloudflare 返回的 HTTP Date 比较；Reality 对时间敏感，偏差 > 30 秒会警告 |

没有 curl 的极简镜像会跳过网络探测（curl 在 init 模块里安装）。

**输出的事实**：`public_ipv4`、`default_iface`、`mtu`、`local_ipv4`、`behind_nat`、`has_ipv6`、
`github_reachable`、`clock_skew_sec`

这一步只警告不失败。

### 3. inventory：盘点现有服务与端口（现状模式用）

只读，不写任何文件、不启动或停止服务。不加载系统适配层，只用 `ss`、`systemctl`、`ufw`、`nft` 等；命令不存在时降级为空值 / 0。
没有 check：每次都重新采集；verify 确认取值合法（`inv_ufw` 为三选一，其余开关为 0/1）。

| 事实             | 取值                               | 说明                                                                                                                                                            |
| ---------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inv_tcp_ports`  | 逗号分隔、升序去重，如 `22,80,443` | 非回环地址上监听的 TCP 端口（排除 127.0.0.0/8、::1、::ffff:127.*）                                                                                              |
| `inv_tcp_owners` | `端口:进程名` 逗号连接             | `ss -ltnpH` 取得，拿不到写 `?`；进程名含空格时保留整段（逗号换成空格）；ss 里是内核截断的 comm（如 `xray-linux-amd6`）；socket 激活的 sshd 进程名可能是 systemd |
| `inv_3xui`       | `1` / `0`                          | 存在 x-ui 服务单元或 `/usr/local/x-ui`                                                                                                                          |
| `inv_3xui_ours`  | `1` / `0`                          | 本工具的安装标记 `/var/lib/vps-pilot/xui-installed` 存在（含 `pending`）；用来在续跑时认出自己装的 3x-ui                                                        |
| `inv_xray`       | `1` / `0`                          | 存在独立的 xray：xray 服务单元，或 PATH 中有 xray                                                                                                               |
| `inv_singbox`    | `1` / `0`                          | sing-box 服务单元或二进制                                                                                                                                       |
| `inv_web`        | 逗号分隔                           | `nginx`、`caddy`、`apache2`、`httpd` 中正在运行（`systemctl is-active`）的，没有则空                                                                            |
| `inv_docker`     | `1` / `0`                          | docker 服务 active                                                                                                                                              |
| `inv_ufw`        | `active` / `inactive` / `absent`   | ufw 状态                                                                                                                                                        |
| `inv_nftables`   | `1` / `0`                          | `nft list ruleset` 里有 rule（不只是空表）；没有 nft 命令为 0                                                                                                   |

**错误码**：`E_INVENTORY`（取值异常，正常不会出现）
