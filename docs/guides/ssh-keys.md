# SSH 密钥：生成、上传、找回登录、在工具里使用

适用于 Windows 10/11、macOS、Linux。密钥用 **ed25519**（短、快、安全）。

## 0. 先弄明白

- **私钥**（例如 `vps_ed25519`）：留在你电脑上，**谁拿到谁就能登录你的服务器**。不要发给任何人、不要贴到聊天里，
  另外存一份到密码管理器（Bitwarden / 1Password / KeePass）。
- **公钥**（`vps_ed25519.pub`，一行 `ssh-ed25519 AAAA... 备注`）：可以公开，放到服务器的
  `/root/.ssh/authorized_keys` 里。
- 一把私钥可以登录多台服务器（把同一个公钥放到每台上）。

## 1. 生成一对密钥

Windows（PowerShell，系统自带 OpenSSH）、macOS（终端）、Linux 命令都一样：

```bash
ssh-keygen -t ed25519 -C "my-vps" -f ~/.ssh/vps_ed25519
```

- 提示 `Enter passphrase` 时建议设一个密码（私钥被偷了也不能直接用）；直接回车 = 不设。
- 生成的文件：
  - Windows：`C:\Users\<你的用户名>\.ssh\vps_ed25519`（私钥）和 `vps_ed25519.pub`（公钥）
  - macOS / Linux：`~/.ssh/vps_ed25519` 和 `~/.ssh/vps_ed25519.pub`
- 查看公钥（复制这一整行）：

```bash
cat ~/.ssh/vps_ed25519.pub
```

## 2. 把公钥放到服务器上

### 情况 A：服务器还能用密码登录

macOS / Linux：

```bash
ssh-copy-id -i ~/.ssh/vps_ed25519.pub -p <SSH端口> root@<服务器IP>
```

Windows（PowerShell，没有 ssh-copy-id）：

```powershell
type $env:USERPROFILE\.ssh\vps_ed25519.pub | ssh -p <SSH端口> root@<服务器IP> "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
```

### 情况 B：只允许密钥登录，私钥丢了（现在三台 VPS 就是这种情况）

SSH 进不去，但服务商网页上的 **VNC / 控制台**是直接接显示器的，不走 SSH，能用 root 密码登录。

1. 服务商后台 → 你的 VPS → 打开 **VNC / Console**（RackNerd：SolusVM 面板里的 VNC；其他商家一般叫 Console / 救援控制台）。
2. 用 `root` 和 root 密码登录。忘了密码：在后台点 **Reset root password**（重置 root 密码）。
   - 之前在聊天里出现过的 root 密码，登录后**先用 `passwd` 改掉**。
3. VNC 里粘贴长公钥通常不好用，最省事的办法是**临时打开密码登录**，从电脑上传公钥，再关掉：

   ```bash
   # 在 VNC 里执行：临时允许密码登录
   sed -i 's/^PasswordAuthentication no/PasswordAuthentication yes/' /etc/ssh/sshd_config.d/01-vps-pilot.conf
   sshd -t && systemctl reload ssh
   ```

4. 回到你的电脑，按“情况 A”的命令上传公钥（端口用 vps-pilot 改过的：qqg 16499、racknerd 16500、lisa 16501）。
5. 确认能用密钥登录：

   ```bash
   ssh -i ~/.ssh/vps_ed25519 -p <SSH端口> root@<服务器IP>
   ```

6. 再回到 VNC，把密码登录关回去：

   ```bash
   sed -i 's/^PasswordAuthentication yes/PasswordAuthentication no/' /etc/ssh/sshd_config.d/01-vps-pilot.conf
   sshd -t && systemctl reload ssh
   ```

7. 在电脑上验证密码登录已被拒绝（应该看到 `Permission denied (publickey)`）：

   ```bash
   ssh -o PubkeyAuthentication=no -p <SSH端口> root@<服务器IP>
   ```

> 万一 VNC 也进不去：后台选“救援模式（Rescue）”挂载原系统盘，把公钥追加到 `/mnt/root/.ssh/authorized_keys`；
> 或者直接重装系统，用 vps-pilot 重新部署（节点参数会变，客户端要重新导入）。

## 3. 让 vps-pilot 重新认这把钥匙

找回登录后，把主机记录里的认证方式改成你的新私钥（下一版会加正式命令，见 `docs/specs/remaining-plan.md`）。
在那之前，自己用 SSH 工具登录不受影响。

## 4. 在 SSH 工具里使用

### 写一个 ssh 配置（以后直接 `ssh qqg`）

编辑 `~/.ssh/config`（Windows 是 `C:\Users\<你>\.ssh\config`，没有就新建）：

```
Host qqg
  HostName 192.6.121.92
  Port 16499
  User root
  IdentityFile ~/.ssh/vps_ed25519
  IdentitiesOnly yes

Host racknerd
  HostName 23.254.248.249
  Port 16500
  User root
  IdentityFile ~/.ssh/vps_ed25519
  IdentitiesOnly yes

Host lisa
  HostName 67.214.178.60
  Port 16501
  User root
  IdentityFile ~/.ssh/vps_ed25519
  IdentitiesOnly yes
```

VS Code 的 Remote-SSH 会直接读这个文件。

### 图形工具

| 工具                     | 怎么填                                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| Termius（全平台 / 手机） | Keychain → Import Key 选私钥文件；新建 Host：地址、端口、用户名 root、Key 选刚导入的         |
| MobaXterm（Windows）     | Session → SSH：Remote host、Port；Advanced SSH settings → Use private key 选私钥             |
| Xshell / FinalShell      | 新建会话：主机、端口；认证方法选 Public Key，用户密钥导入私钥文件                            |
| PuTTY                    | 先用 PuTTYgen 把私钥 Load 后 Save private key 存成 `.ppk`；Connection → SSH → Auth 选 `.ppk` |

## 5. 防止再丢

- 私钥文件另存一份到密码管理器或加密 U 盘。
- 换电脑时把 `~/.ssh/vps_ed25519` 拷过去（Windows 拷到 `C:\Users\<你>\.ssh\`）。
- macOS / Linux 上私钥权限必须是 600：`chmod 600 ~/.ssh/vps_ed25519`。
