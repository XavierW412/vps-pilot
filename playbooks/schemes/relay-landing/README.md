# 方案 relay-landing：中转 + 落地（草案）

> 状态：剧本脚本已写好并通过 shellcheck；**需要编排器支持多主机（阶段 A）后才能运行**。
> 方案定义在 `scheme.draft.yaml`，引擎支持后改名为 `scheme.yaml`。设计见 [docs/specs/next-phase.md](../../../docs/specs/next-phase.md)。

## 结构

```
客户端 ──VLESS+Reality──▶ 中转机:relayPort ──nftables 四层转发──▶ 落地机:landingPort ──▶ 外网
                          （不解密，没有节点密钥）            （3x-ui + Reality，出口 IP）
```

- **为什么中转机不装 3x-ui**：两台都装 3x-ui 做链式代理，要加解密两次、维护两份配置，中转机还会握有节点密钥。
  四层转发由内核完成，延迟最低，中转机被攻破也拿不到节点密钥。
- **落地机只接受中转机**（默认开启）：落地机的节点端口只放行中转机 IP，直接扫描落地机看不到节点。
  只影响节点端口，不影响 SSH。

## 使用逻辑

1. 准备两台 VPS（建议都是刚重装的；不重装也可以，会先做完整备份再按当前状态执行）。
2. 在向导里选择拓扑“中转 + 落地”，分别给 relay、landing 指定主机（可以现场添加）。
3. 选择安全选项（默认：密钥登录、关闭密码登录、SSH 端口随机 10000–19999、已改过端口的主机沿用现有端口，可指定（含 22 = 不改））和节点参数。
4. 总览页确认一次，之后**无人值守**执行：

| 阶段     | 在哪   | 内容                                                                                          | 并行            |
| -------- | ------ | --------------------------------------------------------------------------------------------- | --------------- |
| prepare  | 两台   | 探测、基线备份、初始化（升级 / 重启 / 时区 / swap 等）、BBR、fail2ban、密钥登录、关闭密码登录 | ✅ 两台同时进行 |
| landing  | 落地机 | 安装 3x-ui、面板锁定、检测伪装目标、创建入站                                                  |                 |
| relay    | 中转机 | nftables 转发到落地机（先检查中转机能连上落地机）                                             |                 |
| lockdown | 落地机 | 节点端口只接受中转机（可选）                                                                  |                 |
| finish   | 本机   | 连中转机做 TLS 握手验证；导出客户端配置（地址为中转机）                                       |                 |

5. 完成后显示分享链接 / 二维码 / Mihomo 配置，地址是**中转机**。

## 步骤脚本

### relay-forward（中转机）

- 规则写在独立表 `ip vps_pilot_relay`（`/etc/vps-pilot/relay.nft`），由 `vps-pilot-relay.service` 开机加载；
  不改 `/etc/nftables.conf`，不影响其他防火墙。
- 开启 `net.ipv4.ip_forward`（`/etc/sysctl.d/90-vps-pilot-forward.conf`）。
- 规则：`tcp dport <relayPort> dnat to <落地机>:<landingPort>`，出方向 `masquerade`（落地机看到的来源是中转机）。
- **check**：规则文件一致、表已加载、ip_forward=1、服务已启用。
- **apply 前置检查**：中转机本地没有程序占用该端口；中转机能连上落地机。
- **verify**：表已加载、ip_forward=1、中转机能连上落地机；FORWARD 链默认 DROP 时警告。
- **错误码**：`E_RELAY_RESOLVE`、`E_PORT_IN_USE`、`E_RELAY_LANDING_UNREACHABLE`、`E_RELAY_NFT`、`E_RELAY_NOT_LOADED`、`E_RELAY_FORWARD_OFF`

### landing-allow-relay（落地机，可选）

- 独立表 `inet vps_pilot_landing`：节点端口只接受中转机 IP，其余丢弃；由 `vps-pilot-landing-allow.service` 开机加载。
- **错误码**：`E_ALLOW_RESOLVE`、`E_ALLOW_NFT`、`E_ALLOW_NOT_LOADED`

## 注意

- 云厂商安全组：中转机要放行 relayPort，落地机要放行 landingPort（至少对中转机放行）。
- 中转机和落地机之间的线路质量决定最终速度，中转机一般选离用户近、到落地机线路好的机器。
- 撤销：删除对应 systemd 服务和 `/etc/vps-pilot/*.nft`（reset 方案以后会覆盖这些）。
