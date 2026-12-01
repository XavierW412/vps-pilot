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
2. 防火墙：如果基线里是关闭的，就清空规则并关闭；停止残留的回滚定时器；
3. 关闭并删除 `/swapfile-vps-pilot`，从 `/etc/fstab` 去掉；
4. 删除本工具写入的配置：`/etc/sysctl.d/90-vps-pilot-*`、needrestart、journald、fail2ban 的配置文件，
   以及基线里没有的 `/etc/apt/apt.conf.d/20auto-upgrades`；
5. 删除 sshd-harden 写入的 `/etc/ssh/sshd_config.d/01-vps-pilot.conf` 并重载 sshd，**恢复密码登录**；
6. 重新加载 sysctl、journald、fail2ban；
7. 恢复基线时区；
8. 卸载**本工具安装、且基线里没有**的软件包（只限定在本工具会装的那几个包里，避免误删系统升级带进来的依赖）；
9. 删除 `/var/lib/vps-pilot`（保留 `/var/backups/vps-pilot` 基线记录）。

- **check**：没有 3x-ui，也没有本工具的文件（含 `01-vps-pilot.conf`）。
- **verify**：同上。
- **错误码**：`E_RESET_XUI`、`E_RESET_FILES`

### 不会撤销的 SSH 改动（有意保留）

| 保留的内容                                                                                                               | 原因                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 公钥（`authorized_keys` 里 `vps-pilot@…` 那一行）                                                                        | 本机的主机记录可能已经切换为密钥登录，删掉会让 reset 之后连不上                                                                                     |
| 改过的 SSH 端口（`00-vps-pilot-port.conf`、`ssh.socket.d/vps-pilot-port.conf`、fail2ban 的 `vps-pilot-sshd-port.local`） | 本机的主机记录已指向新端口，还原到 22 需要云厂商安全组放行 22，容易失联。需要的话按 [ssh-port 的撤销说明](../../common/ssh-port/README.md) 手动恢复 |

reset 只做“恢复密码登录”这一件会放宽安全性的事，它不会让你失联（密钥和密码都能登录）。
