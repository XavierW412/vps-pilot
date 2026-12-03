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
   4c. 撤销 relay-landing 的转发 / 放行：停止并禁用 `vps-pilot-relay`、`vps-pilot-landing-allow`、`vps-pilot-cdn-allow` 三个服务（**无论服务文件在不在都停**：文件可能已被删，但服务还在跑，表也还在），删除 nftables 表 `ip vps_pilot_relay`、`inet vps_pilot_landing`、`inet vps_pilot_cdn`，删掉 FORWARD 链里带 `vps-pilot-relay` 注释标记的 iptables 放行规则（服务文件不在时它的 ExecStop 不会执行），删除 `/etc/vps-pilot/relay.nft`、`landing-allow.nft`、服务文件和 `/etc/sysctl.d/90-vps-pilot-forward.conf`；`net.ipv4.ip_forward` 按基线恢复（基线里没记录就保持当前值并警告）；
   4d. 删掉 ssh-port 写的 fail2ban 端口 jail `/etc/fail2ban/jail.d/vps-pilot-sshd-port.local`（只影响 fail2ban 监控哪个端口，不影响 SSH 连通性）；ssh-key 写的 `/etc/ssh/sshd_config.d/00-vps-pilot-pubkey.conf`（厂商镜像关闭了公钥登录时本工具写的）**只有在这个 drop-in 多余时才删**（把它移开后 `sshd -T` 里仍然是 `pubkeyauthentication yes`），否则保留并提示——它是公钥登录的唯一保障，删掉可能让人和工具都进不去；
5. 删除 sshd-harden 写入的 `/etc/ssh/sshd_config.d/01-vps-pilot.conf` 并重载 sshd，**恢复密码登录**；
6. 重新加载 sysctl、journald、fail2ban；
7. 恢复基线时区；
8. 卸载**本工具安装、且基线里没有**的软件包（只限定在本工具会装的那几个包里，避免误删系统升级带进来的依赖）；
9. 删除 `/var/lib/vps-pilot`（保留 `/var/backups/vps-pilot` 基线记录）。

- **check**：没有 3x-ui，也没有本工具的文件（含 `01-vps-pilot.conf`、fail2ban 的端口 jail）；**也没有残留的 nftables 表、还在跑 / 还开机自启的服务、残留的 FORWARD 规则**（有残留就说明还没还原干净，会继续执行 apply 去清理，不会“已满足”就跳过）。
- **verify**（“还原完成”必须是真的）：
  - 本工具写入的文件全部没了（`E_RESET_FILES`）；
  - 四张 nftables 表都没了：`ip vps_pilot_relay`、`inet vps_pilot_landing`、`inet vps_pilot_cdn`、`inet vps_pilot_exit`（`E_RESET_NFT`）；
  - 四个服务既没在运行、也没处于开机自启状态（`E_RESET_UNIT`）——否则重启机器表又会回来；
  - FORWARD 链里带 `vps-pilot-relay` 标记的 iptables 规则没了（`E_RESET_FWD`）；
  - 本次删掉的 ufw 规则真的没了（`E_RESET_FWD`）：转发放行规则（`route`）、节点端口放行（`allow`）、CDN 网段放行（`from`）——删过的条目会记在基线目录旁边的 `fw-rules.txt`，单独跑 verify 也查得到；**verify 通过后这个文件会被删掉**（否则下次会按上一轮的旧条目误报），verify 失败时保留，下一次继续查；
  - 内核参数恢复成基线值（`E_RESET_FILES`）：`net.ipv4.ip_forward`（基线 0 而当前 1 = 转发没关掉）、`net.ipv4.tcp_timestamps`（基线 1 而当前 0 = 没恢复）。
- **错误码**：`E_RESET_XUI`、`E_RESET_FILES`、`E_RESET_NFT`（nftables 表删不掉）、`E_RESET_UNIT`（服务还在运行 / 开机自启）、`E_RESET_FWD`（放行规则残留）

### 现状模式下 reset 的边界

不重装的机器（`system_state=existing`）上，baseline 把盘点结果写进 `inventory.env`，reset 据此**只撤销本工具做的改动**：

| 原来就有的                                          | reset 的处理                                                                                                                                    |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 3x-ui（`inv_3xui=1`）                               | 不卸载、不删除数据；check / verify 也不再把它当作残留（例外：有本工具的安装标记 `/var/lib/vps-pilot/xui-installed` 时视为本工具装的，照常卸载） |
| Web 服务（nginx / caddy / apache2 / httpd）、Docker | 本工具从不管理它们：不停止、不禁用、不卸载（日志里会提示保留）                                                                                  |
| ufw 原本 active（`inv_ufw=active`）                 | 不关闭、不 `reset`；只删除本工具为节点端口加的那条放行规则；SSH 新端口的放行规则不会撤销                                                        |
| 原有 fail2ban                                       | 不卸载（基线软件包列表里有它）；只删除本工具的 `90-vps-pilot-sshd.local` 和 `vps-pilot-sshd-port.local` 两个 jail 文件，且仅在删除时才重启      |
| 原有 SSH 配置                                       | 只删 `01-vps-pilot.conf`；`/etc/ssh` 的原始备份在 `baseline/existing/`，需要时手动恢复                                                          |

没有 `inventory.env`（旧基线）时按原逻辑处理。reset 不会自动用 `existing/` 里的备份覆盖现有配置。

### 不会撤销的 SSH 改动（有意保留）

| 保留的内容                                                                      | 原因                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 公钥（`authorized_keys` 里 `vps-pilot@…` 那一行）                               | 本机的主机记录可能已经切换为密钥登录，删掉会让 reset 之后连不上                                                                                                                                        |
| 改过的 SSH 端口（`00-vps-pilot-port.conf`、`ssh.socket.d/vps-pilot-port.conf`） | 本机的主机记录已指向新端口，还原到 22 需要云厂商安全组放行 22，容易失联。需要的话按 [ssh-port 的撤销说明](../../common/ssh-port/README.md) 手动恢复                                                    |
| `/etc/ssh/sshd_config` 里被 ssh-port 注释的 `Port` 行（带 `# vps-pilot:` 标记） | 保留注释状态，不还原：reset 保留改过的端口（`00-vps-pilot-port.conf`），还原 Port 行会让 sshd 重新多监听 22。备份 `sshd_config.before-port` 随 `/var/lib/vps-pilot` 一起被删除；需要恢复时手动去掉标记 |

reset 只做“恢复密码登录”这一件会放宽安全性的事，它不会让你失联（密钥和密码都能登录）。
唯一例外：厂商镜像本来就关了公钥登录、而 `00-vps-pilot-pubkey.conf` 又是公钥登录的唯一保障时，
这个文件会**保留**并给出提示，避免删掉后彻底进不去（删之前会把它移开看一眼 `sshd -T` 的生效配置）。
另外：reset 保留改过的 SSH 端口，fail2ban 的 sshd jail 会回到默认端口 22，对新端口不再生效（需要的话自己重建 jail）。
