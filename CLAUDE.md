# vps-pilot（Claude Code 入口）

本项目的全部规则在根目录 `AGENTS.md`（所有 agent 共用，以它为准），当前阶段的任务在 `docs/handoffs/next-agent-brief.md`。

@AGENTS.md

## Claude Code 专用

- 子代理定义在 `.claude/agents/`（implementer、playbook-writer、reviewer、checker、scout），分工与省额度做法见 `docs/ai-workflow.md`。
- “独立审查”用 `reviewer` 子代理；实现交给 `implementer` / `playbook-writer`，主会话负责规划、整合、开 PR、更新状态文件。
- 子代理用 worktree 隔离时，不要动 Antigravity 的 worktree（`~/.gemini/antigravity/worktrees/`）。
