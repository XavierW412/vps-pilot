# common/exit-fingerprint：出口机指纹

**只用于出口机（落地机）。中转机不要用**：中转机转发的包 TTL 由内核递减，不应改写；这个模块也只作用于本机发出的包。

防呆参数 `exitHost`（默认 `"true"`）：传 `"false"` 时整个模块 `not_applicable`（check / apply / verify 都直接跳过），供 relay-landing 在中转机上传 false 用。

## 为什么

Linux 默认发出的包 TTL / hop limit 是 64、开启 TCP 时间戳；而用户的 Windows 主机是 TTL 128、不发时间戳。
出口机的流量如果带着 Linux 特征，会和“这是一个普通用户”的画像不一致（完美清单 2.1、next-phase J 节）。
本模块只做两件事：TTL / hop limit 设为 128，关闭 TCP 时间戳。

## 步骤

### apply：设置出口 TTL 和 TCP 时间戳

- **参数**：`exitHost`（默认 true；false = 不适用）。
- **check**：`nft` 存在；sysctl 文件、nft 规则文件、systemd 服务文件内容与期望一致；服务已启用；表 `inet vps_pilot_exit` 已加载；`net.ipv4.tcp_timestamps` 当前为 0。
- **apply**：
  1. 容器虚拟化下无法改内核参数和 nftables → `not_applicable`；
  2. 通过适配层安装 `nftables`；
  3. 写 `/etc/vps-pilot/exit-fingerprint.nft` 并用 `nft -c` 预检；
  4. 写 `/etc/systemd/system/vps-pilot-exit-fingerprint.service`（oneshot，开机加载规则，停止时删除表），启用并重启；
  5. 写 `/etc/sysctl.d/90-vps-pilot-exit.conf`（`net.ipv4.tcp_timestamps = 0`，同时作用于 IPv6 TCP）并立即生效。
- **verify**：表已加载且含 `ip ttl 64` / `ip ttl set 128` 和 `ip6 hoplimit 64` / `ip6 hoplimit set 128`；`tcp_timestamps` 为 0；服务已设为开机启动。
- **输出的事实**：`exit_fingerprint_ttl`（128）、`tcp_timestamps`（0）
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
- **TCP 选项的顺序、窗口大小、MSS 等仍然是 Linux 特征**，本模块不改它们；这不是完整的“操作系统伪装”，只是去掉最容易被比对的两项。
- 规则只改本机发出的 TCP / UDP 包（ICMP 不改）；入站流量、转发的包不受影响。

## 撤销

`vps-pilot reset <主机>` 会：停止并删除服务、删除表、删除规则文件和 sysctl 文件，并执行 `sysctl -w net.ipv4.tcp_timestamps=1`。手动撤销：

```bash
systemctl disable --now vps-pilot-exit-fingerprint
rm -f /etc/systemd/system/vps-pilot-exit-fingerprint.service /etc/vps-pilot/exit-fingerprint.nft /etc/sysctl.d/90-vps-pilot-exit.conf
nft delete table inet vps_pilot_exit 2>/dev/null; sysctl -w net.ipv4.tcp_timestamps=1
```
