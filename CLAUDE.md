# vps-pilot（暂定名）

用户选择方案、填写 VPS 信息，工具通过 SSH 按“剧本”自动完成代理节点搭建；步骤失败时由 agent 排错，
修复经验记入错题本，再由维护者吸收进剧本。开源项目。

## 开始工作前必读

1. `docs/roadmap.md`：当前进度、待验证项、下一步。**会话结束前更新它。**
2. `docs/design.md`：设计与决策记录（D1…）。修改决策时同步更新这里。
3. 改剧本前读 `docs/playbook-spec.md`；改错题本相关代码前读 `docs/incident-spec.md`。
4. 开发约定见 `docs/conventions.md`。
5. Git：**不直接在 `main` 上提交**；每项工作开分支（`feat/…`、`fix/…`、`playbook/…`），完成后推送并开 PR，由维护者合并。规范见 `docs/git-workflow.md`。
6. 多模型分工的流程和子 agent 定义见 `docs/ai-workflow.md` 与 `.claude/agents/`。
7. 状态：`docs/status.yaml` 记录当前里程碑、进度、待合并 PR、维护者待办和“继续开发时说的话”。
   **会话中进度有变化时更新它**；`pnpm next` 会打印完整的下一步提示。

## 每次回复结尾的“下一步提示”（维护者要求，因为会忘记进度）

每次回复的最后附一个简短的提示块，内容按当前状态动态生成（来源：`docs/status.yaml` + 本次对话的进展）：

- **讨论需求时**：两三行即可——这次定了什么、还有什么没定。
- **开发时**：

  ```
  📍 当前：<里程碑> <阶段>（例如 M1 开发中，3/4 任务完成）
  ✅ 刚完成：<一句话>
  ⏭ 下一步：<一句话>
  🙋 需要你做：<没有就写“无”；有待合并的 PR 要写出链接>
  💬 继续时说：<可以直接复制的一句话；推荐模型>
  ```

## 常用命令

```bash
pnpm install
pnpm check          # 类型检查 + lint + 单元测试 + shellcheck，提交前必须通过
pnpm build          # 编译 core 和 cli
pnpm dev -- --help  # 用 tsx 直接运行 CLI 源码（core 需要先 pnpm build）
pnpm format         # 自动格式化
```

测试时用 `VPS_PILOT_HOME=<临时目录>` 隔离本地数据，`VPS_PILOT_NO_KEYRING=1` 不碰系统钥匙串。

## 核心原则（不要违反）

- **剧本主导，agent 兜底**：正常流程不调用模型；agent 只在步骤失败时介入，不能修改剧本文件。
- **密钥绝不给模型、绝不进日志**：所有给 agent 的文本、日志、错题都要经过 `Redactor`。
- **步骤必须幂等**，verify 必须真正检查结果。
- **可能失联的操作**必须先安排自动回滚，再用新 SSH 连接确认，再取消回滚。
- 外部组件**固定版本 + sha256**（`playbooks/versions.lock.yaml`）。
- 发行版相关命令只通过 `playbooks/lib/os/*.sh` 适配层调用。
- 目标平台是 Windows / macOS / Linux 通用的 CLI，不要依赖开发机（WSL）的特殊环境。

## 分工

开发会话只负责开发和本地可做的测试（类型、单测、shellcheck、脚本语法）。
真实 VPS 测试由维护者完成，反馈格式见 `docs/test-feedback.md`。

## 语言

标识符和提交信息用英文；注释、文档、CLI 输出、提示词用简体中文。
