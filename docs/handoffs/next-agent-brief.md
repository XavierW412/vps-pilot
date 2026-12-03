# 统帅指令：接手 agent 当前要做的事

写于 2026-12-02（真机测试第 1 轮后更新），由完成 M2 / M3 核心开发 + 第 1 轮真机测试的会话留下。
规则见根目录 `AGENTS.md`；本文件只写**当前阶段的任务**。
每完成一项就更新本文件、`docs/status.yaml` 和 `docs/roadmap.md`，阶段结束时在 `docs/handoffs/` 另写交接记录。

## 0. 现在的状态（一句话）

**核心功能已全部开发完并合并到 main**（M2：P1–P7，PR #13–#19；M3：P10 #20、P9 #21、P8 #22、#24 UI 登录修复）。
**真机测试第 1 轮（单机）已跑通**，发现并修掉 2 个真 bug（面板 JSON 形态、Reality ML-KEM 导出），都已合并。
下一阶段 = **继续真机测试**（reset 重装 → 中转 + 落地 → 其他系统 / 客户端）。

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

> **2026-12-02 起以 `docs/specs/remaining-plan.md` 为准**（代码审查后的完整缺陷清单，分批、每项一个 PR，含位置 / 验收 / 推荐模型）。
> 先读它开头的「给干活 agent 的规矩」；1.1、1.3 合并之前**不要再做真机部署**（私钥会丢）。下面是旧清单，仅供参考。

1. **`vps-pilot reset lisa` → 再部署一次**（验证还原 + 幂等；客户端已经测过，可以放心重装）。
2. **中转 + 落地**：需要第二台 VPS（维护者准备）。落地机先用 lisa（先 reset）；中转机用新机器。
3. **其他系统**：Ubuntu 24.04 / Debian 12（另找 VPS）；Windows / macOS 上装 daemon；Windows / macOS / 手机端客户端导入配置实际上网。
4. **维护者待办**：换掉聊天里出现过的 Cloudflare Token / DNSHE Key / VPS root 密码；准备第二台 VPS。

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

- 不要开新功能、不要改设计决策（D1…D57），除非维护者明确要求。
- 不要真的部署 Cloudflare Worker、不要动维护者的 Cloudflare 账号设置。
- 不要在 VPS 上做测试计划以外的操作；需要登录 VPS 排查时先说明要执行的命令。
- 不要合并 PR，除非维护者在聊天里明确授权本轮由你合并。
