# 方案 reset：还原（撤销本工具的改动）

开发阶段用来快速“回到起点”。按基线记录（`common/baseline`）撤销本工具做过的改动。
**尽力而为，不等同于快照**：已经升级的软件包和内核不会降级。需要完全干净的系统时，请用厂商快照或重装。

运行方式：

```bash
vps-pilot reset <主机>
```

成功后会清除这台主机的部署记录（凭据保留，重新部署时客户端配置不变）。

## 步骤

| #   | 步骤         | 说明                                     |
| --- | ------------ | ---------------------------------------- |
| 1–2 | common/probe | 探测系统（拿到系统族，才能调用适配层）   |
| 3   | reset ⚠      | 撤销改动（风险等级 dangerous，会先确认） |

### reset 做了什么

1. 停止并删除 3x-ui：`/usr/local/x-ui`、`/etc/x-ui`、`/var/log/x-ui`、服务文件、`/usr/bin/x-ui`、它带的 fail2ban jail；
2. 防火墙：如果基线里是关闭的，就清空规则并关闭（现状模式下只有本工具开启过防火墙——`/var/lib/vps-pilot/firewall-enabled-by-us` 标记存在——才清空，否则保留用户原有的 ufw 规则）；如果基线时 ufw 就是开启的，保留用户的 ufw；无论走哪个分支，都会先删除 add-inbound 为节点端口加的放行规则（记录在 `/var/lib/vps-pilot/fw-inbound-port`，ufw 只删完全相同的规则，ufw 命令不存在则跳过），这一步在删除 `/var/lib/vps-pilot` 之前完成；add-hysteria2 记录的 UDP 放行规则（`fw-inbound-udp-port`）同样删除，Hysteria2 自签证书目录 `/etc/x-ui/vps-pilot-hy2` 也一并删除（verify 检查它已不存在）；停止残留的回滚定时器；
3. 关闭并删除 `/swapfile-vps-pilot`，从 `/etc/fstab` 去掉；
4. 删除本工具写入的配置：`/etc/sysctl.d/90-vps-pilot-*`、needrestart、journald、fail2ban 的配置文件，
   以及基线里没有的 `/etc/apt/apt.conf.d/20auto-upgrades`；
   4b. 撤销出口指纹（[common/exit-fingerprint](../../common/exit-fingerprint/README.md)）：停止并禁用 `vps-pilot-exit-fingerprint` 服务、删除 nftables 表 `inet vps_pilot_exit`、删除规则文件和服务文件，并把 `net.ipv4.tcp_timestamps` 恢复为基线 `sysctl.txt` 里的原值（读不到时用 1）；
   4c. 撤销 relay-landing 的转发 / 放行：停止并禁用 `vps-pilot-relay`、`vps-pilot-landing-allow` 两个服务，删除 nftables 表 `ip vps_pilot_relay`、`inet vps_pilot_landing`，删除 `/etc/vps-pilot/relay.nft`、`landing-allow.nft`、两个服务文件和 `/etc/sysctl.d/90-vps-pilot-forward.conf`；`net.ipv4.ip_forward` 恢复为基线（`/var/backups/vps-pilot/baseline/sysctl.txt`）里的值，基线没有记录则保持当前值并警告；
5. 删除 sshd-harden 写入的 `/etc/ssh/sshd_config.d/01-vps-pilot.conf` 并重载 sshd，**恢复密码登录**；
6. 重新加载 sysctl、journald、fail2ban；
7. 恢复基线时区；
8. 卸载**本工具安装、且基线里没有**的软件包（只限定在本工具会装的那几个包里，避免误删系统升级带进来的依赖）；
9. 删除 `/var/lib/vps-pilot`（保留 `/var/backups/vps-pilot` 基线记录）。

- **check**：没有 3x-ui，也没有本工具的文件（含 `01-vps-pilot.conf`）。
- **verify**：同上；另外检查 `inet vps_pilot_exit` 表已删除，且（本次删除了出口指纹时）`net.ipv4.tcp_timestamps` 已恢复为基线值，否则 `E_RESET_FILES`。
- **错误码**：`E_RESET_XUI`、`E_RESET_FILES`

### 现状模式下 reset 的边界

不重装的机器（`system_state=existing`）上，baseline 把盘点结果写进 `inventory.env`，reset 据此**只撤销本工具做的改动**：

| 原来就有的                                          | reset 的处理                                                                                                                                    |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 3x-ui（`inv_3xui=1`）                               | 不卸载、不删除数据；check / verify 也不再把它当作残留（例外：有本工具的安装标记 `/var/lib/vps-pilot/xui-installed` 时视为本工具装的，照常卸载） |
| Web 服务（nginx / caddy / apache2 / httpd）、Docker | 本工具从不管理它们：不停止、不禁用、不卸载（日志里会提示保留）                                                                                  |
| ufw 原本 active（`inv_ufw=active`）                 | 不关闭、不 `reset`；只删除本工具为节点端口加的那条放行规则；SSH 新端口的放行规则不会撤销                                                        |
| 原有 fail2ban                                       | 不卸载（基线软件包列表里有它）；只删除本工具的 `90-vps-pilot-sshd.local`，且仅在删除时才重启                                                    |
| 原有 SSH 配置                                       | 只删 `01-vps-pilot.conf`；`/etc/ssh` 的原始备份在 `baseline/existing/`，需要时手动恢复                                                          |

没有 `inventory.env`（旧基线）时按原逻辑处理。reset 不会自动用 `existing/` 里的备份覆盖现有配置。

### 不会撤销的 SSH 改动（有意保留）

| 保留的内容                                                                                                               | 原因                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 公钥（`authorized_keys` 里 `vps-pilot@…` 那一行）                                                                        | 本机的主机记录可能已经切换为密钥登录，删掉会让 reset 之后连不上                                                                                                                                        |
| 改过的 SSH 端口（`00-vps-pilot-port.conf`、`ssh.socket.d/vps-pilot-port.conf`、fail2ban 的 `vps-pilot-sshd-port.local`） | 本机的主机记录已指向新端口，还原到 22 需要云厂商安全组放行 22，容易失联。需要的话按 [ssh-port 的撤销说明](../../common/ssh-port/README.md) 手动恢复                                                    |
| `/etc/ssh/sshd_config` 里被 ssh-port 注释的 `Port` 行（带 `# vps-pilot:` 标记）                                          | 保留注释状态，不还原：reset 保留改过的端口（`00-vps-pilot-port.conf`），还原 Port 行会让 sshd 重新多监听 22。备份 `sshd_config.before-port` 随 `/var/lib/vps-pilot` 一起被删除；需要恢复时手动去掉标记 |

reset 只做“恢复密码登录”这一件会放宽安全性的事，它不会让你失联（密钥和密码都能登录）。
