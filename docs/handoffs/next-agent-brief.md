# 统帅指令：接手 agent 当前要做的事

2026-12-03 由统帅（Claude Code）重写，同日补充 N3/N4 总审修复项 `N4-3` 与 N5/N6 队列。规则见根目录 `AGENTS.md`；本文件只写**任务队列和做法**。
每项的详细位置、验收标准在 `docs/specs/remaining-plan.md`（N1–N4）与 `docs/specs/n5-n6.md`（`N4-3`、N5–N6）。

## 0. 维护者说「继续开发」时，你按这个做

1. 读 `AGENTS.md`，再读本文件。
2. **领活**：在第 2 节的队列里，从上往下找**第一个 ⬜ 的项**。
   - 先查有没有别的 agent 正在做：`git ls-remote --heads origin '*<项编号小写>*'`（例如 `*n1-1*`）和 `gh pr list --search <项编号>`。有分支 / PR 就跳过它，找下一个能做的。
   - 遇到 ⏸（节点结束 / 需要统帅写规格）就**停下**，见第 5 步。
3. **做这一项**（一个分支、一个 PR）：
   - 分支从最新 `origin/main` 开，名字带项编号：`fix/n1-1-landing-allow-validate`、`feat/n2-1-singbox-full` 这样。
   - 先打开相关代码确认问题还在、写清改动点，再动手；**只做这一项写明的范围**，范围外看到的问题记进 `docs/review-backlog.md`，不要顺手改。
   - 补测试 → `pnpm check` + `pnpm build` 通过。
   - 独立审查（新上下文，按 `.agents/agents/vp-reviewer.md`），**最多 3 轮**，规则见 `AGENTS.md` 第 5 节。
   - 开 PR（中文描述）后，在**同一个分支**上把本文件队列里这一项改成 `✅ #PR号`，审查留下的低问题 / 范围外问题追加到 `docs/review-backlog.md` 对应节点下，推送。
   - 三平台 CI 全绿 → **自己 `gh pr merge --squash`**（维护者 2026-12-03 授权，见 `AGENTS.md` 第 3 节）。
4. 合并后**回到第 2 步**接着领下一项，不用等维护者说话。上下文已经很长（pi：超过约 20 万 token）就先结束会话，让维护者开新会话再说「继续开发」。
5. **停下来的时候**（节点做完 / 卡住 / 需要维护者）：按 `AGENTS.md` 第 2 节的格式回复，写清：做完了哪些项（PR 号）、卡住的项和原因、下一步。
   节点做完时提示维护者：「节点 Nx 已完成，可以叫 Claude 总审；也可以直接说继续开发进入下一个节点」。

**卡住怎么办**：第 3 轮审查后仍有「高」问题 → 不合并；PR 改成草稿（`gh pr ready --undo`），队列里标 `🟥 卡住：<一句话原因> #PR号`（这个改动单独开一个 `docs/` 小 PR 合并），然后跳到下一项（如果下一项依赖它，就停下）。只剩「中 / 低」→ 记进 `docs/review-backlog.md` 后照常合并。

**能不能多个 agent 同时干**：可以，但只能做**不同节点**的项（例如一个做 N1，一个做 N3）。**N2 的项全都改 `export/`，同一时间只能一个 agent 做。** `N4-3` 应先合并再开 N5；N5 中 `N5-2` 与 `N5-3` 都改 `export/` 与 `plan/`，需串行。

**模型**：标〔强〕的项涉及防失联、密钥、安装链路，只交给最强的模型（Antigravity 里选最强的那个）；pi + MiniMax Flash 只领〔普通〕项，轮到〔强〕项就跳过找下一个〔普通〕项。

## 1. 现在的状态

- 核心功能（M1–M3）、真机测试第 1、2 轮、第 1 批「密钥不再丢 + 交付包」（#35–#39）、第 4 批（#41、#43）以及节点 N1–N4（#46–#63）均已合并。
- 统帅已完成 N3 / N4 总审并编写 N5 / N6 规格（见 `docs/specs/n5-n6.md`）：总审发现 2 个高危缺陷与 4 个中危缺陷，已排为 **`N4-3`**（真机试订阅与进入 N5 前必须先修）。
- 维护者正在**重装电脑、找回 VPS 登录**，**开发期间不做真机部署**；真机测试等节点做完由维护者统一跑。

## 2. 任务队列（按节点，从上往下做）

图例：⬜ 未开始　✅ 已合并　🟥 卡住　⏸ 停下点　〔强〕/〔普通〕见第 0 节「模型」。

### 节点 N1：可靠性收尾（剧本；失败了也不能弄坏在用的机器）

- ✅ #46 **N1-1**〔普通〕计划 4.3 落地放行规则先校验后替换。`playbooks/schemes/relay-landing/steps/landing-allow-relay.sh` 的 `step_apply`：规则先写临时文件（同目录 `mktemp`）→ `nft -c -f 临时文件` → 通过后 `mv` 替换 → 再写 unit / restart；校验失败时旧规则文件、旧服务原样不动。
  范围：只改这一步的替换顺序；**不要**照搬 4.1 的备份目录 / trap 恢复机制；“中转用域名时由 daemon 复查 IP”这半句不做（记 backlog）。
  测试：shell 测试断言“校验失败 → 旧文件内容不变、没有 restart”。剧本版本号按 `docs/playbook-spec.md` 递增。
- ✅ #47 **N1-2**〔强〕计划 4.4 防火墙放行的 SSH 端口不能默认 22。两处都在“拿不到就当 22”：`playbooks/common/probe/system.sh:76`（`${sshd_port:-${IN_SSH_PORT:-22}}`，而且只取 `sshd -T` 的第一个 port）和 `playbooks/common/firewall/enable.sh` 的 `fw__ports`（`${FACT_SSH_PORT:-22}`）。改成：放行前用 `sshd -T` 读出**全部** `port` 行全都放行（再加上 `FACT_SSH_PORT`）；一个都拿不到 → `vp_fail` 拒绝开防火墙。新错误码写进该模块的 README / AGENT.md 错误码表（参照 `E_FW_RULE_MISSING` 的写法）。
  范围：只改端口来源；不改回滚机制（那是 N1-3）。测试：事实缺失 + `sshd -T` 有一个 / 多个 / 没有端口几种路径。
- ✅ #48 **N1-3**〔强〕计划 4.5 回滚定时器重启后不丢。`playbooks/lib/common.sh` 的 `vp_schedule_rollback` 现在用 `systemd-run`（临时 unit，VPS 重启就没了）。改成持久 unit：回滚命令用 `printf '%q '` 写进 root 专用脚本文件（例如 `/var/lib/vps-pilot/rollback/<name>.sh`，0700），`/etc/systemd/system/` 下写 `.service`（`ExecStart=/bin/bash 那个脚本`，**不要把命令拼进 Exec 行**——4.2 就栽在 systemd 转义上）和 `.timer`（`OnCalendar=<绝对时间>` + `Persistent=true` + `AccuracySec=1s`，重启后错过的也会马上执行），`daemon-reload` + `enable --now`。`vp_cancel_rollback` 停掉、disable、删 unit 和脚本、`daemon-reload`；`vp_rollback_pending` 跟着改。
  范围：函数名和参数不变，调用方不改；reset 里清理残留回滚 unit 要补上（只加这一条）。测试：生成的 unit 文本、脚本里的命令能被 `bash -n` 解析、取消后文件都删了。
- ✅ #49 **N1-4**〔强〕计划 4.7 版本锁补 sha256。先读 `playbooks/schemes/single-3xui/steps/install-3xui.sh` 和固定版本的 3x-ui `install.sh`，确认面板包从哪下载、Xray 内核是不是包在面板包里。方案：由我们自己按 `versions.lock.yaml` 里的固定地址下载面板包（amd64 / arm64 各一个 sha256），校验通过后再交给安装脚本（或照它的步骤本地安装）；sha256 在开发机上下载算出来写进锁文件。方案先写在 PR 描述里。
  范围：只管 3x-ui 面板包和 Xray；不升级版本。PR 里写明“需要真机验证安装”。
- ✅ #50 **N1-5**〔普通〕计划 4.9 时区探测改 HTTPS（`playbooks/common/init/timezone.sh:19`），失败时照旧跳过。
- ⏸ **节点 N1 结束**：停下，告诉维护者可以叫 Claude 总审 N1。

### 节点 N2：客户端导出（全部改 `export/`，**只能一个 agent 串行做**）

- ✅ #51 **N2-1**〔强〕计划 2.1 sing-box 完整配置（tun + mixed 入站、和 Mihomo v3 等价的 DNS 分流、route 规则集、手动选择组），配置头注明最低版本。单测断言结构；本机有 sing-box 时跑一次 `sing-box check` 把结果写进 PR（测试本身不依赖它）。
- ✅ #52 **N2-2**〔普通〕计划 2.4 CDN 端口前后矛盾：真机已证实客户端连的是 `cdnPort`（例如 2087），把总览、注释、`plan/entries.ts` 里“连 443”的说法统一成 `cdnPort`。
- ✅ #53 **N2-3**〔普通〕计划 2.5 CDN 入口补 `client-fingerprint: chrome`（Mihomo）和 `fp=chrome`（分享链接），单测断言。
- ✅ #54 **N2-4**〔普通〕计划 2.7 出口没有入口时不生成空组；输出文件名改得好认；输出目录加 README（改名要兼容 `show --export` 和交付包里的引用）。
- ✅ #55 **N2-5**〔普通〕计划 2.6 按用途分组（AI、流媒体、Telegram 各自选出口，默认跟随 PROXY），Mihomo 和 sing-box 两边都做。
- ✅ #56 **N2-6**〔普通〕计划 2.2 小火箭 `.conf`（节点 + 国内白名单分流 + DNS）；`docs/guides/client-setup.md` 加 Stash / Loon / Quantumult X / Surge 支持情况表和 v2rayN / v2rayNG 导入指引。
- ✅ #57 **N2-7**〔普通〕计划 2.3 客户端兼容说明（XHTTP、Hysteria2 pinSHA256、X25519MLKEM768 各从哪个客户端版本起支持），写进配置文件头和文档（界面部分留给 N3）。
- ✅ #58 **N2-8**〔普通〕计划 2.8 + 2.9：单独的 CI 工作流检查固定 commit 下 4 个 `.mrs` 返回 200（不放进 `pnpm check`，它不能依赖外网）；可选广告拦截规则集；更新完美清单第 11 节过时的 DNS 描述。
- ⏸ **节点 N2 结束**：停下，告诉维护者可以叫 Claude 总审 N2，并请他用 Clash Verge / sing-box / 小火箭实测导入。

### 节点 N3：网页界面与巡检

- ✅ #59 **N3-1**〔普通〕计划 1.5 网页界面「服务器信息」页（每台机器的 IP、SSH 端口、开放端口及用途、主机指纹、面板访问方式；全部下载 zip；**私钥下载要二次确认**；接口沿用现有 Token + cookie 鉴权，不新开免登录接口）。界面里加 N2-7 的兼容说明。
- ✅ #60 **N3-2**〔普通〕计划 4.6 短期部分：Reality 巡检的结论改成“端口 + TLS 可达”，不再说“节点可用”（`packages/core/src/daemon/inspect.ts`、client-probe）。真实 Reality 握手是长期项，记 backlog。
- ✅ #61 **N3-3**〔普通〕计划 4.8：daemon 安装时 CLI 路径在临时目录（dlx）要提醒；`referenceHosts` 加命令行入口；配置文件损坏给出提示；顺手把 `update-check` 的帮助文字改准确。
- ✅ #62 **N3-4**〔普通〕界面里 `state.json` 损坏的计划给出提示，并加“还原”入口（调用和 CLI `reset` 相同的逻辑，要二次确认）。
- ⏸ **节点 N3 结束**：停下，告诉维护者可以叫 Claude 总审 N3。

### 节点 N4：订阅（依赖 N2 完成）

- ✅ #63 **N4-1**〔强〕计划 3.1：从 `feat/cf-subscription` 切新分支 `feat/n4-1-subscription`（**不要动** `~/workspace/wps_proxy-cf-sub` 那个 worktree，自己另开 worktree），变基到最新 main，解决冲突；订阅内容改用最新模板（Mihomo v3 + N2-1 的完整 sing-box）。
- ✅ #63 **N4-2**〔强〕计划 3.2：独立审查（最多 3 轮）→ 开 PR → 合并。不要真的部署 Cloudflare Worker。
- ⬜ **N4-3**〔强〕N3 / N4 总审高/中问题修复（详见 `docs/specs/n5-n6.md` 第 0 节）：Cloudflare `ensureWorkerCustomDomain` 改 `PUT`（同步改 `fake-cloudflare` 与测试）、订阅目标键迁移同步更新 KV `tok:*` 且先写新键再删旧键、`sub status --logs` 输出设备日志与泄露告警、Web 部署后自动同步订阅、服务器信息 SSH 端口标注修正与 `hostView.expiresAt` 透出，并顺手清理 `state.ts` 409 / `entries.json` 排除 / `PERMISSION.dns` / `existing.accountId` / `explicitFormat` 校验。
- ⏸ **节点 N4 结束**：停下，请维护者真机试订阅（计划 3.3），并确认是否继续进入 N5。

### 节点 N5：完美清单剩余项（规格见 `docs/specs/n5-n6.md` 第 1 节）

- ⬜ **N5-1**〔强〕出口 TCP 窗口缩放（`common/exit-fingerprint` v1.1.0：`wscale=8`，`/etc/sysctl.d/95-vps-pilot-exit.conf` + 清理旧 `90-` + `reset.sh` 还原 4 个 sysctl 键）。
- ⬜ **N5-2**〔强〕Hysteria2 端口跳跃（`features.hy2PortHopping`、nft 表 `inet vps_pilot_hy2_hop`、中转直连转发段、ufw 端口段、三客户端导出）。
- ⬜ **N5-3**〔强〕IPv6 入口（`features.ipv6`、probe `public_ipv6`、落地防拦截放行、双栈导出与 daemon 防误报；⚠️ 开工前确认维护者已同意微调 D50）。
- ⬜ **N5-4a**〔强〕节点与面板凭据轮换（`vps-pilot rotate`、`add-inbound.sh` check 补字段比对、`panel-lockdown.sh` 强制重置开关、失败回滚 vault、交付包与订阅自动同步）。
- ⬜ **N5-4b**〔强〕SSH 密钥轮换（`vps-pilot host rotate-key`、6 步防失联流程：追加新公钥 → 新连接验通 → 写库校验 → 精确删旧公钥 → 复核）。
- ⬜ **N5-5**〔普通〕流量额度记录与提醒（`host set-traffic` / `host traffic`、纯本地 daemon 周期提醒、订阅 `Subscription-Userinfo`、Web 主机页展示与编辑）。
- ⏸ **节点 N5 结束**：停下，告诉维护者可以叫统帅总审 N5。

### 节点 N6：运维与开源发布（规格见 `docs/specs/n5-n6.md` 第 2 节）

- ⬜ **N6-1**〔强〕换 IP 一键恢复（`vps-pilot host set-address`：先指纹确认 → 更新主机/`ssh_config`/facts → 联动 CDN DNS / `relay-forward` / `landing-allow-relay` → 重新导出与同步订阅）。
- ⬜ **N6-2**〔普通〕被墙处置引导与一键补开 CDN（daemon 结构化处置建议、`vps-pilot plan enable-cdn`、Web 首页巡检告警展示）。
- ⬜ **N6-3**〔强〕组件版本安全升级与自动回滚（`install-3xui.sh` 升级前备份二进制与 `/etc/x-ui/x-ui.db`、失败自动回滚、`vps-pilot upgrade`）。
- ⬜ **N6-4**〔强〕npm 打包修复与发版冒烟（`playbooks/` 与 `knowledge/` 随包发布、`APP_VERSION` 读 `package.json`、`scripts/verify-pack.mjs` 接入 CI；⚠️ 需先确认 D11 / D12）。
- ⬜ **N6-5**〔普通〕开源治理、双语文档与发布工作流（`LICENSE`/`SECURITY.md`/`CHANGELOG.md`/`README.en.md`、gitleaks 与双仓同步/发版 workflow；⚠️ 需先确认 D11 / D12 / D45 / D57）。
- ⏸ **节点 N6 结束**：停下，告诉维护者总审 N6 并准备首个公开版本。

## 3. 维护者那边（agent 不用管，知道就行）

- 重装电脑 → 装 Node >= 22.19 + pnpm → 克隆仓库 `pnpm install && pnpm build`。
- 三台 VPS 用服务商控制台加新公钥或重装；换掉聊天里出现过的 Cloudflare Token / DNSHE Key / VPS root 密码。
- 之后：`vps-pilot host add` → 部署 → 交付包在 `~/vps-pilot/<计划名>/`；做一次 `vps-pilot backup 备份.json`。
- 真机测试（计划第 5 批）在节点做完后统一跑，反馈格式见 `docs/test-feedback.md`。

## 4. 环境备忘

- 真机测试数据目录：`~/vps-pilot-test1`（`VPS_PILOT_HOME`），里面有 SSH 私钥，**别删**。
- 凭据与域名信息：`~/.config/vps-pilot-secrets/`，仅本机 700/600，**不要读出来贴进聊天或日志**。
- 本机已装 mihomo v1.19.34 与 sing-box v1.14.7（`~/mihomo-test/`），可用于 `sing-box check` / `mihomo -t`。

## 5. 不要做

- 不要做真机部署、不要登录 VPS、不要部署 Cloudflare Worker、不要动维护者的 Cloudflare 账号设置。
- 不要做队列以外的新功能，不要改设计决策（D1…）；确实需要新决策时在 PR 里说明，由统帅总审时定。
- 不要删分支 / worktree / 文件（自己刚建的临时文件除外）。
- 修审查问题时不要扩大范围：只改审查点名的地方。
