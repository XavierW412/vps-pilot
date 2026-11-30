# Git 工作流规范

采用业界最常用的 **GitHub Flow + 语义化版本标签**：`main` 永远可用，所有改动都在短期分支上完成，
通过 Pull Request（PR）合并，CI 通过才能合并；发布时在 `main` 上打版本标签。

> 为什么不用 Git Flow（main / develop / release / hotfix 长期并存）：它适合“同时维护多个大版本”的软件。
> 本项目是单人主导、持续交付的 CLI，多一条长期 develop 分支只会增加合并成本。
> 确实需要给旧版本打补丁时，再临时开 `release/x.y` 分支（见第 4 节）。

## 1. 分支

| 分支                                  | 用途                                           | 生命周期             |
| ------------------------------------- | ---------------------------------------------- | -------------------- |
| `main`                                | 随时可发布；只能通过 PR 合并，CI 必须通过      | 长期                 |
| `feat/<范围>-<简述>`                  | 新功能，例如 `feat/m1-plan-engine`、`feat/hy2` | 合并后删除           |
| `fix/<简述>`                          | 修复问题，例如 `fix/firewall-disconnect`       | 合并后删除           |
| `playbook/<模块>-<简述>`              | 只改剧本，例如 `playbook/init-swap-sizing`     | 合并后删除           |
| `docs/<简述>`                         | 只改文档                                       | 合并后删除           |
| `refactor/`、`test/`、`chore/`、`ci/` | 重构、测试、杂项、CI                           | 合并后删除           |
| `release/<主>.<次>`                   | 仅在需要给旧版本打补丁时开                     | 该版本停止维护后删除 |

规则：

- 一个分支只做一件事；一个里程碑太大时拆成多个分支 / PR（例如 M1 拆成 plan 模型、多机引擎、SSH 安全、向导）。
- 分支名用小写字母、数字和 `-`。
- 分支从最新的 `main` 拉出：`git switch main && git pull && git switch -c feat/xxx`。
- 分支落后 `main` 时用 `git rebase main` 更新（自己的分支可以改写历史；`main` 永远不改写）。

## 2. 提交信息（Conventional Commits）

```
<类型>(<范围>): <英文简述，祈使句，小写开头>

<可选：中文或英文的详细说明，为什么这样改>

<可选：引用，例如 Refs: incident 2026-11-30-1a2b3c4d>
```

| 类型       | 用于                                                                   |
| ---------- | ---------------------------------------------------------------------- |
| `feat`     | 新功能                                                                 |
| `fix`      | 修复                                                                   |
| `playbook` | 剧本行为变化（同时要升模块 / 方案版本号，见 playbook-spec.md 第 5 节） |
| `docs`     | 文档                                                                   |
| `refactor` | 不改变行为的重构                                                       |
| `test`     | 测试                                                                   |
| `chore`    | 依赖、构建、杂项                                                       |
| `ci`       | CI 配置                                                                |

范围用包名或剧本路径：`core`、`cli`、`common/init`、`single-3xui`、`relay-landing`。
不兼容的改动在类型后加 `!`，例如 `feat(core)!: replace deploy() with run(plan)`。

## 3. Pull Request

- PR 标题用 Conventional Commits 格式（合并时作为 squash 后的提交信息）。
- 必须：`pnpm check` 通过（CI 自动跑）；说明改了什么、为什么；涉及剧本时附上真机测试记录或说明尚未测试。
- 合并方式：**Squash and merge**（`main` 上一个 PR 一个提交，历史清晰）；合并后删除分支。
- 开发会话（Claude）只在分支上提交、开 PR，**不直接推送 `main`、不自行合并**，由维护者审阅后合并。

## 4. 版本与发布

- 版本号遵循语义化版本 `vMAJOR.MINOR.PATCH`；1.0 之前用 `0.x`，MINOR 可以包含不兼容改动。
- 发布：在 `main` 上打标签 `git tag -a v0.2.0 -m "v0.2.0"` 并推送，GitHub Release 写变更说明（按 feat / fix / playbook 分类）。
- 里程碑与版本对应：M1 → v0.2.0，M2 → v0.3.0，……，M6 → v1.0.0。
- 需要给旧版本打补丁：从标签开 `release/0.2`，修复后打 `v0.2.1`，并把同样的修复合并回 `main`。

## 5. 仓库设置

- 合并方式：只允许 Squash and merge；合并后自动删除分支（已设置）。
- `main` 分支保护：**目前没有开启**。GitHub 免费账号的私有仓库不支持规则集（需要 Pro 或公开仓库），
  在此之前靠约定保证：任何人（包括开发会话）都不直接推送 `main`。M6 公开仓库时开启：禁止删除、禁止强推、必须通过 PR、必须 CI 通过。

## 6. 不能提交的内容

- 本地数据目录（`~/.config/vps-pilot` 等）里的任何东西：主机、密钥库、日志、错题、导出的客户端配置；
- 服务器 IP、域名、Token、密码（测试记录里写主机名，不写 IP）；
- `node_modules/`、`dist/`（已在 `.gitignore` 里）。

提交前自查：`git diff --cached` 看一遍；有疑问就不提交。
