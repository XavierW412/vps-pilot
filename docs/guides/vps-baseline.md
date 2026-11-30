# VPS 初始化基线清单

参考：vpsknow.com《购机后必做清单》《Linux 系统初始化与优化指南》（2026-07-27 版），
按“代理节点 + 自动化执行”的场景重新取舍。每一项都写明：做不做、由哪个剧本模块做、怎么做。

图例：✅ 默认执行　⚙️ 可选（输入开关）　📋 提醒用户手动做　❌ 不做（说明原因）

## 总表

| #   | 项目                          | 决定        | 模块                         | 说明                                                                                                                    |
| --- | ----------------------------- | ----------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 1   | IP 健康体检                   | 📋          | 部署前提醒                   | 多点 Ping（itdog.cn、ping.pe）、IP 纯净度（Scamalytics、AbuseIPDB）。商家通常 24–72 小时内可免费换 IP，**先体检再部署** |
| 2   | 确认控制台 / VNC 可用         | 📋          | 部署前提醒                   | 改 SSH、防火墙前必须确认有救援入口                                                                                      |
| 3   | 基线备份                      | ✅          | `common/baseline`            | 部署前记录系统原始状态，用于还原（见“备份与还原”）                                                                      |
| 4   | 系统更新                      | ✅          | `common/update`              | `apt-get upgrade`；需要重启时自动重启并重连                                                                             |
| 5   | 时区                          | ✅          | `common/init`                | **按 VPS 所在位置自动设置**（根据公网 IP 查询时区），也可手动指定                                                       |
| 6   | 时间同步                      | ✅          | `common/init`                | systemd-timesyncd（已有 chrony 则用 chrony）                                                                            |
| 7   | Swap                          | ✅          | `common/init`                | **按内存和磁盘大小计算**，并设置 `vm.swappiness=10`                                                                     |
| 8   | journald 日志上限             | ✅          | `common/init`                | `SystemMaxUse=100M`，防止小硬盘被日志写满                                                                               |
| 9   | 安全自动更新                  | ✅          | `common/init`                | unattended-upgrades，只更新安全补丁，不升级大版本，不自动重启                                                           |
| 10  | BBR + fq                      | ✅          | `common/optimize`            | 容器虚拟化自动跳过；启用前后应实测对比                                                                                  |
| 11  | Fail2ban（sshd）              | ✅          | `common/security`            | 1 小时封禁 / 10 分钟内 5 次失败                                                                                         |
| 12  | SSH 密钥登录                  | ⚙️          | `common/ssh-key`（下一阶段） | 本机生成 ed25519 → 上传公钥 → **新连接用密钥验证** → 再关闭密码登录（带自动回滚）                                       |
| 13  | UFW 防火墙                    | ⚙️ 默认关闭 | `common/firewall`            | 在 lisa 上开启时会断开已建立的 SSH 连接，原因查明之前默认关闭（见测试记录问题 3）                                       |
| 14  | 修改 SSH 端口                 | ❌          |                              | 只能减少日志噪声，不能替代认证；还会增加失联风险                                                                        |
| 15  | 新建普通用户 + 禁止 root 登录 | ❌（暂不）  |                              | 单人使用的代理节点，root + 密钥 + fail2ban 已足够；以后多人使用时再加                                                   |
| 16  | 文件描述符上限                | ❌          |                              | xray（Go）启动时会自动把软限制提到硬限制，systemd 默认硬限制已足够；出现 “Too many open files” 再处理                   |
| 17  | 修改 DNS                      | ❌          |                              | 云厂商 DNS 可能负责解析内网地址，随意替换反而出问题                                                                     |

## 关键细节

### Swap 大小规则

| 物理内存                         | Swap                        | 说明 |
| -------------------------------- | --------------------------- | ---- |
| ≤ 600MB（512MB 档）              | 1GB                         |      |
| ≤ 1.2GB（1GB 档，显示为 9xx MB） | 2GB；硬盘剩余 < 10GB 时 1GB |      |
| ≤ 4.5GB（2–4GB 档）              | 2GB                         |      |
| ≤ 8.5GB                          | 1GB                         | 兜底 |
| > 8.5GB                          | 不加                        |      |

- Swap 不超过硬盘剩余空间的 25%。
- 已有 swap 的不动（只调整 swappiness）。
- `vm.swappiness=10` 写在 `/etc/sysctl.d/90-vps-pilot-swap.conf`，不追加到 `/etc/sysctl.conf`。
- 容器虚拟化（OpenVZ / LXC）通常无法自建 swap，自动跳过。

### 时区

- 默认 `auto`：在 VPS 上查询公网 IP 的地理位置（依次尝试 ipinfo.io、ip-api.com），取返回的 IANA 时区（例如 `Asia/Tokyo`）。
- 查询失败时保持系统当前时区，并给出警告，不会失败。
- 也可以手动指定，例如 `UTC`、`Asia/Shanghai`。
- 用 `timedatectl set-timezone` 设置；容器里不生效时，退回到 `ln -sf /usr/share/zoneinfo/<时区> /etc/localtime`。

### 系统更新与重启

- `apt-get upgrade`（保留本地配置文件，不弹交互）。
- 更新后如果出现 `/var/run/reboot-required`（例如内核更新），在流程**最前面**自动重启：
  先发出重启命令，再等待 SSH 恢复（最多 5 分钟），然后重连继续。
- 放在最前面的原因：新系统的内核往往很旧（lisa 是 5.15.0-30），早重启可以避免后面的步骤运行在旧内核上。

### 自动安全更新

写入 `/etc/apt/apt.conf.d/20auto-upgrades`（不用 `dpkg-reconfigure` 交互界面）：

```
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
```

Ubuntu 默认只启用安全源（`-security`）；不开启自动重启。

### Fail2ban

`/etc/fail2ban/jail.d/90-vps-pilot-sshd.local`：

```ini
[sshd]
enabled  = true
port     = <实际 SSH 端口>
backend  = systemd
bantime  = 1h
findtime = 10m
maxretry = 5
```

- `backend = systemd`：Ubuntu 22.04+ / Debian 12+ 不一定有 `/var/log/auth.log`。
- 先 `fail2ban-client -t` 校验，再启动，最后用 `fail2ban-client status sshd` 确认 jail 在运行。
- 3x-ui 安装时也会配置 fail2ban（它自己的 IP 限制 jail），文件名不同，互不影响。
- 被误封时：在控制台执行 `fail2ban-client set sshd unbanip <你的 IP>`。

## 备份与还原

开发阶段需要反复“还原 → 重新部署”。三种方式，从可靠到方便：

| 方式                     | 可靠程度 | 说明                                                                 |
| ------------------------ | -------- | -------------------------------------------------------------------- |
| 厂商快照                 | 最可靠   | 在厂商后台对**刚重装好的系统**做快照，出问题时一键回滚。需要厂商支持 |
| 重装系统                 | 可靠     | 厂商后台重装，然后 `vps-pilot host trust <主机>` 重新信任主机指纹    |
| 工具还原（`reset` 方案） | 尽力而为 | 按基线记录撤销本工具做过的改动，适合开发时快速迭代，**不等同于快照** |

### 基线记录（common/baseline，部署的第一步）

只在第一次部署时记录，之后不覆盖。保存在 VPS 的 `/var/backups/vps-pilot/baseline/`：

- `packages.txt`：已安装的软件包（`dpkg-query`）
- `etc.tar.gz`：`/etc` 打包
- `services.txt`：已启用的服务
- `sysctl.txt`、`timezone.txt`、`swap.txt`、`ufw.txt`、`crontab.txt`

### 工具还原（reset 方案）会做什么

1. 卸载 3x-ui，删除 `/usr/local/x-ui`、`/etc/x-ui`；
2. 删除本工具写入的配置文件：`/etc/sysctl.d/90-vps-pilot-*`、`/etc/needrestart/conf.d/90-vps-pilot.conf`、
   `/etc/systemd/journald.conf.d/90-vps-pilot.conf`、`/etc/fail2ban/jail.d/90-vps-pilot-*`、`/etc/apt/apt.conf.d/20auto-upgrades`（基线里没有时）；
3. 关闭并删除本工具创建的 swap；
4. 关闭 ufw（基线里是关闭的话）并清空规则；
5. 恢复基线时区；
6. 卸载基线之后新装的软件包（基线里没有的才卸载）；
7. 删除 `/var/lib/vps-pilot`（保留 `/var/backups/vps-pilot`）。

不会恢复：系统更新升级过的软件包版本、已经重启过的内核。这些只有快照或重装才能还原。
