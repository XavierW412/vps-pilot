# 待总审清单（review backlog）

**谁写**：干活的 agent。独立审查里的「低」问题、「范围外发现」、3 轮后还没修的「中」问题，都追加到第 4 节对应节点下面，不要为它们再开审查轮。
**谁读**：统帅（Claude）。每个节点做完，维护者说“总审 Nx”时，Claude 按第 1 节逐类过一遍该节点合并的全部 PR，再处理第 3、4 节的条目，修完开 PR。

条目格式：`- [ ] 〔高/中/低〕文件:行 —— 问题 —— 后果 —— 来源（PR 号 / 审查轮）`。总审处理完改成 `- [x] … → #PR 或“不修：原因”`。

## 1. 总审时逐类检查什么

1. **密钥与脱敏**：密码 / Token / 私钥 / 主密钥 / 排错模型 API Key 有没有可能进日志、模型上下文、命令行参数（`ps` 能看到）、界面事件、错题导出 / 上报；新增的密钥有没有登记进 `Redactor`；临时文件权限（0600 / Windows ACL）；用完是否删除。
2. **下载与供应链校验**：所有外部下载是否固定版本 + sha256（`playbooks/versions.lock.yaml`）；是否走 HTTPS；校验失败是否中止而不是继续。
3. **防失联**：改 SSH 端口 / 防火墙 / 关密码登录 / 改公钥配置前，是否先安排回滚 → 新连接确认 → 再取消回滚；拿不到关键事实（SSH 端口等）时是否拒绝执行而不是猜默认值；VPS 重启后回滚是否还在。
4. **失败恢复与幂等**：步骤重跑结果一致；中途失败 / Ctrl+C / SSH 断开后，已在用的机器还能用（旧规则、旧服务保留）；`|| true` 有没有吞掉真正的错误。
5. **verify 的真实性**：verify 是否真的检查了结果（表、服务、端口、文件内容），而不只是“命令跑过了”；会不会误报成功（例如“还原完成”“节点可用”）。
6. **网页界面与本地服务**：只监听 127.0.0.1；一次性 Token + cookie 鉴权覆盖所有接口（包括新加的下载接口）；常量时间比较；请求体大小限制；私钥下载有二次确认；没有 CORS 放开。
7. **跨平台**：生成别的平台路径时用 `path.posix` / `path.win32`；Windows / macOS 上的文件权限、进程、自启动。
8. **输入校验**：主机名、端口、域名、计划名等用户输入在拼进 shell / nft / systemd 文本前是否校验或转义（systemd `Exec=` 的转义规则和 shell 不一样）。
9. **测试质量**：测试真的断言了行为和失败分支；不依赖外网、不用固定睡眠、端口用 0；没有把文件写进仓库目录。
10. **文档一致**：README / AGENT.md 的错误码表、`docs/design.md` 决策、`docs/status.yaml` 和实际代码一致。

## 2. 总审时重点复查的已合并改动

- **#41（4.1 relay-forward）、#43（4.2 reset）**：由 pi + MiniMax Flash 实现并审查，各审了 5 轮，改动范围越审越大（4.2 顺带改了公钥 drop-in、sysctl 还原、fail2ban、relay-forward 的 ExecStop 转义、ufw 规则记录）。中间两次修复引入过回归（一次差点删掉唯一的登录方式，一次让 ExecStop 静默失效）。总审时按第 1 节的 3、4、5、8 类整体再看一遍 `playbooks/schemes/reset/steps/reset.sh` 和 `playbooks/schemes/relay-landing/steps/relay-forward.sh`。
- **#35–#39（第 1 批：主密钥、交付包、备份恢复、脱敏、先指纹再发密码）**：涉及密钥，按第 1 节第 1、7 类过一遍；Windows 上 `master.key` 的 ACL 和交付包私钥权限还没在 Windows 真机验证过。

## 3. 已知遗留问题（开节点队列之前就有的）

- [ ] 〔低〕`playbooks/schemes/reset/steps/reset.sh:170-181` —— 基线文件存在但没有 `tcp_timestamps` 这一行时按默认 1 比较 —— verify 误报“当前 0，基线 1” —— #43 第 5 轮审查
- [ ] 〔低〕`playbooks/schemes/relay-landing/steps/relay-forward.sh` —— `.bak.<时间戳>.<pid>` 备份目录只能手动清理（README 已写明） —— 长期堆积 —— #41 第 4 轮审查
- [ ] 〔中〕`playbooks/schemes/relay-landing/steps/landing-allow-relay.sh` —— 中转机地址是域名时，IP 变了没人复查放行规则 —— 中转换 IP 后落地拒绝连接 —— 计划 4.3 后半句（N1-1 不做）
- [ ] 〔中〕`packages/core/src/daemon/inspect.ts` —— Reality 巡检只做普通 TLS 握手 —— 公钥错了也报可达；N3-2 只改措辞，真实 Reality 握手留到这里 —— 计划 4.6 长期
- [ ] 〔低〕`packages/core/src/secrets/master-key.test.ts`「旧版本只把主密钥放在钥匙串里」—— 测试没清掉外部的 `VPS_PILOT_NO_KEYRING` —— 按 AGENTS.md 第 4 节设了 `VPS_PILOT_NO_KEYRING=1` 再跑 `pnpm check` 就失败（不设则通过） —— 统帅 2026-12-03 实测
- [ ] 〔低〕上报服务端没部署，`APP_TELEMETRY_ENDPOINT` 为空，上报默认关 —— 是否部署由维护者决定 —— 旧交接说明

## 4. 各节点追加区（agent 往这里写）

### N1 可靠性收尾

- [ ] 〔低〕`playbooks/schemes/relay-landing/steps/landing-allow-relay.sh:171-178` —— 写入或 `nft -c` 校验期间收到 `SIGINT`/`SIGTERM` 中断可能残留 `.landing-allow.nft.*` 临时文件 —— 仅目录多出一个隐藏临时文件（不影响规则加载） —— #46 第 1 轮审查
- [ ] 〔低〕`playbooks/common/security/fail2ban.sh:12` —— `${FACT_SSH_PORT:-22}` 仍默认 22 且未覆盖多 SSH 端口 `ssh_ports` —— 多端口或探测失败时 fail2ban 保护端口不准确（范围外发现） —— #47 第 1 轮审查
- [ ] 〔低〕`packages/core/src/plan/conflicts.ts:95` —— 仅比对单值 `f.ssh_port` 未检查 `f.ssh_ports` —— 多 SSH 端口主机在 `inv_tcp_owners` 为 `?` 时无法识别其余端口为 sshd 自身（范围外发现） —— #47 第 1 轮审查
- [ ] 〔低〕`playbooks/common/ssh-port/drop-old-port.sh:148` —— 改端口后只更新了 `ssh_port` 未同步更新 `ssh_ports` —— 后续依赖 `FACT_SSH_PORTS` 的步骤可能拿到旧值（范围外发现） —— #47 第 1 轮审查
- [ ] 〔低〕`playbooks/common/ssh-port/drop-old-port.sh:7`、`playbooks/lib/os/apt.sh:435` —— 既有注释仍写着 `systemd-run 里不能调用本文件的函数` —— 仅注释措辞过时（范围外发现） —— #48 第 1 轮审查
- [ ] 〔低〕`playbooks/schemes/single-3xui/steps/install-3xui.sh:99-140` —— `mv "$extracted" "$XUI_DIR"` 后未立即清理 `$workdir` —— 后续 `systemctl` 失败时 `/tmp` 会残留约 25MB 临时目录 —— #49 第 1 轮审查
- [ ] 〔低〕`playbooks/schemes/single-3xui/steps/install-3xui.sh:104` —— `umask 077` 下 `chmod +x` 使 `/usr/bin/x-ui` 为 `0700` 而非 `0755` —— 权限与常规 CLI 不一致（root 可执行不影响功能） —— #49 第 1 轮审查
- [ ] 〔低〕`packages/core/src/playbook/install-3xui.test.ts:208-227` —— 正常路径测试未显式断言 `$XUI_MARK` 覆写为时间戳、`step_check` 返回 0、`systemctl.log` 顺序及 `FACT_ARCH` 为空回退分支 —— 覆盖可再补强 —— #49 第 1 轮审查
- [ ] 〔低〕`docs/design.md:24`（D15）、`playbooks/README.md:23,55` —— 仍描述“用官方安装脚本 `install.sh` 校验 sha256” —— 文档/决策描述需总审决定是否更新为压缩包本地安装（范围外发现） —— #49 第 1 轮审查
- [ ] 〔低〕`playbooks/schemes/single-3xui/steps/panel-lockdown.sh:5-6,74-79` —— 仍保留轮换 `install.sh` 的 `"install"` API Token 的注释与调用 —— 已无 `install.sh` 输出该 Token，静默执行仅略过时（范围外发现） —— #49 第 1 轮审查
- [ ] 〔低〕`packages/core/src/playbook/timezone.test.ts:13` —— `mkdtempSync` 创建的临时目录未在 `afterAll` 清理 —— 多次运行会残留临时目录 —— #50 第 1 轮审查

### N2 客户端导出

- [ ] 〔低〕`packages/core/src/export/client.ts:572` —— `sing-box.json` 头部使用 JSONC `//` 注释 —— 部分先用标准 `JSON.parse` 预解析的第三方 GUI 可能报语法错，需在 `client-setup.md` 提示删去开头注释行 —— #51 第 1 轮审查
- [ ] 〔低〕`packages/core/src/schemes/single-3xui.ts:424-426,504-506` —— 重跑导出若全部入口变为无 `singBox` 入口时未清理旧 `sing-box.json` —— 仅异常重跑场景残留旧文件 —— #51 第 1 轮审查
- [ ] 〔低〕`packages/core/src/delivery/bundle.test.ts:114,117` —— 既有 2 条 Biome `noNonNullAssertion` 警告（范围外发现） —— #51 第 1 轮审查
- [ ] 〔低〕`packages/core/src/schemes/single-3xui.ts:432` —— `exportMulti` 生成 `sing-box-outbound.json` 时未像单出口路径统一为 `entries[0]?.name`（范围外发现，后续 N2-4 将移除碎片文件） —— #51 第 1 轮审查
- [ ] 〔低〕`packages/core/src/schemes/single-3xui.ts:290` —— `single-3xui.test.ts` 尚未补充 `cdnNodeFor` 透传 `ctx.state.inputs.fingerprint` 的显式断言 —— 测试覆盖可再补强 —— #53 第 1 轮审查
- [ ] 〔低〕`packages/cli/src/commands/deploy.ts:141-152` —— `printOutputs` 在 `sing-box.json` 不存在时直接输出 `legacySingBox` 未检查文件是否存在 —— 纯 CDN 目录若无 sing-box 文件会打印不存在路径 —— #54 第 1 轮审查
- [ ] 〔低〕`packages/core/src/export/client.ts:644` —— `renderOutputsReadme` 用 `x.backup` 合并判断“备用/慢速，sing-box 不支持” —— 若未来有支持 sing-box 的备用入口需拆开判断 —— #54 第 1 轮审查
- [ ] 〔低〕`packages/cli/src/commands/deploy.ts:124` —— `printOutputs --json` 缺 `entries.json` 时只检查 `share-link.txt` 未检查 `share-links.txt` —— 仅含 `share-links.txt` 的目录会报“还没有导出” —— #54 第 1 轮审查
- [ ] 〔低〕`packages/core/src/export/client.ts:235-241` —— `RULE_SETS` 上方 JSDoc 注释未同步补充 `streaming_domain` 与 `telegram_domain` —— 仅注释不完整 —— #55 第 1 轮审查
- [ ] 〔低〕`packages/core/src/export/client.test.ts:411-426` —— `renderOutputsReadme` 与 `bundle.test.ts` 尚未补充断言 `shadowrocket.conf` 的说明行 —— 测试覆盖可再补强 —— #56 第 1 轮审查
- [ ] 〔低〕`packages/core/src/export/compat.ts:68` —— `compatNotesFor(exits, 'mihomo')` 的 Reality 提示末尾仍带有 `sing-box` 版本说明 —— 在 Mihomo 文件头略冗余 —— #57 第 1 轮审查
- [ ] 〔低〕`packages/core/src/export/compat.ts:14-36,56-120` —— `CLIENT_COMPAT_MATRIX` 与 `compatNotesFor` 的部分版本号各自硬编码，未共享常量 —— 后续升级版本号需同时改两处 —— #57 第 1 轮审查
- [ ] 〔低〕`packages/core/src/export/client.test.ts:411-426`、`compat.test.ts:52-74` —— `renderOutputsReadme` 缺 `## 客户端最低版本要求` 断言，`compat.test.ts` 缺空数组与单特性 Hysteria2/CDN 分支 —— 覆盖可再补强 —— #57 第 1 轮审查
- [ ] 〔低〕`scripts/check-client-rules.mjs:41-53` —— `fetchImpl` 未设超时、`405` 回退 `GET` 后未释放响应流，且第 1 次抛错后第 2 次非 200 仍会携带第 1 次 `lastError` —— CDN 挂起或异常重试时不够健壮 —— #58 第 1 轮审查
- [ ] 〔低〕`packages/core/src/export/check-rules-script.test.ts:15-28` —— 尚未补充 `fetchImpl` 抛出网络异常与第 1 次失败第 2 次重试成功的单测分支 —— 覆盖可再补强 —— #58 第 1 轮审查
- [ ] 〔低〕`docs/specs/perfection-checklist.md:187` —— 仍保留历史段落“rule-providers 设置 proxy: PROXY”，与前文已实现的 `proxy: 'DIRECT'` 经 jsDelivr 直连下载表述重复（范围外发现） —— #58 第 1 轮审查

### N3 网页界面与巡检

- [x] 〔低〕`packages/cli/src/delivery.ts:261-269` —— `buildServerInfoZip` 遍历 `outputsDir` 未排除内部文件 `entries.json` —— 下载的 ZIP 中 `客户端配置/` 会多出内部索引文件 —— #59 第 1 轮审查 → #65
- [x] 〔低〕`packages/cli/src/web/routes/state.ts:223` —— `POST /api/plans/:name/server-info/key/:hostId` 直接调用 `layoutFor(plan)` 未包 `try/catch` 转 `409 E_PLAN_INVALID` —— 遇到损坏计划文件可能返回 500 —— #59 第 1 轮审查 → #65
- [x] 〔低〕`packages/core/src/delivery/bundle.ts:295-305` —— CLI 版 `buildDeliveryBundle` 同样未过滤 `outputsDir` 下的 `entries.json`（范围外发现） —— #59 第 1 轮审查 → #65
- [ ] 〔低〕`packages/core/src/schemes/single-3xui.ts:195,223` —— `single-3xui.test.ts` 尚未直接断言 `clientProbeDirect` 与 `client-probe` 的成功日志文案 —— 测试覆盖可再补强 —— #60 第 1 轮审查
- [ ] 〔低〕`packages/cli/src/commands/daemon.ts:222-227` —— `daemon uninstall` 在临时目录执行时也会打印 `isTempCliPath` 提醒安装路径的提示 —— 不影响卸载功能 —— #61 第 1 轮审查
- [x] 〔中〕`packages/cli/src/delivery.ts:152-157` —— `collectPlanDeliveryInfo` 将 `openPorts()` 返回的 SSH 端口一律标为“节点入站” —— 服务器信息页与下载 ZIP 的 `服务器信息.md` 误标 SSH 端口用途 —— 统帅总审 N3/N4（排入 N4-3） → #65
- [x] 〔中〕`packages/cli/src/web/routes/state.ts:33` —— `hostView(h)` 将 `expiresAt` 硬编码为 `null` 而未透出 `h.expiresAt ?? null` —— 界面接口始终拿不到主机到期时间 —— 统帅总审 N3/N4（排入 N4-3） → #65
- [ ] 〔低〕`packages/cli/src/web/routes/state.ts:225,254,272` —— `Content-Disposition` 缺少 RFC 5987 `filename*=UTF-8''` —— 中文计划名下载文件时部分浏览器显示百分号编码 —— 统帅总审 N3/N4
- [ ] 〔低〕`packages/cli/src/web/routes/state.ts:121` —— `PlanStore.list()` 静默跳过损坏的 `plans/*.yaml`，界面目前仅提示损坏的 `state.json` —— 损坏计划文件在首页静默消失 —— 统帅总审 N3/N4

### N4 订阅

- [x] 〔低〕`packages/core/src/subscription/worker.ts:177-194`（及 `SUBSCRIPTION_WORKER_SOURCE:378-395`） —— `explicitFormat` 仅判断 `?format=` 非空而未校验是否为已知格式 —— 传入未知 `?format=foo` 且 UA 为 `sing-box`、目标无 `singBox` 时会返回 404 而非回退 `links` —— #63 第 1 轮审查 → #65
- [x] 〔低〕`packages/core/src/subscription/service.ts:748-758` —— `publishSubscription` 迁移目标键时先删除 KV 旧键再写入新键 —— 写新键遇到网络失败时旧键已删（本地 `cfg` 未落盘，重跑 `sub push` 可恢复） —— #63 第 1 轮审查 → #65
- [x] 〔高〕`packages/core/src/cloudflare/client.ts:370-382` —— `ensureWorkerCustomDomain` 使用 `POST /accounts/{accountId}/workers/domains` 而 Cloudflare 官方 API 仅接受 `PUT` —— 实机 `vps-pilot sub init` 必报 HTTP 405 并在账号残留 Worker 与 KV —— 统帅总审 N3/N4（排入 N4-3） → #65
- [x] 〔高〕`packages/core/src/subscription/service.ts:748-799` —— `publishSubscription` 迁移目标键（`migratedKeys`）时未更新 Cloudflare KV 中的 `tok:${d.tokenHash}`（`worker.ts:162` 仍按旧 `tok.target` 查 KV） —— 已迁移设备永久返回 404「尚未推送节点配置」 —— 统帅总审 N3/N4（排入 N4-3） → #65
- [x] 〔中〕`packages/cli/src/commands/sub.ts:348-353` —— `vps-pilot sub status --logs`（未传 `--show-url` 时）因外层条件写成 `if (flags.showUrl && status.devices.length)` 而丢弃设备日志与泄露警告 —— 查看状态加 `--logs` 看不到访问记录和泄露告警 —— 统帅总审 N3/N4（排入 N4-3） → #65
- [x] 〔中〕`packages/cli/src/web/run-flow.ts:181-192` —— Web 界面部署成功后仅建交付包，未调用 `syncSubscriptionAfterDeploy` —— 从 Web 界面部署后订阅不会自动更新 —— 统帅总审 N3/N4（排入 N4-3） → #65
- [x] 〔低〕`packages/core/src/cloudflare/client.ts:424` —— `checkWorkerCustomDomain` 查询 DNS 记录失败时的权限提示传入 `PERMISSION.workersRoutes` 而非 `PERMISSION.dns` —— 403 权限提示不够精确 —— 统帅总审 N3/N4（排入 N4-3） → #65
- [x] 〔低〕`packages/core/src/subscription/service.ts:578` —— 旧 KV 复用未检查 `existing.accountId === accountId` —— 跨账号重初始化时若未触发前序校验可能混淆状态 —— 统帅总审 N3/N4（排入 N4-3） → #65
- [ ] 〔低〕`packages/cli/src/commands/sub.ts:276,341` —— `sub list --logs` / `sub status --logs` 缺订阅 Token 时静默跳过日志拉取未给出提示 —— 用户误以为没有访问记录 —— 统帅总审 N3/N4

### N5 完美清单剩余项

- [ ] 〔低〕`playbooks/schemes/reset/README.md:28`、`playbooks/schemes/single-3xui/README.md:289` —— 仍沿用旧版描述（仅写恢复 `tcp_timestamps` 及 `90-vps-pilot-exit.conf` 路径） —— 文档措辞滞后（不影响脚本执行） —— #66 第 1 轮审查
- [ ] 〔低〕`playbooks/schemes/single-3xui/steps/hy2-port-hopping.sh:91-105` —— `hy2_hop__cleanup` 删除并移除整个 `fw-inbound-udp-range` 文件，与 `relay-forward.sh` 共用时单独停用可能误删出口 ufw 记录 —— 多出口中转机同时开 `relayOwnNode` 且单独重跑停用本步骤时丢失出口范围记录（重跑完整流程会补回） —— #67 第 1 轮审查
- [ ] 〔低〕`playbooks/schemes/relay-landing/steps/relay-forward.sh:697-755` —— `step_verify` 未显式断言跳跃段 DNAT 规则与 ufw 放行（`step_check` 已检查） —— 仅 verify 断言不够细 —— #67 第 1 轮审查
- [ ] 〔低〕`playbooks/schemes/single-3xui/steps/hy2-port-hopping.sh:144-166`、`packages/core/src/wizard/tree.ts` —— 新增错误码尚未补进 `single-3xui` README，且多出口 `relayOwnNode=false` 时向导仍保留计划级 `hy2HopRange` 提问 —— 仅文档/向导小体验 —— #67 第 1 轮审查
- [ ] 〔低〕`playbooks/schemes/relay-landing/steps/landing-allow-relay.sh:92-105` —— `WITH_ALLOW_IPV6_PORTS` 在两份 `scheme.yaml` 里都没有传入，是死代码 —— 实际无故障（直连模式整张限制表被撤掉、不导出 IPv6 入口时也不受影响），但会让维护者误以为管线已接上 —— #68 第 1 轮审查
- [ ] 〔低〕`packages/cli/src/commands/deploy.ts:183,281` —— 对所有 `backup` 入口都显示「（备用 / 慢速）」，IPv6 备用入口也被标成慢速，与 README 的「IPv6 备用入口」措辞不一致 —— 交付输出文案不准 —— #68 第 1 轮审查
- [ ] 〔低〕`packages/core/src/daemon/targets.ts` —— `KIND_LABELS` 里 IPv4 / IPv6 的 Reality 都叫 `Reality`，巡检告警里分不清是哪个入口 —— 排错时不易定位 —— #68 第 1 轮审查
- [ ] 〔低〕`packages/core/src/playbook/ipv6-entry.test.ts` —— 缺「开启 `features.ipv6` 但主机没有 `public_ipv6` 时只告警跳过」与「`targetsFromEntries` 解析方括号 IPv6 链接」的用例（实现本身看着是对的） —— 测试覆盖可再补强 —— #68 第 1 轮审查
- [ ] 〔低〕`packages/core/src/export/client.ts:327,336`、`packages/core/src/export/shadowrocket.ts:42` —— Mihomo / sing-box 配置里保留 `ipv6: false` —— Mihomo 在 `ipv6: false` 下是否仍会拨 IPv6 字面量的代理服务器本地无法验证，需列入真机验证清单 —— #68 第 1 轮审查
- [ ] 〔低〕`packages/core/src/schemes/relay-multi.test.ts:252-262` —— 「client-probe-direct 失败时只产生警告」用例先 `listen(0)` 再 `close` 取端口，该端口随即可能被并行测试占用 —— 并行跑全套测试时该用例偶发失败（2026-12-03 本地 `pnpm check` 出现过一次，重跑通过） —— 范围外发现（#68 实现方记录）
- [ ] 〔低〕`playbooks/schemes/single-3xui/steps/panel-lockdown.sh:70-82` —— 强制重置面板凭据时密码只能走 `x-ui setting` 的命令行参数（3x-ui v3.12.0 没有 stdin / 环境变量入口），同机其他用户 `ps` 能短暂看到 —— 与 `AGENTS.md` 第 6 节「密钥不进命令行参数」存在已知偏差；已在剧本 README 写明，需维护者确认是否接受（或等上游提供安全入口后改） —— #69 第 1 轮审查
- [ ] 〔低〕`packages/core/src/engine/orchestrator.ts:509` —— `deploy()` 把 `features` 写死为 `{cdn:false, relayOwnNode:false}`（既有兼容层设计） —— `vps-pilot rotate` 的主机名路径因此在没有计划文件时无法还原可选配置，已改为「检测到可选配置就明确报错」而不是静默导出；根治要改 `deploy()` 接受 features —— 范围外发现（#69 第 1 轮审查）
- [ ] 〔低〕`packages/cli/src/delivery.ts`（`buildBundleForState`）—— 交付包默认写到 `~/vps-pilot/`，测试若不设 `VPS_PILOT_DELIVERY_DIR` 会污染主目录 —— `rotate.test.ts` 已补上环境变量；2026-12-04 早先的测试运行在 `~/vps-pilot/h1-single-3xui` 留下了一个测试交付包目录，需要维护者确认后删除 —— 范围外发现（#69 第 1 轮审查）
- [ ] 〔低〕`playbooks/schemes/single-3xui/steps/add-inbound.sh:63-84` —— 新增的凭据比对依赖面板返回的 `realitySettings.privateKey` / `shortIds[0]` 与本地提交值完全一致 —— 若面板返回的形态与预期不同，重跑会被判成「不一致」而删掉重建入站（影响在用节点） —— 需要真机验证「首次部署后再 `deploy --resume`，入站不被删重建」 —— 范围外发现（#69 第 1 轮审查）
