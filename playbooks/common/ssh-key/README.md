# common/ssh-key：SSH 密钥登录（剧本已写好，本地动作待实现）

1. **generate**（本机）：用 ssh2 生成 ed25519 密钥对，私钥存本地密钥库 `host/<主机>/ssh-private-key`，
   公钥注入为 `SECRET_SSH_PUBLIC_KEY`（注释为 `vps-pilot@<主机>-<YYYYMMDD>`）。已有就沿用。
2. **install**（VPS）：把公钥追加到登录用户的 `~/.ssh/authorized_keys`（不动已有密钥；补换行；权限 700/600）；
   verify 确认 sshd 没有关闭公钥登录。登录用户由参数 `loginUser` 指定（默认 `root`；部署计划里传 `${host.username}`）。
   非 root 用户通过免密 sudo 以 root 身份执行脚本，但公钥写到**该用户**的 authorized_keys，文件属主也是该用户；用户不存在 → `E_SSH_KEY_USER`。
3. **switch**（本机）：**用密钥新建一条连接**并执行命令，成功后把本地主机记录改为密钥登录
   （密码仍保留在密钥库，直到关闭密码登录成功），输出事实 `ssh_key_verified=1`。

之后由 [common/sshd-harden](../sshd-harden/README.md) 关闭密码登录。

**厂商镜像关闭了公钥登录**（`sshd_config` 里有 `PubkeyAuthentication no`，2026-12-01 在 lisa 上遇到）：install 会写入
`/etc/ssh/sshd_config.d/00-vps-pilot-pubkey.conf`（`PubkeyAuthentication yes`），`sshd -t` 校验后 reload。
sshd 以第一次出现的值为准，sshd_config.d 在主文件开头被 Include，所以 drop-in 生效；密码登录不受影响，已有连接不断开。
reset 只在这个 drop-in 多余时才删它（把它移开后 `sshd -T` 里仍然是 `pubkeyauthentication yes` 才删——说明厂商配置本来就允许公钥登录）；
否则保留并提示：这个 drop-in 是公钥登录的唯一保障，删掉就只剩密码登录，人和工具都可能进不去。authorized_keys 里的公钥始终保留。

- **错误码**：`E_SSH_KEY_FORMAT`、`E_SSH_KEY_USER`、`E_SSH_KEY_MISSING`、`E_SSH_PUBKEY_DISABLED`、`E_SSHD_NO_INCLUDE`、`E_SSHD_CONFIG`
