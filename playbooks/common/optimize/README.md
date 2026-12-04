# common/optimize：网络优化

## 步骤

### 13. bbr：开启 BBR 拥塞控制

- **check**：当前拥塞控制是 `bbr`、队列是 `fq`，配置文件的**内容**与按当前内存档位生成的内容一致。
- **apply**：
  1. 容器虚拟化（LXC / OpenVZ 等）→ 不适用，跳过（容器无法修改内核参数）；
  2. 加载 `tcp_bbr` 模块，内核不支持 BBR → 不适用，跳过；
  3. 按物理内存选档生成 `/etc/sysctl.d/90-vps-pilot-net.conf`，然后 `sysctl --system`。
- **verify**：`net.ipv4.tcp_congestion_control = bbr` 且 `net.core.default_qdisc = fq`；抽查 `somaxconn` / `tcp_slow_start_after_idle` / `tcp_mtu_probing` / `tcp_no_metrics_save`（内核没有的键只告警）。
- **输出的事实**：`tcp_congestion_control`、`tcp_rmem_max`
- **错误码**：`E_BBR_NOT_ACTIVE`

## 参数与理由

按物理内存分三档（只调大上限与并发能力，不改默认值语义）：

| 物理内存 | `rmem_max` / `wmem_max` | `tcp_rmem` / `tcp_wmem` 上限 | `rmem_default` | `nf_conntrack_max` |
| -------- | ----------------------- | ---------------------------- | -------------- | ------------------ |
| ≤ 700MB  | 16MB                    | 8MB                          | 256KB          | 65536              |
| < 1.5GB  | 32MB                    | 16MB                         | 512KB          | 65536              |
| ≥ 1.5GB  | 64MB                    | 32MB                         | 1MB            | 131072             |

其余参数：

```
net.core.default_qdisc = fq                 # BBR 需要的公平队列
net.ipv4.tcp_congestion_control = bbr
net.core.somaxconn = 32768                  # 高并发 accept 队列
net.core.netdev_max_backlog = 16384         # 网卡收包队列
net.ipv4.tcp_max_syn_backlog = 16384        # 半连接队列
net.ipv4.ip_local_port_range = 10000 65535  # 中转 / 出站端口范围更大
net.ipv4.tcp_fin_timeout = 15
net.ipv4.tcp_max_tw_buckets = 262144
net.ipv4.tcp_keepalive_time / intvl / probes = 300 / 30 / 3
net.ipv4.tcp_slow_start_after_idle = 0      # 空闲后不退回慢启动（跨洋大 BDP 关键）
net.ipv4.tcp_mtu_probing = 1                # 黑洞 MTU 自动探测
net.ipv4.tcp_no_metrics_save = 1            # 不缓存劣化后的拥塞指标
net.ipv4.tcp_fastopen = 3
net.ipv4.udp_rmem_min / udp_wmem_min = 16384
net.mptcp.enabled = 0                       # 关 MPTCP（Xray 26.x 相关攻击面），内核有这个键时才写
```

**没有套用网上“一键优化”的大参数集**：缓冲区这些数字只是按内存档位的保守值；真正按带宽 × RTT（BDP）
计算的版本以后再做成单独的步骤。

### 与出口指纹的关系（重要）

- `common/exit-fingerprint` 写 `/etc/sysctl.d/95-vps-pilot-exit.conf`，文件名排在 `90-` 之后，
  所以出口机的 `rmem_max` / `tcp_rmem` 会被它覆盖成固定值（保证 `rcv_wscale = 8`）——这是有意的。
- 出口机关掉了 `tcp_timestamps`，因此 `tcp_tw_reuse` 在出口机上不会生效（TIME_WAIT 不可复用）。
  这是“伪装成 Windows 出口”的代价，中转机不受影响。
- 配置里 `nf_conntrack_*` / `mptcp` 只在 `/proc/sys` 里存在对应键时才写，避免 `sysctl --system` 报错。

撤销：删除上面的配置文件，再执行 `sysctl --system`（`reset` 方案会删文件；已生效的值重启后恢复）。
