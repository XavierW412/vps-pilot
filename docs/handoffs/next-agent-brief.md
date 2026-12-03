# 统帅指令：接手 agent 当前要做的事

写于 2026-12-02（真机测试第 1 轮后更新），由完成 M2 / M3 核心开发 + 第 1 轮真机测试的会话留下。
规则见根目录 `AGENTS.md`；本文件只写**当前阶段的任务**。
每完成一项就更新本文件、`docs/status.yaml` 和 `docs/roadmap.md`，阶段结束时在 `docs/handoffs/` 另写交接记录。

## 0. 现在的状态（一句话）

**核心功能已全部开发完并合并到 main**（M2：P1–P7，PR #13–#19；M3：P10 #20、P9 #21、P8 #22、#24 UI 登录修复）。
**真机测试第 1、2 轮（单机、三台 VPS 中转）已跑通**。
**2026-12-03：第 1 批「密钥不再丢 + 全部交付」已开发完，5 个 PR 等维护者合并**（见下表）。
维护者正在**重装电脑**：重装后用 `vps-pilot restore` 把数据搬过去，再重新部署一遍。

## 1. 第 1 轮已经做完的（不用重做）

- 清理：19 个本地分支 + 9 个 worktree + 远端已合并分支都清掉了（只剩 `backup/feat-*-pre-squash` 两个备份分支）。
- 单机部署：67.214.178.60（重装后的 Ubuntu 22.04）上 41 步跑通，Reality + Hysteria2 + CDN 三个入口都建好。
- 客户端实测：本机 mihomo v1.19.34 / sing-box v1.14.7 跑真实流量，三个入口全部通（出口 IP 67.214.178.60）。
- 修掉的两个 bug：
  1. `add-hysteria2` / `add-cdn-inbound` 必定失败（3x-ui 3.12.0 面板返回对象，剧本用 fromjson 解析）→ single-3xui 0.9.1 / relay-landing 0.5.1（PR #26）。
  2. 导出的 mihomo 配置缺 `support-x25519mlkem768`，Reality 连不上（xray 26.x 要求 X25519MLKEM768 混合握手）→ PR #30。
- Cloudflare：`xavierwang2618.de5.net` 的 SSL 模式已改为 Full (strict)；工具建了 `cdn-f12d.xavierwang2618.de5.net` 橙云记录。
- 常驻服务：Linux 上 `daemon install` 验证通过（systemd 用户服务），巡检在跑。
- 记录：`docs/test-reports/2026-12-02-lisa-single.md`（第 1 轮全过程 + 两个 bug 的排查过程）。

## 2. 下一步（按顺序）

> **以 `docs/specs/remaining-plan.md` 为准**（代码审查后的完整缺陷清单，分批、每项一个 PR，含位置 / 验收 / 推荐模型）。
> 先读它开头的「给干活 agent 的规矩」；**第 1 批合并之前不要再做真机部署**（私钥会丢）。

### 2.1 已开发完、等合并的 PR（2026-12-03）

| PR  | 计划项                  | 内容                                                                                   |
| --- | ----------------------- | -------------------------------------------------------------------------------------- |
| #35 | 1.1 主密钥持久化（D60） | 主密钥落在 `<数据目录>/master.key`（不再只存系统钥匙串，WSL 重启即丢的根因）           |
| #36 | 1.3 交付包 + 1.4 show   | 关密码登录前先导出私钥；部署结束生成 `~/vps-pilot/<计划>/` 交付包；show 打印端口表     |
| #37 | 1.2 备份 / 恢复         | `vps-pilot backup` / `restore`（口令加密）、`vault show-key`                           |
| #38 | 1.7 脱敏补漏            | 排错模型 API Key 与私钥逐行打码                                                        |
| #39 | 1.6 先指纹再发密码      | `host add` 先取指纹让用户确认再问密码；`host trust` 显示指纹（**基于 #36，先合 #36**） |

合并顺序建议：#35 → #36 → #37 → #38 → #39。#37 与 #35 都改了 `docs/status.yaml` / `packages/cli/src/index.ts`，冲突时**保留 #37 的版本**。

### 2.2 维护者要做（重装电脑这一轮）

1. 合并上面 5 个 PR。
2. 重装电脑 → 装 Node / pnpm → `vps-pilot restore <备份文件>`（备份文件是旧机器上 `vps-pilot backup` 生成的）→ 确认 `vps-pilot show <计划>` 能看到节点。
3. 换掉聊天里出现过的 Cloudflare Token / DNSHE Key / VPS root 密码；用服务商控制台（VNC / 救援模式）给三台 VPS 加新公钥或直接重装。
4. 重新部署一遍单机（验证交付包齐全、私钥能导出、reset 后能还原），再跑中转 + 落地。

### 2.3 接下来开发（按 `docs/specs/remaining-plan.md`）

- 第 1 批剩余：**1.5 网页界面「服务器信息」页**（端口表 / 指纹 / 一键下载 zip）。
- 第 4 批可靠性（重要：失败不能弄坏已在用的机器）：**4.1 relay-forward 先停后校验**、**4.2 还原误报「还原完成」**、4.3 落地放行规则先校验后替换、4.4 防火墙 SSH 端口缺失、4.5 回滚定时器持久化、4.6 Reality 巡检假阳性、4.7 版本锁补 sha256。
- 第 2 批客户端：**2.1 完整 sing-box 配置**、2.2 小火箭配置、2.4 CDN 端口前后矛盾、2.5 CDN 入口补 client-fingerprint。
- 第 3 批：订阅功能（`feat/cf-subscription` 分支，10 个提交、没推送、基于旧版 main，要变基 + 收尾）。

## 3. 已知的小尾巴（有空再做，别抢在测试前）

- **巡检对 Reality 是假阳性**：`daemon check` / `client-probe` 只做普通 TLS 握手，未认证的连接会被伪装目标接管 → 探测说“成功”但客户端其实连不上。要改成真实 Reality 客户端握手。
- daemon 的参照点 `referenceHosts` 只能手改 `daemon/config.json`，没有 CLI 入口。
- 界面：`state.json` 损坏的计划显示为 draft，界面里没有“还原”入口（只能用 CLI `reset`）。
- 服务端还没部署，`APP_TELEMETRY_ENDPOINT` 为空，上报默认关闭——是否部署由维护者决定。
- `update-check` 的帮助文字写着“等同 version --check”，可以改得更准确。

## 4. 环境备忘（接手时先看这里）

- 真机测试数据目录：`~/vps-pilot-test1`（`VPS_PILOT_HOME`），里面有 SSH 私钥，**别删**。
- 凭据与域名信息：`~/.config/vps-pilot-secrets/`（CF Token、DNSHE Key/Secret、VPS 密码、域名现状说明），仅本机 700/600。
- 排错 agent 的模型供应商：MiniMax（`https://api.minimaxi.com/v1` / MiniMax-M3.1-Flash），Key 从 `~/.pi/agent/models.json` 复制进密钥库。
- 本机已装 mihomo v1.19.34 与 sing-box v1.14.7（`~/mihomo-test/`），可用于真实流量测试。
- ⚠️ GitHub Actions 从 2026-12-02 16:50 起不再为新 PR 创建运行（GitHub 侧问题）；合并前留意 CI 是否恢复。

## 5. 不要做

- **不要在维护者合并第 1 批之前做真机部署**（私钥交付和主密钥持久化还没进 main，部署完再丢一次钥匙就白搭）。

- 不要开新功能、不要改设计决策（D1…D57），除非维护者明确要求。
- 不要真的部署 Cloudflare Worker、不要动维护者的 Cloudflare 账号设置。
- 不要在 VPS 上做测试计划以外的操作；需要登录 VPS 排查时先说明要执行的命令。
- 不要合并 PR，除非维护者在聊天里明确授权本轮由你合并。
