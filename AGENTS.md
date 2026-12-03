# vps-pilot：所有 AI 开发 agent 的统一规则

本文件是**唯一的规则来源**，适用于任何接手本项目的 agent（Claude Code、Antigravity、pi 等）。
`CLAUDE.md`、`GEMINI.md` 只是入口，内容以本文件为准；规则冲突时以本文件为准。

项目简介：用户选择方案、填写 VPS 信息，工具通过 SSH 按“剧本”自动完成代理节点搭建；
步骤失败时由内置 agent 排错，经验记入错题本，再由维护者吸收进剧本。开源项目（暂定名 vps-pilot）。

## 1. 开始工作前（按顺序读）

> **维护者说「继续开发」**：读完本文件后，按 `docs/handoffs/next-agent-brief.md` 第 0 节领队列里的下一项，做完、合并、再领下一项，直到节点结束（⏸）或卡住再停下汇报。

1. **`docs/handoffs/next-agent-brief.md`**：当前阶段要做什么、怎么做、不要做什么（“统帅指令”，含按节点排好的任务队列）。**先读这个。**
2. `docs/status.yaml`：机器可读的当前状态；`pnpm next` 打印下一步提示。
3. `docs/roadmap.md`：进度、待验证清单（真机测试按这里逐条做）。
4. `docs/design.md`：设计决策 D1…（不要违反；要改决策先问维护者）。
5. 最近的交接记录 `docs/handoffs/*.md`。
6. 按需：改剧本前读 `docs/playbook-spec.md`；改错题本 / 上报相关代码前读 `docs/incident-spec.md`；开发约定 `docs/conventions.md`；Git 规范 `docs/git-workflow.md`；界面接口契约 `docs/specs/ui-api.md`。

## 2. 和维护者交流

- 一律用**简体中文**；维护者不是专职开发，说结论和要他做的事，少讲实现细节。
- **每次回复结尾**附“下一步提示”（维护者会忘进度）：
  - 讨论需求时：两三行，写这次定了什么、还有什么没定。
  - 开发时：

    ```
    📍 当前：<里程碑> <阶段>（例如 M3 真机验证，2/4 项完成）
    ✅ 刚完成：<一句话>
    ⏭ 下一步：<一句话>
    🙋 需要你做：<没有就写“无”；有待合并的 PR 写出链接>
    💬 继续时说：<可以直接复制的一句话；推荐模型>
    ```

- 维护者在聊天里贴出的密码 / Token：**不要复述**，提醒他改掉；Cloudflare API Token 只在工具提示时由他在本机输入。

## 3. Git 与合并

- **绝不直接在 `main` 上提交。** 每项工作从最新 `origin/main` 开短分支：`feat/…`、`fix/…`、`playbook/…`、`docs/…`、`chore/…`。
- 提交信息用英文（Conventional Commits），末尾加本工具要求的署名行（如有）。
- 推送后开 PR（`gh pr create`），PR 描述用中文写：概要、审查情况、测试结果、需要真机验证的点。
- **合并前三道门**：① `pnpm check` 与 `pnpm build` 本地通过；② **独立审查**结论为“可以合并”（见第 5 节）；③ GitHub 三平台 CI（ubuntu / windows / macos）全绿。
- **谁来合并**：按 `docs/handoffs/next-agent-brief.md` 队列做的项，三道门都通过后 agent **自己** `gh pr merge --squash`（维护者 2026-12-03 授权；节点做完由统帅 Claude 总审兜底）。队列以外的 PR（改规则、改设计决策、临时需求）默认仍由维护者点合并，除非他在当轮明确说“你直接合并”。
- 不要 force push 到别人的分支；不要删除分支 / worktree / 文件，除非先列清单并得到维护者确认。
- 多个 agent 同时工作时：**不要修改别的 agent 的 worktree**（`.claude/worktrees/`、Antigravity 的 worktree 等），需要接力时从对方的提交切新分支。

## 4. 质量门禁与本地命令

```bash
pnpm install
pnpm check          # 类型检查 + CLI 冒烟 + Biome + 单元测试 + shellcheck，提交前必须通过（退出码 0）
pnpm build          # 编译 core / cli，并构建界面到 packages/cli/dist/ui
pnpm dev -- --help  # 用 tsx 直接运行 CLI 源码（core 需要先 pnpm build）
pnpm format         # 自动格式化
pnpm next           # 打印下一步提示
```

- 测试 / 冒烟一律隔离：`VPS_PILOT_HOME=$(mktemp -d)`、`VPS_PILOT_NO_KEYRING=1`。
- 非交互 shell 找不到 node / pnpm 时先执行：
  `export PATH="$HOME/.local/share/pnpm/bin:$HOME/.local/bin:$PATH"; eval "$(fnm env --shell bash)"`
- 包管理只用 pnpm（不要 npx、不要 npm install -g）。
- **不要读取、打印或复制** `~/.npmrc`、`~/.zshrc`、`~/.claude.json` 等可能含令牌的文件。
- 需要 root 的本机操作（sudo）先告诉维护者，由他自己执行。

## 5. 开发流程（规划 → 实现 → 检查 → 独立审查 → 修复 → PR）

1. **规划**：读规格，写清任务说明（目标、涉及文件、接口 / 错误码、验收标准、不要做什么）。
2. **实现**：补单元测试，测试要真正断言行为；不依赖外网、不用固定睡眠、端口用 0。
3. **检查**：`pnpm check`、`pnpm build`；关键测试连跑 3 次无偶发失败；`git status` 里没有测试产生的多余文件。
4. **独立审查**：必须由**没参与实现的新上下文**来审（新子代理或新会话），只读不改。
   审查标准见 `.agents/agents/vp-reviewer.md`（与 `.claude/agents/reviewer.md` 一致）：结论“可以合并 / 暂不能合并”，问题按高 / 中 / 低列出位置、后果、建议。
   - **最多 3 轮**（第 1 轮全面审；第 2、3 轮只核对上一轮的问题修好没有、修复本身有没有引入新问题，不重新全面审）。
   - **只审本项范围**：本项任务说明以外、或改动之前就存在的问题，审查者列为「范围外发现」，不影响结论；由实现方追加进 `docs/review-backlog.md`。
   - **修问题时不扩大范围**：只改审查点名的地方；一个修复需要动到本项范围以外，就记 backlog，不要修。
   - 结论规则：没有「高」、「中」都已修好或已记进 backlog → “可以合并”。低问题记 backlog 即可，不为它们再审一轮。
   - 第 3 轮后仍有「高」→ 不合并，按 `next-agent-brief.md` 第 0 节“卡住怎么办”处理。
5. **PR**：见第 3 节。队列里的项：在同一个分支上把 `next-agent-brief.md` 队列里该项改成 `✅ #PR号` 再合并（不要再为状态更新单独开 PR）；`docs/status.yaml` 与 `docs/roadmap.md` 在节点结束时更新一次。

各工具怎么落实“独立审查”：

| 工具                         | 角色定义                                                         | 独立审查的做法                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code                  | `.claude/agents/*.md`、`docs/ai-workflow.md`                     | 起 `reviewer` 子代理                                                                                                                        |
| Antigravity                  | `.agents/agents/*.md`、`.agents/skills/vp-orchestrator/SKILL.md` | 起 `vp-reviewer` 子代理                                                                                                                     |
| pi（或其他没有子代理的工具） | 同上，把对应 md 当作提示词                                       | 实现完提交到分支后，**另开一个新会话**，把 `.agents/agents/vp-reviewer.md` 的内容作为任务，让它审 `git diff origin/main...HEAD`；按结论修复 |

## 6. 核心原则（不要违反）

- **剧本主导，agent 兜底**：正常流程不调用模型；内置 agent 只在步骤失败时介入，不能修改剧本文件。
- **密钥绝不给模型、绝不进日志、绝不进命令行参数**：给 agent 的文本、日志、界面事件、错题导出 / 上报都要经过 `Redactor`；新增密钥要登记进 Redactor。
- **步骤必须幂等**，verify 必须真正检查结果。
- **可能失联的操作**（改 SSH 端口、防火墙等）：先安排自动回滚 → 用新 SSH 连接确认 → 再取消回滚。
- 外部组件**固定版本 + sha256**（`playbooks/versions.lock.yaml`）。
- 发行版相关命令只通过 `playbooks/lib/os/*.sh` 适配层调用。
- 目标是 **Windows / macOS / Linux 通用的 CLI**；不要依赖开发机（WSL）的特殊环境。
- 语言：标识符和提交信息用英文；注释、文档、CLI 输出、提示词用简体中文。

## 7. 踩过的坑（新 agent 最容易再犯的）

- **`docs/design.md` 决策表**：Biome 会对齐 Markdown 表格，新行比现有列宽时会**重排整张表**。新增决策只在表末加一行，写短一点；`pnpm format` 后 `git diff --stat -- docs/design.md` 应只多 1 行。
- **跨平台路径**：在一个平台上生成另一个平台的文件路径（systemd / launchd / Windows 任务）时，显式用 `path.posix` / `path.win32`，不要用默认 `path.join`——Windows CI 会因此失败。
- **cli 的测试通过 `@vps-pilot/core` 的 dist 引用 core**：改了 core 要先 `pnpm build` 再跑 cli 测试。
- **测试不要把文件写进仓库目录**（例如 Windows 风格路径在 Linux 上会变成当前目录下的相对路径）。
- 多个 PR 同时改 `docs/design.md`、根 `package.json`、`packages/cli/src/index.ts`、`packages/core/src/index.ts` 会冲突；后合并的分支先变基到最新 main 再解决，不要丢掉对方的改动。
- GitHub CI 只在 PR 上跑三平台；本地 Linux 通过不代表 Windows 通过。

## 8. 分工

开发 agent 只做开发和本地能做的测试（类型、单测、shellcheck、脚本语法）。**真实 VPS 测试由维护者执行**，
反馈格式见 `docs/test-feedback.md`；agent 根据他贴回的日志 / 报告定位问题、在分支上修复、开 PR。
