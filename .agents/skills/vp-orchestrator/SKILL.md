---
name: vp-orchestrator
description: >-
  vps-pilot 多子代理编排开发规范（对标 docs/ai-workflow.md D43）。在开发新功能、修改剧本、执行多期任务或审查合并前读取本技能，按“规划 → 侦察 → 实现 → 检查 → 独立盲审 → PR”流程调度子代理。
---

# vps-pilot 编排开发流程（Antigravity 版）

本技能将 `docs/ai-workflow.md`（D43）定义的团队协作标准映射到 Antigravity 原生子代理体系，确保与 Claude Code 产出完全一致的工程质量，同时根据 Antigravity 的工具与模型特性做出最优分工。

## 1. 角色与模型分工

| 角色 | 定义参考 | Antigravity 模型与工作区策略 | 职责 | 严禁事项 |
| --- | --- | --- | --- | --- |
| **编排者（主会话）** | `AGENTS.md` | 当前高阶推理模型（主工作区） | 读规格、拆任务、定义接口与验收标准、调度子代理、整合提交、开 PR、更新状态文档 | 不把大量源码/长日志塞进主上下文 |
| **`vp-implementer`** | `.agents/agents/vp-implementer.md` | `Model: "inherit"`, `Workspace: "share"`, 开启写权限 | 按任务说明实现 TypeScript 代码与 Vitest 单测，自跑 `pnpm check` | 不改规格、不擅自重构无关文件、不提交推送 |
| **`vp-playbook-writer`** | `.agents/agents/vp-playbook-writer.md` | `Model: "inherit"`, `Workspace: "share"`, 开启写权限 | 按 `docs/playbook-spec.md` 编写或修改剧本与模块 README，自跑 `pnpm lint:sh` 与 `pnpm test` | 不违反幂等/防失联/管道规范、不提交推送 |
| **`vp-reviewer`** | `.agents/agents/vp-reviewer.md` | `Model: "inherit"`, 只读无文件修改权限 | 独立上下文盲审 `git diff main...HEAD`：正确性、安全脱敏、剧本规范、决策符合度、测试有效性 | 严禁修改任何文件；未解决问题前不放行 |
| **`vp-scout`** | `.agents/agents/vp-scout.md` | `Model: "flash"`, 只读无文件修改权限 | 快速检索代码用法、上游接口、部署日志，返回简明结论与 `文件:行号` | 不整段粘贴大文件、不复述疑似密钥/IP |
| **`vp-checker`** | `.agents/agents/vp-checker.md` | `Model: "flash"`, 只读验证 | 运行 `pnpm check`、`pnpm build` 与隔离环境 CLI 冒烟测试并汇总报错 | 不修改任何文件 |

> **模型自判准则**：
> - 涉及跨平台边界（Windows/macOS/Linux）、安全脱敏（`Redactor`）、并发状态机、SSH/防火墙防失联或代码盲审时，一律使用 `Model: "inherit"`（高阶模型），不降级模型。
> - 纯信息检索（`vp-scout`）与固定命令回归检查（`vp-checker`）优先使用 `Model: "flash"` 降低延迟与上下文开销。
> - 会话首次调用前，若对应 `TypeName` 尚未在当前对话注册，先用 `define_subagent` 按 `.agents/agents/*.md` 注册后再 `invoke_subagent`。

## 2. 标准执行流水线

1. **规划（编排者）**：阅读 `docs/roadmap.md`、`docs/design.md` 及对应规格文件，拆分明确的任务说明。
2. **侦察（`vp-scout`，按需并行）**：查清现有接口签名、调用点或测试桩写法。
3. **实现（`vp-implementer` / `vp-playbook-writer`）**：互不依赖的任务用 `Workspace: "share"` 或独立 git worktree 并行执行（**切勿动 `.claude/worktrees/`**）。
4. **检查（`vp-checker`）**：验证 `pnpm check`、`pnpm build`、冒烟测试及关键单测连跑无偶发失败。
5. **独立盲审（`vp-reviewer`）**：在全新子代理上下文中审查整个分支 diff；若发现高/中危缺陷，交回 `vp-implementer` 只修被点名的问题后复审；**最多 3 轮**，复审只核对上轮问题与修复增量，低问题和范围外发现记进 `docs/review-backlog.md`（规则见 `AGENTS.md` 第 5 节）。
6. **提交、PR 与合并（编排者）**：按 Conventional Commits 提交到短期特性分支，推送并创建 PR 触发三平台 CI；在同一分支把 `next-agent-brief.md` 队列里该项改成 `✅ #PR号`；三道门都过后自己 `gh pr merge --squash`，再领下一项。节点结束时更新 `docs/status.yaml`、`docs/roadmap.md`。

## 3. 派发给子代理的任务模板

每次向子代理派发任务时，必须包含以下结构与 Shell 环境初始化指令：

```markdown
目标：<一句话目标>
工作目录 / 分支：<明确路径与 git 分支>
必读背景：<AGENTS.md、docs/conventions.md 及相关规格路径>
涉及文件：<修改与新增文件列表>
具体要求与接口：<逐条列明行为、边界条件、错误码>
验收标准：
  - 新增/更新对应 *.test.ts 单元测试并真正断言行为
  - 执行以下命令全部通过：
    export PATH="$HOME/.local/share/pnpm/bin:$HOME/.local/bin:$PATH"
    eval "$(fnm env --shell bash 2>/dev/null || ~/.local/share/fnm/fnm env --shell bash 2>/dev/null || true)"
    pnpm check && pnpm build
不要做：<明确排除范围；不执行 git commit / git push；不碰 .claude/worktrees/>
```
