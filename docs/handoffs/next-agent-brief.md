# 统帅指令：接手 agent 当前要做的事

写于 2026-12-02，由完成 M2 / M3 核心开发的 Claude Code 会话留下。规则见根目录 `AGENTS.md`；本文件只写**当前阶段的任务**。
每完成一项就更新本文件、`docs/status.yaml` 和 `docs/roadmap.md`，阶段结束时在 `docs/handoffs/` 另写一份交接记录。

## 0. 现在的状态（一句话）

**核心功能已全部开发完并合并到 main**（M2：P1–P7，PR #13–#19；M3：P10 #20、P9 #21、P8 #22），一次真机都还没跑过。
下一阶段 = **统一真机测试 → 根据结果修复**。不要再开新功能。

## 1. 第一件事：清理（必须先列清单、等维护者确认后再删）

本地有大量已经没用的分支和 worktree（内容都已合并或被取代）。向维护者列出清单并问一次“可以删吗”，得到“可以”后再执行：

- 已合并或被取代的本地分支：`feat/daemon`、`feat/server`、`feat/ui`、`feat/ui-frontend`、`feat/ui-server`、
  `feat/web-ui`、`feat/daemon-service`、`feat/telemetry-server`、`subagent-*`（4 个）、`worktree-agent-*`（5 个）、
  `chore/antigravity-workflow`（已被 `chore/agent-rules` 吸收）。
- 压缩前的历史备份：`backup/feat-daemon-pre-squash`、`backup/feat-ui-pre-squash`（建议真机测试做完后再删）。
- 远端已合并分支：`origin/feat/daemon`、`origin/feat/server`、`origin/feat/ui`、`origin/feat/export-v2`、`origin/feat/incidents-export`。
- worktree：`.claude/worktrees/agent-*` 和 `~/.gemini/antigravity/worktrees/40ac75ad-…/subagent-*`（先 `git worktree list` 确认，用 `git worktree remove`，有未提交改动的先问）。
- **不要删** `~/.config/vps-pilot-m1test`（lisa 测试数据，SSH 私钥的唯一副本）。

## 2. 主线：统一真机测试（维护者执行，agent 指导和修复）

维护者需要准备（还没准备好就先提醒他）：

- 一台能直连的新 VPS（Ubuntu 22.04 / 24.04 或 Debian 12 / 13），之后用作中转机。
- Cloudflare：二次验证、测试域名 SSL 设为 Full (strict)、关闭 Bot Fight Mode；一个只授权测试域名的 API Token（Zone:Read、DNS:Edit、SSL and Certificates:Edit、Zone Settings:Read）。**Token 不要发到聊天里**，等工具提示时在本机输入。
- 曾在聊天里出现过的 root 密码要换掉。

运行方式（从源码）：`pnpm install && pnpm build`，然后 `node packages/cli/dist/index.js <命令>`（或 `pnpm link --global` 后直接用 `vps-pilot`）。
测试用独立数据目录：`VPS_PILOT_HOME=<某个目录>`，测完别删（里面有密钥）。

按顺序做，每轮结束让维护者按 `docs/test-feedback.md` 的格式贴回结果：

1. **单机**：新 VPS，`vps-pilot new` → 单机直连 → 开 CDN → 总览确认一次 → 无人值守跑完；客户端导入 Reality / Hysteria2 / CDN 三个入口都能上网。
2. **中转 + 落地**：新 VPS 作中转，lisa 作落地（先 `vps-pilot reset lisa`）；开“中转机自有节点”和落地机 CDN；客户端经中转能上网。
3. **界面**：`vps-pilot ui` 走一遍：添加主机（确认指纹后才发密码）→ 向导 → 部署（看实时进度）→ 客户端配置（二维码）→ 还原。
4. **常驻服务**：Linux / Windows / macOS 各装一次 `vps-pilot daemon install`，按 `docs/roadmap.md` “待验证”里 daemon 的三条逐条确认。
5. **服务端**（可选，最后做）：`pnpm dlx wrangler dev` 本地验证，维护者决定是否真的部署 Worker。

agent 在测试中的职责：

- 读维护者贴回的日志 / 错题（数据目录下 `deployments/<主机>/<方案>/logs/`、`vps-pilot incidents show <id>`），定位根因。
- 剧本问题：在 `playbook/…` 分支上修剧本（按 `docs/playbook-spec.md`，幂等、verify 真检查、版本号递增），加脚本级测试。
- 代码问题：在 `fix/…` 分支修，补测试。
- 每个修复都走 `AGENTS.md` 第 5 节的流程（独立审查 + 三平台 CI），PR 写明“修复了真机测试第 N 轮的什么问题”。
- 把通过的项在 `docs/roadmap.md` 待验证清单里打勾，并在 `docs/test-reports/` 写测试记录。

## 3. 已知的小尾巴（真机测试之后、有空再做，不要抢在测试前）

- daemon 的参照点 `referenceHosts` 只能手改 `daemon/config.json`，没有 CLI 入口。
- 界面：`state.json` 损坏的计划显示为 draft，界面里没有“还原”入口（只能用 CLI `reset`）。
- 服务端还没部署，`APP_TELEMETRY_ENDPOINT` 为空，上报默认关闭——是否部署由维护者决定。
- `update-check` 的帮助文字写着“等同 version --check”，可以改得更准确。

## 4. 不要做

- 不要开新功能、不要改设计决策（D1…D57），除非维护者明确要求。
- 不要真的部署 Cloudflare Worker、不要动维护者的 Cloudflare 账号设置。
- 不要在 VPS 上做测试计划以外的操作；需要登录 VPS 排查时先说明要执行的命令。
- 不要合并 PR，除非维护者在聊天里明确授权本轮由你合并。
