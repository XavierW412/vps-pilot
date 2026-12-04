# vps-pilot（暂定名）

选择方案、填写 VPS 信息，自动通过 SSH 完成代理节点搭建；步骤失败时由 AI agent 诊断和修复。

> 状态：开发中，尚未在真实 VPS 上完整验证。

## 特点

- **剧本主导**：每个方案是一组固定、可重复执行的步骤（`playbooks/`），正常流程不调用大模型。
- **agent 兜底**：步骤失败时，agent 在安全限制下诊断修复并重跑；无法修复时告诉你该做什么。
- **错题本**：每次失败和修复都会记录（已脱敏），用来持续改进剧本。
- **模型可选**：可以保存多个模型供应商配置并切换（Anthropic、OpenAI、DeepSeek、Kimi、GLM、通义千问、OpenRouter、任意兼容接口）。
- **密钥不出本机**：密码、密钥加密保存在本地，绝不发给模型。
- **跨平台**：Windows / macOS / Linux。

## 当前方案

| 方案          | 说明                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `single-3xui` | 单台 VPS：初始化、BBR、3x-ui、VLESS + Reality + Vision，面板只能通过 SSH 隧道访问，导出分享链接 / Mihomo / sing-box 配置 |

支持的系统：Ubuntu 22.04 / 24.04，Debian 12 / 13（全新安装）。

## 使用

需要 Node.js ≥ 22.19 和 pnpm。

```bash
pnpm install
pnpm build
node packages/cli/dist/index.js          # 交互菜单
```

常用命令：

```bash
vps-pilot provider add     # 配置排错用的模型（可选，但推荐）
vps-pilot new              # 新建部署（向导：逐步选择 → 总览 → 确认一次 → 无人值守执行，可随时返回上一步）
vps-pilot plan list        # 查看已保存的部署计划；plan show/run/remove <名称>
vps-pilot host add         # 单独添加 VPS（向导里也可以现场添加）
vps-pilot deploy           # 快捷方式：单机推荐配置直接部署
vps-pilot show <主机>      # 查看节点配置和二维码
vps-pilot rotate <计划名或主机>   # 轮换已部署节点的凭据（Reality / Hysteria2 / CDN；面板密码要加 --include-panel）
vps-pilot tunnel <主机>    # 通过 SSH 隧道打开 3x-ui 面板
vps-pilot incidents        # 查看错题本
vps-pilot daemon check     # 立即巡检一次所有入口（TCP / TLS / CDN；Hysteria2 的 UDP 无法从本机检测）
vps-pilot daemon install   # 安装为用户级服务：入口疑似被墙 / VPS 到期时发桌面通知（uninstall / status / log / run）
vps-pilot host set-expiry <主机> <YYYY-MM-DD|none>   # 记录 VPS 到期日，提前 7 / 3 / 1 天提醒
vps-pilot ui               # 打开本地图形界面（只监听 127.0.0.1，用一次性链接登录；--port 指定端口，--no-open 不自动开浏览器）
vps-pilot sub init --domain <域名>   # 初始化 Cloudflare 订阅托管（部署 Worker + KV + 随机子域名；需给 API Token 补 Workers 相关权限）
vps-pilot sub add <设备名>          # 给一台设备生成独立订阅链接（二维码 + 链接；push / list / revoke / rotate / status）
vps-pilot sub token                 # 重新录入 Cloudflare API Token（旧 Token 没有 Workers 权限时用）
```

> 订阅说明：订阅托管在 Cloudflare Worker + KV（不在 VPS 上，VPS 被墙也能更新），每台设备一个随机 Token，
> 单独吊销不影响其他设备。客户端按 User-Agent 自动拿 Mihomo YAML（v3）、sing-box 1.12+ 完整 JSON 配置或 Base64 分享链接（也可用 `?format=mihomo` / `?format=sing-box` / `?format=base64` 指定）。
> 初始化过订阅后，每次部署成功会自动把最新配置推上去（失败只告警，不影响部署）。订阅链接等于钥匙，别发到聊天里。
> 订阅的到期时间按 UTC 当天 23:59:59 计算，客户端里显示的到期日可能比你填的日期晚一天；KV 是最终一致，新链接最长约 1 分钟生效。

> 巡检说明：本机开着全局代理 / TUN 模式时，探测走的可能是代理出口，结果不一定准确；
> “疑似被墙”需要有 CDN 备用入口才能和“宕机”区分。常驻服务运行期间日常手动查看用 `daemon check` 即可；加 `--notify` 会与常驻进程共用历史和通知状态（可能多记一次历史或重复通知）。
> 断网判定：一轮里所有目标都失败时，会再连几个与 VPS 无关的参照点（默认 `223.5.5.5:443`、`www.baidu.com:443`、`1.1.1.1:443`，可在 `daemon/config.json` 的 `referenceHosts` 里改）；任一可连就按 VPS 故障处理（记历史、通知），全不通才判为本机断网，本轮不记录、不通知。

## 文档

- [设计与决策](docs/design.md)
- [路线图](docs/roadmap.md)
- [剧本编写规范](docs/playbook-spec.md)
- [错题本规范](docs/incident-spec.md)
- [开发约定](docs/conventions.md)

## 声明

请遵守你所在地以及 VPS 所在地的法律法规和服务商条款。
