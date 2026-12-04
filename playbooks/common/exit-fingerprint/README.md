# common/exit-fingerprint：出口机指纹

**只用于出口机（落地机）。中转机不要用**：中转机转发的包 TTL 由内核递减，不应改写；这个模块也只作用于本机发出的包。

防呆参数 `exitHost`（默认 `"true"`）：传 `"false"` 时整个模块 `not_applicable`（check / apply / verify 都直接跳过），供 relay-landing 在中转机上传 false 用。

## 为什么

Linux 默认发出的包 TTL / hop limit 是 64、开启 TCP 时间戳，且 `common/optimize` 设置 `rmem_max = 16777216`（算出 `rcv_wscale = 9`）；而用户的 Windows 主机通常是 TTL 128、不发时间戳、`wscale = 8`。
出口机的流量如果带着 Linux 特征，会和“这是一个普通用户”的画像不一致（完美清单 2.1、next-phase J 节）。
本模块做三件事：TTL / hop limit 设为 128，关闭 TCP 时间戳，以及将接收缓冲上限设为 `16776960`（$65535 \times 2^8$），使初始接收窗口缩放因子 `wscale` 稳定为 `8`。

## 步骤

### apply：设置出口 TTL、TCP 时间戳和窗口缩放

- **参数**：`exitHost`（默认 true；false = 不适用）。
- **check**：`nft` 存在；不存在旧版 `90-vps-pilot-exit.conf`；`95-vps-pilot-exit.conf`、nft 规则文件、systemd 服务文件内容与期望一致；服务已启用；表 `inet vps_pilot_exit` 已加载；4 个 sysctl 键均已实时生效。
- **apply**：
  1. 容器虚拟化下无法改内核参数和 nftables → `not_applicable`；
  2. 通过适配层安装 `nftables`；
  3. 写 `/etc/vps-pilot/exit-fingerprint.nft` 并用 `nft -c` 预检；
  4. 写 `/etc/systemd/system/vps-pilot-exit-fingerprint.service`（oneshot，开机加载规则，停止时删除表），启用并重启；
  5. 写 `/etc/sysctl.d/95-vps-pilot-exit.conf`（文件名晚于 `90-vps-pilot-net.conf`，覆盖 BBR 预设）并清理旧版 `/etc/sysctl.d/90-vps-pilot-exit.conf`，写入：
     - `net.ipv4.tcp_timestamps = 0`（同时作用于 IPv6 TCP）
     - `net.ipv4.tcp_window_scaling = 1`
     - `net.core.rmem_max = 16776960`
     - `net.ipv4.tcp_rmem = 4096 131072 16776960`
       并立即 `sysctl -w` 生效。
- **verify**：表已加载且含 `ip ttl 64` / `ip ttl set 128` 和 `ip6 hoplimit 64` / `ip6 hoplimit set 128`；4 个 sysctl 键全部生效；服务已设为开机启动。
- **输出的事实**：`exit_fingerprint_ttl`（128）、`tcp_timestamps`（0）、`exit_fingerprint_wscale`（8）
- **错误码**：`E_EXIT_FP_NFT`、`E_EXIT_FP_UNIT`、`E_EXIT_FP_SYSCTL`

nftables 规则（独立表，不改 `/etc/nftables.conf`）：

```
table inet vps_pilot_exit {
  chain output {
    type filter hook output priority mangle; policy accept;
    meta l4proto { tcp, udp } ip ttl 64 ip ttl set 128
    meta l4proto { tcp, udp } ip6 hoplimit 64 ip6 hoplimit set 128
  }
}
```

**只改写“系统默认值”的 TCP / UDP 包**（TTL / hop limit 等于 64 才改成 128）。不能无条件改写 hop limit：IPv6 的 NDP（邻居发现）、MLD 等 ICMPv6 报文的 hop limit 必须是 255，被改成 128 会被对端丢弃，IPv6 就会失联。ICMP（ping）不改写，TTL 仍是 64。

选 nftables 而不是改 `net.ipv4.ip_default_ttl` / 每个接口的 `hop_limit`：后者对 IPv6 需要 default + 每接口 + `accept_ra_min_hop_limit` 多处配合，路由通告还会改回去；output 链改写更稳。

## 副作用与局限（如实说明）

- 关闭 TCP 时间戳后，启用 SYN cookie（遭遇 SYN 洪水）时会失去窗口缩放，单连接吞吐会变差；平时无影响，对 BBR 影响很小。
- 时间戳也用于 PAWS（防序号回绕）；高带宽、高延迟链路上极端情况下的抗乱序能力略弱。
- **SYN 选项的顺序、MSS 等仍然是 Linux 特征**：`sysctl` 无法改写 TCP 选项顺序（需要 eBPF），本模块不改它们；它去掉最容易被被动指纹比对的三项（TTL 128 + 关闭时间戳 + `wscale = 8`）。
- 规则只改本机发出的 TCP / UDP 包（ICMP 不改）；入站流量、转发的包不受影响。

## 撤销

`vps-pilot reset <主机>` 会：停止并删除服务、删除表、删除规则文件和 sysctl 文件，并按基线还原 `net.ipv4.tcp_timestamps`、`net.ipv4.tcp_window_scaling`、`net.core.rmem_max`、`net.ipv4.tcp_rmem`。手动撤销：

```bash
systemctl disable --now vps-pilot-exit-fingerprint
rm -f /etc/systemd/system/vps-pilot-exit-fingerprint.service /etc/vps-pilot/exit-fingerprint.nft /etc/sysctl.d/95-vps-pilot-exit.conf /etc/sysctl.d/90-vps-pilot-exit.conf
nft delete table inet vps_pilot_exit 2>/dev/null; sysctl -w net.ipv4.tcp_timestamps=1
```
