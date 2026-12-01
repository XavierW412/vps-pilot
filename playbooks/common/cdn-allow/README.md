# common/cdn-allow：CDN 回源端口只放行 Cloudflare

Cloudflare CDN 备用入口的回源端口（TCP）只接受 Cloudflare 的 IPv4 网段，其他来源（包括 IPv6、扫描器）直接丢弃，
这样出口机的 CDN 端口不会被直接探测到。single-3xui 与 relay-landing 共用本模块。

## 参数

| 参数    | 说明                                                                            |
| ------- | ------------------------------------------------------------------------------- |
| `ports` | 回源端口，逗号分隔                                                              |
| `cidrs` | Cloudflare IPv4 网段，逗号分隔；方案里取自 `${lock.components.cloudflare.ipv4}` |

网段固定在 `playbooks/versions.lock.yaml` 的 `components.cloudflare`（含来源 URL 和获取日期）。Cloudflare 很少变动网段；
更新时重新获取列表、更新 `fetchedAt`，并升级本模块与引用它的方案版本。

## 做了什么

- `/etc/vps-pilot/cdn-allow.nft`：独立表 `inet vps_pilot_cdn`，input 链 `tcp dport { 端口 } ip saddr { 网段 } accept`，随后 `tcp dport { 端口 } drop`；
  `vps-pilot-cdn-allow.service`（oneshot）开机加载。
- ufw 已开启时：逐段 `ufw allow from <网段> to any port <端口> proto tcp`（经适配层 `fw_allow_from_tcp`），
  先把“端口 网段”记到 `$VP_STATE_DIR/fw-cdn-rules` 再放行；ufw 的默认拒绝会盖过 nft 的 accept，所以两处都要放行。
- 端口变了：记录里端口不在当前列表的旧 ufw 规则被删除并从记录里去掉（check 发现有旧规则会重新执行）。
- 事实 `cdn_allow_ports` / `cdn_allow_cidrs`：ufw 是后面的 `common/firewall` 才开启时，firewall 用它们（参数 `cdnPorts` / `cdnCidrs`）补上逐段放行规则，记录格式与本模块相同。
- 幂等：规则文件内容、nft 表、服务、ufw 规则都一致才算已满足。
- 只影响列表里的端口，不影响 SSH，没有失联风险（risk: normal）。

## 事实与错误码

- 事实：`cdn_allow_ports`、`cdn_allow_cidrs`
- 错误码：`E_CDN_PORTS`、`E_CDN_CIDRS`、`E_CDN_NFT`、`E_CDN_UNIT`、`E_CDN_NOT_LOADED`、`E_FW_RULE_MISSING`

## reset

`reset` 方案停止并禁用服务、删除 nft 表和规则文件，按 `fw-cdn-rules` 的记录删除 ufw 规则。
