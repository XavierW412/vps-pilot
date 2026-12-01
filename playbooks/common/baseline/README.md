# common/baseline：基线备份

在做任何改动之前，记录系统的原始状态，供 `reset` 方案判断“哪些是本工具加的”。
**这不是快照**：真正可靠的回滚请用厂商快照或重装系统，见 [docs/guides/vps-baseline.md](../../../docs/guides/vps-baseline.md)。

## 步骤

### snapshot：记录系统原始状态

- **check**：`/var/backups/vps-pilot/baseline/complete` 已存在就跳过（**只记录第一次**，之后不覆盖）。
- **apply**：先写到 `baseline.partial/`，全部完成后再改名，避免留下不完整的记录。

| 文件            | 内容                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `packages.txt`  | 已安装的软件包                                                                                                            |
| `etc.tar.gz`    | `/etc` 打包                                                                                                               |
| `services.txt`  | 已启用的服务                                                                                                              |
| `sysctl.txt`    | 内核参数                                                                                                                  |
| `timezone.txt`  | 时区                                                                                                                      |
| `swap.txt`      | swap                                                                                                                      |
| `ufw.txt`       | 防火墙状态                                                                                                                |
| `crontab.txt`   | root 的 crontab                                                                                                           |
| `uname.txt`     | 内核版本                                                                                                                  |
| `inventory.env` | 现状盘点：`FACT_INV_*=值` 每行一条（来自 common/probe 的 inventory 步骤；没有则为空文件），reset 靠它判断哪些服务原来就有 |
| `existing/`     | 仅现状模式（`FACT_SYSTEM_STATE=existing`）：额外备份，见下                                                                |
| `complete`      | 记录时间                                                                                                                  |

**现状模式的额外备份**（`existing/`，`cp -a --parents`，保持目录结构和权限；路径不存在就跳过）：
`/etc/ssh`、`/etc/ufw`、`/etc/nftables.conf`、`/etc/x-ui/x-ui.db`、`/etc/fail2ban/jail.local`、`/etc/fail2ban/jail.d/`。
全新系统（fresh）不做这部分备份，但同样写 `inventory.env`。基线已完成时都不覆盖。

- **verify**：`complete` 和 `packages.txt` 都存在。
- **输出的事实**：`baseline_at`、`baseline_dir`
- **错误码**：`E_BASELINE`
