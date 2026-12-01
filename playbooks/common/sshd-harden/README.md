# common/sshd-harden：关闭密码登录（带自动回滚）

前提：`common/ssh-key` 已经用密钥成功登录（事实 `ssh_key_verified=1`），否则直接失败，不会把你锁在外面。

```
disable-password  安排「N 秒后删除配置并重载 sshd」→ 写配置 → sshd -t 校验 → reload（不断开已有连接）
ssh-recheck       本机用密钥新建连接
  ├─ 成功 → confirm：取消回滚
  └─ 失败 → 停下；N 秒内自动恢复密码登录
```

写入 `/etc/ssh/sshd_config.d/01-vps-pilot.conf`：

```
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PubkeyAuthentication yes
```

**为什么文件名是 01**：sshd 同一选项以“第一次出现的值”为准，`sshd_config` 开头先 Include `sshd_config.d/*.conf`
（按文件名排序）。云镜像常带 `50-cloud-init.conf` 写着 `PasswordAuthentication yes`，文件名排在它后面就不生效。
verify 用 `sshd -T` 检查**实际生效**的值。

撤销：删除该文件并 `systemctl reload ssh`。

- **错误码**：`E_SSH_KEY_NOT_VERIFIED`、`E_SSHD_NO_INCLUDE`、`E_SSHD_CONFIG`、`E_SSHD_HARDEN`、`E_ROLLBACK_STILL_PENDING`、`E_SSHD_ROLLED_BACK`（提示用 `--from common/sshd-harden/disable-password` 重新执行，不是 `--resume`）

## SSH 端口（不在本模块，默认不改）

默认保持 22：只允许密钥登录 + fail2ban 后，扫描只会产生日志，进不来；改端口还依赖你去云厂商后台放行新端口，
漏了就会失联。需要时作为可选项，见 [common/ssh-port](../ssh-port/README.md)：新旧端口同时监听 → 本机测通新端口 → 再关旧端口。
部署计划里的顺序是 ssh-key → sshd-harden → ssh-port。
