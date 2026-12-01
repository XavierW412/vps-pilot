# common/ssh-key：SSH 密钥登录（剧本已写好，本地动作待实现）

1. **generate**（本机）：用 ssh2 生成 ed25519 密钥对，私钥存本地密钥库 `host/<主机>/ssh-private-key`，
   公钥注入为 `SECRET_SSH_PUBLIC_KEY`（注释为 `vps-pilot@<主机>-<YYYYMMDD>`）。已有就沿用。
2. **install**（VPS）：把公钥追加到登录用户的 `~/.ssh/authorized_keys`（不动已有密钥；补换行；权限 700/600）；
   verify 确认 sshd 没有关闭公钥登录。登录用户由参数 `loginUser` 指定（默认 `root`；部署计划里传 `${host.username}`）。
   非 root 用户通过免密 sudo 以 root 身份执行脚本，但公钥写到**该用户**的 authorized_keys，文件属主也是该用户；用户不存在 → `E_SSH_KEY_USER`。
3. **switch**（本机）：**用密钥新建一条连接**并执行命令，成功后把本地主机记录改为密钥登录
   （密码仍保留在密钥库，直到关闭密码登录成功），输出事实 `ssh_key_verified=1`。

之后由 [common/sshd-harden](../sshd-harden/README.md) 关闭密码登录。

- **错误码**：`E_SSH_KEY_FORMAT`、`E_SSH_KEY_USER`、`E_SSH_KEY_MISSING`、`E_SSH_PUBKEY_DISABLED`
