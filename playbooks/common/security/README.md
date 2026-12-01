# common/security：安全加固

## 步骤

### fail2ban：安装 fail2ban 保护 SSH

- **check**：fail2ban 已安装、配置文件内容一致、`sshd` jail 在运行。
- **apply**：
  1. 安装 `fail2ban` 和 `python3-systemd`（让 fail2ban 能读 systemd 日志）；
  2. 写入 `/etc/fail2ban/jail.d/90-vps-pilot-sshd.local`：

     ```ini
     [sshd]
     enabled  = true
     port     = <实际 SSH 端口>
     backend  = systemd
     bantime  = 1h
     findtime = 10m
     maxretry = 5
     ```
  3. `fail2ban-client -t` 校验，失败就停止；
  4. 启用并重启 fail2ban。
- **verify**：`fail2ban-client status sshd` 正常（最多等 20 秒）。
- **输出的事实**：`fail2ban_sshd`
- **错误码**：`E_F2B_CONFIG`、`E_F2B_NOT_RUNNING`

如果之后执行了 [common/ssh-port](../ssh-port/README.md)，它会另写 `/etc/fail2ban/jail.d/vps-pilot-sshd-port.local` 覆盖 `port`
（文件名排在 90- 之后，后读取的生效）。

用 `backend = systemd` 的原因：Ubuntu 22.04+ / Debian 12+ 不一定有 `/var/log/auth.log`。

被误封时，在厂商控制台执行：`fail2ban-client set sshd unbanip <你的 IP>`。
