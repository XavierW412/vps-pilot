# 多模型编排开发（D43）

目标：**结果达到 Opus 的水准，但大部分工作量交给更便宜的模型**。
做法和人类团队一样：架构师（Opus）把需求拆成规格清楚的任务，工程师（Sonnet）实现，助理（Haiku）查资料和跑检查，
最后架构师审查把关。质量靠三样东西保证：**清楚的规格、自动化测试、Opus 审查**，而不是靠全程用最贵的模型。

## 1. 角色与模型

| 角色             | 定义                                | 模型       | 做什么                                              | 不做什么             |
| ---------------- | ----------------------------------- | ---------- | --------------------------------------------------- | -------------------- |
| 编排者（主会话） | —                                   | `opusplan` | 读规格、拆任务、写验收标准、派发、整合、提交、开 PR | 不亲自写大量实现代码 |
| implementer      | `.claude/agents/implementer.md`     | Sonnet     | 按任务实现 TypeScript + 单元测试                    | 不改规格、不提交     |
| playbook-writer  | `.claude/agents/playbook-writer.md` | Sonnet     | 按任务写剧本 + README                               | 不提交               |
| reviewer         | `.claude/agents/reviewer.md`        | Opus       | 审查 diff：正确性、安全、规格符合度                 | 不改代码             |
| scout            | `.claude/agents/scout.md`           | Haiku      | 查代码 / 文档 / 日志 / 上游源码，给结论             | 不改代码             |
| checker          | `.claude/agents/checker.md`         | Haiku      | 跑 `pnpm check`、build、冒烟测试并汇总              | 不改代码             |

`opusplan`：主会话在“规划模式”下用 Opus 思考和拆分，退出规划模式执行时自动切到 Sonnet。
在 Claude Code 里用 `/model opusplan` 切换（Claude Code 桌面版在模型选择里选）。

## 2. 一个里程碑的标准流程

```
1. 规划（Opus，规划模式）
   读 roadmap / 规格 / 完美清单 → 拆成若干任务，每个任务写清：
   目标、涉及文件、接口签名、验收标准（要通过哪些测试 / 命令）、不要做什么
2. 侦察（Haiku scout，可并行）
   需要查上游接口、现有代码用法、日志时派 scout，拿结论回来补进任务说明
3. 实现（Sonnet implementer / playbook-writer）
   互不依赖的任务并行派发（各自用 git worktree 隔离）；有依赖的按顺序
4. 检查（Haiku checker）
   汇总 pnpm check 结果；失败 → 把错误交回给对应的 implementer 修
5. 审查（Opus reviewer）
   审整个分支的 diff；有高 / 中问题 → 交回 implementer 只修被点名的问题 → 复审（只核对上轮问题），最多 3 轮；
   低问题和范围外发现记进 docs/review-backlog.md（规则见 AGENTS.md 第 5 节）
6. 真机验证（编排者）
   在测试 VPS 上用 --no-agent 跑通；失败 → scout 读日志 → playbook-writer 修 → 重跑
7. 收尾（编排者）
   更新 roadmap / 测试记录 / 完美清单状态 → 提交 → 推送 → 开 PR
```

## 3. 写任务说明的模板（编排者 → 实现者）

```
目标：<一句话>
背景：<相关决策 Dxx、规格章节>
涉及文件：<路径列表；新文件写清楚放哪>
接口：<函数签名 / 类型 / 配置格式>
验收标准：
  - <具体测试用例或命令，例如“pnpm test 中 plan/validate.test.ts 覆盖 X、Y、Z 三种情况”>
  - pnpm check 通过
不要做：<明确排除的范围>
```

任务说明越具体，Sonnet 的结果越接近 Opus；含糊的任务说明是质量下降的主要原因。

## 4. 省额度的要点

- 规划和审查用 Opus（占总量小，决定质量）；实现用 Sonnet（占总量大）；查找、读日志、跑检查用 Haiku。
- 子 agent 有独立上下文，不会把大量文件内容和日志塞进主会话，主会话的上下文也更省。
- 大文件、长日志交给 scout 读，只把结论带回来。
- 一个分支只做一件事；里程碑拆成几个 PR，每个 PR 单独审查，返工范围小。
