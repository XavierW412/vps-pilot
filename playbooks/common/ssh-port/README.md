# common/ssh-port：修改 SSH 端口（新旧并存 → 测通 → 关旧端口，带自动回滚）

**默认随机 10000–19999 的高位端口**（design D24；已改过端口的主机沿用现有端口），用户可指定任意端口（含 22，22 表示不改）；
手写计划省略 `sshPort` 时为 22（不改）。新端口不是 22 时才会执行本模块。
改端口依赖你去云厂商后台放行新端口，漏了会连不上新端口（旧端口仍开着，不会失联）。

> **需要你自己做的事：去云厂商控制台（安全组 / 防火墙）放行新端口的 TCP 入站。**
> 本工具改不了云厂商的安全组。第 2 步会从你的电脑连一次新端口，连不上就停下并提示你去放行，**此时旧端口还开着，不会失联**。

**OLD** 指执行 add-port 之前 sshd 实际监听的端口集合（通常是 22，但机器可能已经改过端口，例如当前是 2222 再改 3333）。

```
add-port        sshd 同时监听 OLD ∪ {新端口}；ufw 放行新端口；fail2ban 同时保护这些端口
                （新端口已在 OLD 里 → 无需改端口，本步骤与后续步骤都视为已满足）
probe（本机）   从你的电脑连新端口
  ├─ 失败 → 停下，提示去云厂商安全组放行新端口（旧端口仍可用）
  └─ 成功 → 本机主机记录的端口改成新端口
drop-old-port   安排「N 秒后恢复 OLD ∪ {新端口}」→ 只监听新端口 → ufw 删除 OLD 的放行 → fail2ban 改成新端口
ssh-recheck     本机用新端口新建连接
  ├─ 成功 → confirm：取消回滚
  └─ 失败 → 停下；N 秒内自动恢复 OLD ∪ {新端口} 同时监听（含 ufw 对 OLD 的放行）
```

## 参数

| 参数          | 说明                                                                                                                          | 默认         |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `newPort`     | 新的 SSH 端口（不能是 22）                                                                                                    | 必填         |
| `currentPort` | 当前连接使用的 SSH 端口（可选，方案里传 `${host.sshPort}`）；不在 OLD 里时 add-port 在任何改动之前报 `E_SSH_PORT_OLD_UNKNOWN` | 空（不检查） |
| `rollbackSec` | 自动回滚的等待时间（秒）                                                                                                      | 300          |

## sshd 的三种监听模式

| 模式               | 出现在                                           | 怎么写                                                                                      | 怎么生效                               |
| ------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------- | -------------------------------------- |
| `service`          | Ubuntu 22.04、Debian 12/13 默认                  | `/etc/ssh/sshd_config.d/00-vps-pilot-port.conf`：每个端口一行 `Port`（OLD ∪ {新}）          | `sshd -t` → `systemctl reload ssh`     |
| `socket-generator` | Ubuntu 22.10+ / 24.04（ssh.socket 激活）         | 同上（daemon-reload 时由 sshd-socket-generator 读取 Port）                                  | `daemon-reload` + `restart ssh.socket` |
| `socket-dropin`    | 没有 generator 却手动启用了 ssh.socket（Debian） | `/etc/systemd/system/ssh.socket.d/vps-pilot-port.conf`：先 `ListenStream=` 清空再逐个写端口 | `daemon-reload` + `restart ssh.socket` |

判断方法：`systemctl is-active --quiet ssh.socket`，再看是否存在 `/usr/lib/systemd/system-generators/sshd-socket-generator`。
OLD 的取法：配置值（service / socket-generator 读 `sshd -T` 的 `port` 行）并上实际监听（service 模式 `ss -ltnp` 里进程名为 sshd 的端口；socket 模式 `systemctl show ssh.socket -p Listen`；socket-dropin 只看 Listen）。
socket 模式下 `reload ssh` 对监听器**无效**，所以回滚脚本也按模式处理。这些命令都在 `lib/os/apt.sh` 的 `os_ssh_*` 里。
文件名 `00-` 开头，和 sshd-harden 的 `01-vps-pilot.conf` 互不冲突（多个 `Port` 会累加）。

## 真机现象（2026-12-01，lisa，全新 Ubuntu 22.04 厂商镜像，ssh.service 模式）

`/etc/ssh/sshd_config` 第 14 行有未注释的 `Port 22`（`Include /etc/ssh/sshd_config.d/*.conf` 在第 12 行）。0.2.1 的 add-port 检测到后报 `E_SSH_PORT_OTHER_CONFIG` 并恢复配置停下。
这在厂商镜像里很常见，0.2.2 起对“只在主配置、端口在 OLD 里”的情况自动注释（见 add-port 第 3.5 条）。**需要真机验证**。

## 步骤

### add-port

- **check**：新端口已在 OLD 里且在监听（无需改端口）；或者本工具配置的端口里有新端口、这些端口都在监听、ufw 开启时已对任意来源放行新端口、fail2ban 已安装时 jail 端口正确。
  （关闭旧端口之后重新执行，配置里只有新端口，同样视为已满足。）
- **apply**：
  1. 新端口不合法、是 22 → `E_SSH_PORT_INVALID`；sshd 有自定义 `ListenAddress` → `E_SSH_LISTEN_ADDRESS`（不支持）；
     算不出当前端口，或 `currentPort` 不在 OLD 里（sshd 配置与实际连接不一致）→ `E_SSH_PORT_OLD_UNKNOWN`；被其他进程占用 → `E_PORT_IN_USE`；
  2. 算出 OLD 并保存到 `/var/lib/vps-pilot/ssh-old-ports`（第一行 `new=<新端口>`；重跑且当前实际端口仍在 OLD ∪ {新} 内时沿用，不会在关闭旧端口后把 OLD 变成 {新}）；
  3. ufw 开启时、新端口还没有对任意来源放行就 `ufw allow <新>/tcp`；
     3.5. **主配置里的 Port 行自动处理**：若其他配置里未注释的 `Port` 行**只**出现在 `/etc/ssh/sshd_config`，且端口都在 OLD 里，
     就把这些行改写成 `# vps-pilot: Port 22`（行首加标记），改动前把原文件备份为 `/var/lib/vps-pilot/sshd_config.before-port`（已存在不覆盖，重跑幂等）；
     注释后先 `sshd -t`，失败则从备份还原并报 `E_SSHD_CONFIG`。之后监听集合由我们的 `00-vps-pilot-port.conf`（OLD ∪ {新}）决定，OLD 端口仍在其中，所以 add-port 不会断开当前连接。
     Port 行出现在别的 drop-in、或端口不在 OLD 里时不处理，仍走第 5 条报 `E_SSH_PORT_OTHER_CONFIG`；
  4. 按模式写 OLD ∪ {新} 的配置、`sshd -t` 校验、生效；校验或生效失败会恢复原配置（`E_SSHD_CONFIG`）；
  5. 检查其他配置里的 Port：生效后用 `sshd -T`（socket-dropin 模式用 ssh.socket 的 Listen）得到实际端口，若多出我们没写的端口，
     或 `/etc/ssh/sshd_config`、`sshd_config.d/*.conf`（本工具的文件除外）里还有值不是新端口的未注释 `Port` 行，
     就恢复到 add-port 之前的配置（含从备份还原被注释的主配置）并报 `E_SSH_PORT_OTHER_CONFIG`（消息里列出端口和文件:行号）。否则关闭旧端口之后它们仍会开着；
  6. fail2ban 已安装时写 `/etc/fail2ban/jail.d/vps-pilot-sshd-port.local`（`[sshd]` `port = <OLD...>,<新>`）并 reload。
- **verify**：配置里的端口（OLD ∪ {新}）在 `ss -ltn` 里都在监听（最多等 20 秒）。
- **输出的事实**：`ssh_listen_mode`、`ssh_new_port`、`ssh_old_ports`（逗号分隔）
- **错误码**：`E_SSH_PORT_INVALID`、`E_SSH_LISTEN_ADDRESS`、`E_SSH_PORT_OLD_UNKNOWN`、`E_PORT_IN_USE`、`E_SSHD_CONFIG`、`E_SSH_PORT_OTHER_CONFIG`、`E_SSH_PORT_NOT_LISTENING`、`E_FW_RULE_MISSING`

### probe（本机，`ssh-port-probe`）

用同样的认证方式从你的电脑连接 `<VPS 地址>:<新端口>`（读取参数 `newPort`）。失败时提示去云厂商安全组放行新端口并停下；
成功后把本机保存的这台主机的 SSH 端口改成新端口。

### drop-old-port（危险步骤，自动回滚兜底）

- **check**：没有等待中的回滚任务、有保存的 OLD、新端口在监听，且新端口在 OLD 里（无需关闭）或 OLD 的端口都已关闭。
- **apply**：
  1. 没有保存的 OLD、新端口没有监听 → `E_SSH_PORT_NOT_READY`；
  2. 写回滚脚本 `/var/lib/vps-pilot/ssh-port-rollback.sh`，并用 `vp_schedule_rollback sshport` 安排 N 秒后执行。
     回滚 = 恢复 ufw 对 OLD 各端口的放行（ufw 开启时）→ 恢复 fail2ban 端口 `<OLD...>,<新>` → 恢复 OLD ∪ {新} 的配置并按模式生效；
  3. 只保留新端口，按模式生效。失败时配置会恢复；**只有确认 OLD ∪ {新} 都在监听才取消回滚**，否则保留回滚任务（`E_SSHD_CONFIG`）；
  4. ufw 开启时删除 OLD 各端口的放行规则（`fw_delete_allow_tcp`）；若仍有对任意来源放行的规则（例如 OpenSSH 应用规则）只警告。
     **注意（现状模式）**：如果旧端口是用户原来就放行的（例如 22/tcp），这条规则也会被删掉；回滚脚本会重新放行它。判断“新端口已放行”用 `fw_allows_tcp_anywhere`：限定来源的规则或前面有 DENY / REJECT 都不算已放行；
  5. fail2ban 的 `port` 改成 `<新>` 并 reload。
- **verify**：新端口在监听、OLD 的端口都不再监听（最多等 20 秒）。
- **输出的事实**：`ssh_port`（新端口，后面的防火墙模块用它放行 SSH）、`ssh_listen_mode`
- **错误码**：`E_SSH_PORT_NOT_READY`、`E_SSHD_CONFIG`、`E_SSH_PORT_NOT_LISTENING`、`E_SSH_PORT_OLD_STILL_OPEN`

### ssh-recheck（本机）

用新连接（新端口）确认没有失联。失败则不会取消回滚，VPS 会在 N 秒内自己恢复 OLD ∪ {新端口}。

### confirm

取消回滚任务。**verify**：没有等待中的回滚，新端口在监听且 OLD 的端口不在监听（新端口本来就在 OLD 里时直接通过）；否则说明回滚已经触发（确认太晚）→ `E_SSH_PORT_ROLLED_BACK`，
消息提示用 `--from common/ssh-port/drop-old-port` 重新执行（**不是 `--resume`**）。
错误码：`E_ROLLBACK_STILL_PENDING`、`E_SSH_PORT_ROLLED_BACK`、`E_SSH_PORT_NOT_READY`

## 写入了哪些文件

| 文件                                                                                                 | 内容                                                                                                     |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `/etc/ssh/sshd_config.d/00-vps-pilot-port.conf`                                                      | `Port` 列表（service / socket-generator 模式）                                                           |
| `/etc/systemd/system/ssh.socket.d/vps-pilot-port.conf`                                               | `ListenStream` 列表（socket-dropin 模式）                                                                |
| `/etc/ssh/sshd_config`（仅厂商镜像主配置里有 `Port` 行时）                                           | 这些 `Port` 行被注释为 `# vps-pilot: Port 22`；原文件备份在 `/var/lib/vps-pilot/sshd_config.before-port` |
| `/etc/fail2ban/jail.d/vps-pilot-sshd-port.local`                                                     | `[sshd]` 的 `port`（fail2ban 已安装时）                                                                  |
| ufw 规则                                                                                             | 放行新端口、删除旧端口的放行（ufw 开启时）                                                               |
| `/var/lib/vps-pilot/ssh-old-ports`、`ssh-port-rollback.sh`、`ssh-ports-apply.sh`、`ssh-port-backup/` | 旧端口集合 OLD、回滚脚本、应用脚本、应用前的配置备份                                                     |

## 撤销

手动恢复旧端口（见 `ssh-old-ports`）：删除上面的 sshd 配置文件（socket-dropin 模式删除 drop-in），然后 `sshd -t`；service 模式 `systemctl reload ssh`，
socket 模式 `systemctl daemon-reload && systemctl restart ssh.socket`；再把 ufw 放行旧端口、fail2ban 的 `port` 改回去。
**reset 方案不会撤销端口修改**（避免 reset 后失联，见 [reset](../../schemes/reset/README.md)）。

## 已知限制

- 只支持 sshd 监听全部地址的机器；自定义 `ListenAddress` 会套用到所有 `Port`，直接报 `E_SSH_LISTEN_ADDRESS`。
- 只有主配置 `/etc/ssh/sshd_config` 里、端口都在 OLD 里的 `Port` 行会被自动注释；`sshd_config.d/*.conf` 里的 `Port` 行或不在 OLD 里的端口不会被改写，只会报 `E_SSH_PORT_OTHER_CONFIG` 让你处理。
- 主配置里被注释的 `Port` 行带 `# vps-pilot:` 标记，**reset 保留**（reset 保留改过的端口 `00-vps-pilot-port.conf`，若还原 Port 行会重新多出 22）。想手动恢复：把标记去掉，或用 `sshd_config.before-port` 覆盖回去。
- 回滚（drop-old-port 的自动回滚）只恢复 OLD ∪ {新} 的 `00-vps-pilot-port.conf`，主配置保持注释状态，因为 OLD 已在我们的配置里，监听集合不变。
- 命令的“已有连接是否保留”（service 模式的 `reload`、socket 模式的 `restart ssh.socket`）基于文档推断，需要真机验证。

### fail2ban 端口（2026-12-01 lisa 实测）

只改 jail 配置再 `fail2ban-client reload` 不会重建已有的 iptables 规则：配置已是 2222，`f2b-sshd` 规则仍挂在 22 上。
现在通过适配层 `os_f2b_set_sshd_ports`：先 `fail2ban-client stop sshd`（按旧端口删除规则），写入新配置后再 reload（按新端口重建）；回滚脚本同理。
