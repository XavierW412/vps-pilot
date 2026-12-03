# common/firewall：防火墙（带防失联回滚）

开启 ufw，只放行 SSH 端口和指定端口，其余入站一律拒绝。

开防火墙最怕把自己锁在外面，所以分成三步，并且**先安排好自动回滚再动手**：

```
enable       安排「5 分钟后自动关闭防火墙」→ 开启防火墙
  │
ssh-recheck  在你本机新开一条 SSH 连接
  ├─ 连得上 → confirm：取消自动回滚，防火墙保持开启
  └─ 连不上 → 停下。5 分钟内 VPS 会自动关闭防火墙，SSH 恢复
```

在方案里可以关闭整个模块（single-3xui 由部署计划的安全选项 `security.firewall` 控制）。**目前默认关闭**：在 lisa（Ubuntu 22.04）上开启时，已建立的 SSH 连接被拦断，原因还在排查（见 docs/test-reports/2026-11-30-lisa-ubuntu22.md 问题 3）。

## 参数

| 参数           | 说明                                                                                                                                                  | 默认 |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `openTcpPorts` | 需要放行的 TCP 端口，逗号分隔（SSH 端口自动放行，不用写）                                                                                             | 必填 |
| `openUdpPorts` | 需要放行的 UDP 端口，逗号分隔（例如 Hysteria2）；可不填                                                                                               | 空   |
| `cdnPorts`     | CDN 回源端口（TCP），只对 `cdnCidrs` 里的 Cloudflare 网段放行；不用 CDN 时留空                                                                        | 空   |
| `cdnCidrs`     | Cloudflare IPv4 网段（逗号分隔），与 `cdnPorts` 配套。`common/cdn-allow` 在 ufw 开启之前执行时，这里补上逐段规则（记录到 `fw-cdn-rules`，reset 撤销） | 空   |
| `rollbackSec`  | 自动回滚的等待时间（秒）                                                                                                                              | 300  |

## 步骤

### 19. enable：开启防火墙 ⚠ 有风险

风险等级 `dangerous`：执行前会先问你（用 `--yes` 运行时不问）。

- **check**：ufw 已开启，并且 SSH 端口、`openTcpPorts`（TCP）、`openUdpPorts`（UDP）都已对任意来源放行（限定来源的规则，或前面有 DENY / REJECT 的端口，不算已放行）。
- **apply**：
  1. 收集 SSH 端口（`sshd -T` 全部 `port` 行 ∪ `ssh.socket` 监听端口 ∪ `FACT_SSH_PORT` / `FACT_SSH_PORTS`）；一个都拿不到时立即报 `E_FW_NO_SSH_PORT` 拒绝开启防火墙（不再默认 22）；
  2. 安装 ufw；
  3. 放行全部 SSH 端口、`openTcpPorts`（TCP）和 `openUdpPorts`（UDP）；
  4. 如果 ufw 还没开启：写入持久 systemd timer（`vps-pilot-rollback-firewall.timer` / `.service` + 回滚脚本，重启后不丢），`rollbackSec` 秒后执行 `ufw --force disable`；
  5. 默认拒绝入站、允许出站，开启 ufw，并写下标记文件 `/var/lib/vps-pilot/firewall-enabled-by-us`（reset 据此判断防火墙是不是本工具开的）。
- **verify**：SSH 端口已知且 ufw 已开启，每个 TCP / UDP 端口都已放行。
- **输出的事实**：`firewall`、`rollback_unit_firewall`
- **错误码**：`E_FW_NO_SSH_PORT`（拿不到任何 SSH 端口，拒绝开启防火墙）、`E_FW_BAD_PORT`、`E_FW_NOT_ACTIVE`、`E_FW_RULE_MISSING`

### 20. ssh-recheck：确认没有失联（在你本机运行）

用同样的凭据**新建**一条 SSH 连接并执行 `true`。原来那条连接不算数，因为已建立的连接通常不受新规则影响。

- **错误码**：`E_SSH_RECHECK`（失败时不会取消回滚，等几分钟 SSH 会自动恢复）

### 21. confirm：取消回滚

- **check**：回滚定时器已经不在等待中。
- **apply**：停止、禁用并删除 `vps-pilot-rollback-firewall.timer` / `.service` 及回滚脚本。
- **verify**：定时器已停止，并且防火墙仍然是开启状态。如果确认得太晚、回滚已经执行过，防火墙会是关闭的，这时报 `E_FW_ROLLED_BACK`，报错会提示用 `--from common/firewall/enable` 重新执行（不是 `--resume`）。
- **错误码**：`E_ROLLBACK_STILL_PENDING`、`E_FW_ROLLED_BACK`

## 注意

- 这里只管 VPS 系统内的防火墙。**云厂商的安全组**（阿里云、AWS、Oracle 等的控制台设置）在机器外部，需要你自己在控制台放行入站端口。
- Oracle Cloud 的 Ubuntu 镜像自带 iptables 拒绝规则，见 `knowledge/facts/oracle-cloud-iptables.yaml`。
