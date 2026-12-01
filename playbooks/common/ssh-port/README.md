# common/ssh-port：修改 SSH 端口（新旧并存 → 测通 → 关旧端口，带自动回滚）

**默认不改端口**（design D24）：只允许密钥登录 + fail2ban 后，22 端口上的扫描只会产生日志、进不来；
改端口还依赖你去云厂商后台放行新端口，漏了就会失联。只有你在部署计划里主动选择了新端口，才会执行本模块。

> **需要你自己做的事：去云厂商控制台（安全组 / 防火墙）放行新端口的 TCP 入站。**
> 本工具改不了云厂商的安全组。第 2 步会从你的电脑连一次新端口，连不上就停下并提示你去放行，**此时 22 还开着，不会失联**。

```
add-port        sshd 同时监听 22 和新端口；ufw 放行新端口；fail2ban 同时保护两个端口
probe（本机）   从你的电脑连新端口
  ├─ 失败 → 停下，提示去云厂商安全组放行新端口（22 仍可用）
  └─ 成功 → 本机主机记录的端口改成新端口
drop-old-port   安排「N 秒后恢复 22 + 新端口」→ 只监听新端口 → ufw 删除 22 的放行 → fail2ban 改成新端口
ssh-recheck     本机用新端口新建连接
  ├─ 成功 → confirm：取消回滚
  └─ 失败 → 停下；N 秒内自动恢复 22 + 新端口同时监听（含 ufw 的 22 规则）
```

## 参数

| 参数          | 说明                       | 默认 |
| ------------- | -------------------------- | ---- |
| `newPort`     | 新的 SSH 端口（不能是 22） | 必填 |
| `rollbackSec` | 自动回滚的等待时间（秒）   | 300  |

## sshd 的三种监听模式

| 模式               | 出现在                                           | 怎么写                                                                                      | 怎么生效                               |
| ------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------- | -------------------------------------- |
| `service`          | Ubuntu 22.04、Debian 12/13 默认                  | `/etc/ssh/sshd_config.d/00-vps-pilot-port.conf`：`Port 22` + `Port <新>`                    | `sshd -t` → `systemctl reload ssh`     |
| `socket-generator` | Ubuntu 22.10+ / 24.04（ssh.socket 激活）         | 同上（daemon-reload 时由 sshd-socket-generator 读取 Port）                                  | `daemon-reload` + `restart ssh.socket` |
| `socket-dropin`    | 没有 generator 却手动启用了 ssh.socket（Debian） | `/etc/systemd/system/ssh.socket.d/vps-pilot-port.conf`：先 `ListenStream=` 清空再逐个写端口 | `daemon-reload` + `restart ssh.socket` |

判断方法：`systemctl is-active --quiet ssh.socket`，再看是否存在 `/usr/lib/systemd/system-generators/sshd-socket-generator`。
socket 模式下 `reload ssh` 对监听器**无效**，所以回滚脚本也按模式处理。这些命令都在 `lib/os/apt.sh` 的 `os_ssh_*` 里。
文件名 `00-` 开头，和 sshd-harden 的 `01-vps-pilot.conf` 互不冲突（多个 `Port` 会累加）。

## 步骤

### add-port

- **check**：本工具配置的端口里有新端口，且这些端口都在监听；ufw 开启时已放行新端口；fail2ban 已安装时 jail 端口包含新端口。
  （关闭 22 之后重新执行，配置里只有新端口，同样视为已满足。）
- **apply**：
  1. 新端口不合法、是 22 → `E_SSH_PORT_INVALID`；sshd 有自定义 `ListenAddress` → `E_SSH_LISTEN_ADDRESS`（不支持）；被其他进程占用 → `E_PORT_IN_USE`；
  2. ufw 开启时 `ufw allow <新>/tcp`；
  3. 按模式写配置、`sshd -t` 校验、生效；校验或生效失败会恢复原配置（`E_SSHD_CONFIG`）；
  4. fail2ban 已安装时写 `/etc/fail2ban/jail.d/vps-pilot-sshd-port.local`（`[sshd]` `port = ssh,<新>`）并 reload。
- **verify**：`ss -ltn` 同时看到 22 和新端口（最多等 20 秒）。
- **输出的事实**：`ssh_listen_mode`、`ssh_new_port`
- **错误码**：`E_SSH_PORT_INVALID`、`E_SSH_LISTEN_ADDRESS`、`E_PORT_IN_USE`、`E_SSHD_CONFIG`、`E_SSH_PORT_NOT_LISTENING`、`E_FW_RULE_MISSING`

### probe（本机，`ssh-port-probe`）

用同样的认证方式从你的电脑连接 `<VPS 地址>:<新端口>`（读取参数 `newPort`）。失败时提示去云厂商安全组放行新端口并停下；
成功后把本机保存的这台主机的 SSH 端口改成新端口。

### drop-old-port（危险步骤，会先确认）

- **check**：没有等待中的回滚任务、新端口在监听、22 不再监听。
- **apply**：
  1. 新端口没有监听 → `E_SSH_PORT_NOT_READY`；
  2. 写回滚脚本 `/var/lib/vps-pilot/ssh-port-rollback.sh`，并用 `vp_schedule_rollback sshport` 安排 N 秒后执行。
     回滚 = 恢复 ufw 对 22 的放行（ufw 开启时）→ 恢复 fail2ban 端口 `ssh,<新>` → 恢复 22 + 新端口的两端口配置并按模式生效；
  3. 只保留新端口，按模式生效（失败则恢复，`E_SSHD_CONFIG`）；
  4. ufw 开启时删除 22 的放行规则（`fw_delete_allow_tcp`）；若仍有 22/tcp 规则（例如 OpenSSH 应用规则）只警告；
  5. fail2ban 的 `port` 改成 `<新>` 并 reload。
- **verify**：`ss -ltn` 里新端口在监听、22 不再监听（最多等 20 秒）。
- **输出的事实**：`ssh_port`（新端口，后面的防火墙模块用它放行 SSH）、`ssh_listen_mode`
- **错误码**：`E_SSH_PORT_NOT_READY`、`E_SSHD_CONFIG`、`E_SSH_PORT_NOT_LISTENING`、`E_SSH_PORT_OLD_STILL_OPEN`

### ssh-recheck（本机）

用新连接（新端口）确认没有失联。失败则不会取消回滚，VPS 会在 N 秒内自己恢复 22 + 新端口。

### confirm

取消回滚任务。**verify**：没有等待中的回滚，22 不在监听且新端口在监听；否则说明回滚已经触发（确认太晚）→ `E_SSH_PORT_ROLLED_BACK`。
错误码：`E_ROLLBACK_STILL_PENDING`、`E_SSH_PORT_ROLLED_BACK`

## 写入了哪些文件

| 文件                                                                                | 内容                                           |
| ----------------------------------------------------------------------------------- | ---------------------------------------------- |
| `/etc/ssh/sshd_config.d/00-vps-pilot-port.conf`                                     | `Port` 列表（service / socket-generator 模式） |
| `/etc/systemd/system/ssh.socket.d/vps-pilot-port.conf`                              | `ListenStream` 列表（socket-dropin 模式）      |
| `/etc/fail2ban/jail.d/vps-pilot-sshd-port.local`                                    | `[sshd]` 的 `port`（fail2ban 已安装时）        |
| ufw 规则                                                                            | 放行新端口、删除 22（ufw 开启时）              |
| `/var/lib/vps-pilot/ssh-port-rollback.sh`、`ssh-ports-apply.sh`、`ssh-port-backup/` | 回滚脚本、应用脚本、应用前的配置备份           |

## 撤销

手动恢复 22：删除上面的 sshd 配置文件（socket-dropin 模式删除 drop-in），然后 `sshd -t`；service 模式 `systemctl reload ssh`，
socket 模式 `systemctl daemon-reload && systemctl restart ssh.socket`；再把 ufw 放行 22、fail2ban 的 `port` 改回去。
**reset 方案不会撤销端口修改**（避免 reset 后失联，见 [reset](../../schemes/reset/README.md)）。

## 已知限制

- 只支持 sshd 监听全部地址的机器；自定义 `ListenAddress` 会套用到所有 `Port`，直接报 `E_SSH_LISTEN_ADDRESS`。
- 命令的“已有连接是否保留”（service 模式的 `reload`、socket 模式的 `restart ssh.socket`）基于文档推断，需要真机验证。
