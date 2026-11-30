# common/optimize：网络优化

## 步骤

### 13. bbr：开启 BBR 拥塞控制

- **check**：当前拥塞控制是 `bbr`、队列是 `fq`，并且配置文件已存在。
- **apply**：
  1. 容器虚拟化（LXC / OpenVZ 等）→ 不适用，跳过（容器无法修改内核参数）；
  2. 加载 `tcp_bbr` 模块，内核不支持 BBR → 不适用，跳过；
  3. 写入 `/etc/sysctl.d/90-vps-pilot-net.conf`，然后 `sysctl --system`。
- **verify**：`net.ipv4.tcp_congestion_control = bbr` 且 `net.core.default_qdisc = fq`。
- **输出的事实**：`tcp_congestion_control`
- **错误码**：`E_BBR_NOT_ACTIVE`

写入的参数（刻意保守，只调大上限、不改默认值）：

```
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.ipv4.tcp_rmem = 4096 131072 16777216
net.ipv4.tcp_wmem = 4096 65536 16777216
net.ipv4.tcp_mtu_probing = 1
net.ipv4.tcp_fastopen = 3
```

没有套用网上“一键优化”那种大参数集：缓冲区大小应根据带宽和延迟计算，以后会做成单独的步骤。

撤销：删除上面的配置文件，再执行 `sysctl --system`。
