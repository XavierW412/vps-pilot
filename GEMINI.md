# vps-pilot（Antigravity 入口）

**先读根目录 `AGENTS.md`**：它是所有 agent 共用的唯一规则来源（交流方式、Git 与合并、质量门禁、开发流程、核心原则、踩过的坑），本文件与它冲突时以它为准。
**再读 `docs/handoffs/next-agent-brief.md`**：当前阶段要做的事（统帅指令）。

## Antigravity 专用

- 多子代理编排按 `.agents/skills/vp-orchestrator/SKILL.md`；子代理定义在 `.agents/agents/`（vp-implementer、vp-playbook-writer、vp-reviewer、vp-checker、vp-scout）。会话里首次使用前先用 `define_subagent` 按这些文件注册。
- 维护者说「继续开发」：按 `docs/handoffs/next-agent-brief.md` 第 0 节领队列里的下一项，做完合并后接着领，直到节点结束（⏸）再停下汇报。
- “独立审查”一律用新上下文的 `vp-reviewer`，只读；**最多 3 轮**、只审本项范围，规则见 `AGENTS.md` 第 5 节（不再“审到可以合并为止”）。
- 非交互 shell 先加载环境：

  ```bash
  export PATH="$HOME/.local/share/pnpm/bin:$HOME/.local/bin:$PATH"
  eval "$(fnm env --shell bash 2>/dev/null || ~/.local/share/fnm/fnm env --shell bash 2>/dev/null || true)"
  ```
- 不要修改 `.claude/worktrees/` 下的任何文件，也不要强制移动它们检出的分支；需要接力时从目标提交切新分支。
- 子代理只实现和自查，不执行 `git commit` / `git push`；由主会话提交、开 PR。
