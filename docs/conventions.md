# 开发约定

## 语言

- 代码标识符、包名、提交信息：**英文**。
- 代码注释、文档、CLI 输出、给 agent 的提示词：**简体中文**（主要维护者和用户是中文用户；以后再做 i18n）。

## 技术栈

| 项            | 选择                                                                          |
| ------------- | ----------------------------------------------------------------------------- |
| 运行时        | Node.js ≥ 22.19（pi 的要求），ESM                                             |
| 包管理        | pnpm workspace（`saveExact: true`，依赖版本全部锁定）                         |
| 语言          | TypeScript strict，`NodeNext` 模块解析（相对导入要写 `.js` 后缀）             |
| Lint / 格式化 | Biome（`pnpm lint` / `pnpm format`）                                          |
| 单元测试      | Vitest，测试文件放在源码旁边：`xxx.test.ts`                                   |
| Shell         | bash，shellcheck 检查（`pnpm lint:sh`）                                       |
| SSH           | ssh2（纯 JS，跨平台，不依赖系统 ssh）                                         |
| Agent         | pi（`@earendil-works/pi-ai` + `pi-agent-core`），通过 `AgentRuntime` 接口隔离 |

## 仓库结构

```
packages/core     编排器核心（可被 CLI、以后的桌面端复用）
  src/agent       agent 运行时接口、pi 实现、排错流程、命令安全检查
  src/engine      编排器、步骤执行、本地动作、Ui 接口
  src/playbook    剧本加载、模板、脚本拼接、输出解析
  src/schemes     方案专属的 TypeScript（钩子、本地动作）
  src/secrets     密钥库、脱敏
  src/ssh         SSH 客户端
  src/store       主机、部署状态、模型供应商（JSON 文件）
  src/incidents   错题本
  src/export      客户端配置导出
packages/cli      命令行界面
playbooks/        剧本（见 docs/playbook-spec.md）
knowledge/        平台知识与已整理的错题
docs/             设计、规范、路线图
```

## 必须遵守的安全规则

1. **密钥绝不给模型、绝不写日志**：给 agent 的文本、日志、错题都必须先经过 `Redactor.redact()`。
2. 新增密钥类数据时，一定要 `redactor.add()` 注册。
3. agent 的命令必须经过 `checkCommand()`；新增危险命令模式时补测试。
4. 本地文件一律 `0600` 权限写入（`writeJson` 已处理）。
5. 不在命令行参数里传递密钥（会出现在 `ps` 里）：远程脚本通过 stdin 传入。

## 分支、提交与发布

见 [docs/git-workflow.md](git-workflow.md)：GitHub Flow（`main` + 短期分支 + PR），Conventional Commits，
Squash 合并，语义化版本标签。`pnpm check` 全部通过才能合并。

## 测试分工

- 开发者（包括 Claude）：类型检查、单元测试、shellcheck、拼接后脚本的语法检查。
- 维护者：在真实 VPS 上测试，按 `docs/test-feedback.md` 的模板反馈。
