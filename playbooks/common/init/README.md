# common/init：系统初始化

让一台新装的 Ubuntu / Debian 具备后续步骤需要的基础环境。规则来源见
[docs/guides/vps-baseline.md](../../../docs/guides/vps-baseline.md)。所有步骤都可以重复执行。

参数：`timezone`（默认 `auto`，按 VPS 位置自动设置）。

## 步骤

### apt-prepare：准备包管理器

- **check**：30 分钟内刷新过软件源索引（标记文件 `/var/lib/vps-pilot/apt-updated-at`）就跳过。
- **apply**：写入 `/etc/needrestart/conf.d/90-vps-pilot.conf`（自动重启服务、不弹交互）；`apt-get update`，失败重试 3 次。apt 自己等 dpkg 锁，最多 10 分钟。
- **错误码**：`E_PKG_UPDATE`

### upgrade：升级系统软件包

- **check**：`apt-get -s --with-new-pkgs upgrade` 没有可升级的包。
- **apply**：`apt-get -y --with-new-pkgs upgrade`（等同 `apt upgrade`：允许装新依赖，例如新内核；不删除包；保留本地配置）。
- **verify**：仍有可升级的包时只警告（可能是被保留的包）；检查 `/var/run/reboot-required`。
- **输出的事实**：`reboot_required`、`kernel`
- **错误码**：`E_PKG_UPGRADE`

### reboot：需要时重启并重连（在你本机运行）

- `reboot_required` 不是 1 → 不适用，跳过。
- 否则：记下 `boot_id` → 用 `systemd-run` 3 秒后重启（命令能正常返回）→ 等 20 秒 → 每 10 秒尝试重连 →
  连上且 `boot_id` 变了才算成功。最多等约 6 分钟。
- **输出的事实**：`reboot_required=0`、`kernel`
- **错误码**：`E_REBOOT`、`E_REBOOT_TIMEOUT`

放在前面的原因：新系统的内核往往很旧，早重启可以避免后面的步骤运行在旧内核上。

### base-packages：安装基础依赖

`curl ca-certificates openssl tar socat cron tzdata jq iproute2 procps`（只装缺少的）。

- **错误码**：`E_PKG_INSTALL`

### timezone：设置时区

- `auto`：依次通过 HTTPS 查询 `ipinfo.io/timezone`、`get.geojs.io/v1/ip/geo.json`，得到 VPS 公网 IP 所在地的时区。
- 查不到：保持当前时区，只警告，不失败。
- 设置：`timedatectl set-timezone`；容器里不可用时改用 `/etc/localtime` 软链接。
- **输出的事实**：`timezone`
- **错误码**：`E_TZ_INVALID`、`E_TZ_NOT_SET`

### time-sync：开启时间同步

- 没装 chrony 时安装并启用 systemd-timesyncd，`timedatectl set-ntp true`。
- **输出的事实**：`ntp_synchronized`
- **错误码**：`E_TIME_SYNC`

### swap：按配置添加 swap

| 物理内存 | Swap                          |
| -------- | ----------------------------- |
| ≤ 600MB  | 1GB                           |
| ≤ 1.2GB  | 2GB（硬盘剩余 < 10GB 时 1GB） |
| ≤ 4.5GB  | 2GB                           |
| ≤ 8.5GB  | 1GB                           |
| 更大     | 不加                          |

- 不超过硬盘剩余空间的 25%；已有 swap 时不再新建。
- 文件 `/swapfile-vps-pilot`，写入 `/etc/fstab`。
- `vm.swappiness=10` 写在 `/etc/sysctl.d/90-vps-pilot-swap.conf`。
- 容器虚拟化、空间不足、`swapon` 失败 → 不适用，跳过。
- **输出的事实**：`swap_mb`、`swap_wanted_mb`、`swappiness`

### journald：限制日志大小

`/etc/systemd/journald.conf.d/90-vps-pilot.conf` 写入 `SystemMaxUse=100M`，重启 journald 并清理到 100M。

- **错误码**：`E_JOURNALD`

### auto-upgrades：开启安全自动更新

安装 `unattended-upgrades`，写入 `/etc/apt/apt.conf.d/20auto-upgrades`（不用 `dpkg-reconfigure` 交互界面）。
只更新安全补丁，不自动重启。

- **错误码**：`E_PKG_INSTALL`、`E_AUTO_UPGRADES`
