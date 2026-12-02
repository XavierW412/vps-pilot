# @vps-pilot/server

维护者后台：Cloudflare Worker + D1。接收用户**主动开启上报后**上传的脱敏错题和运行摘要，
并提供公开的版本 / 公告清单（manifest）。只给 CLI 用，不开放 CORS。决策见 docs/design.md D57。

隐私边界：

- 不记录来源 IP（不读 `CF-Connecting-IP`、不写库、不打日志）；限流只按匿名 installId + 全局上限。
- 收到的文本再检查一次（IPv4 / IPv6 / 邮箱 / 24 位以上含字母和数字的长串），命中则 422 `E_SENSITIVE`
  拒绝整个请求，只返回字段路径。
- manifest 只用来提示，客户端从不据此自动更新。

## 部署

不把 wrangler 加成依赖，用 `pnpm dlx` 临时运行（在 `packages/server` 目录下）：

首次部署前，建议先用 `pnpm dlx wrangler dev` 在本地验证一次（Worker 入口是 `src/index.ts`，只有 default 导出；逻辑在 `src/handler.ts`）。

```bash
# 1. 创建 D1 数据库，把输出的 database_id 填进 wrangler.toml
pnpm dlx wrangler d1 create vps-pilot

# 2. 执行迁移（远程库加 --remote）
pnpm dlx wrangler d1 migrations apply vps-pilot --remote

# 3. 设置维护者令牌（secret，不要写进文件）
pnpm dlx wrangler secret put ADMIN_TOKEN

# 4. 部署
pnpm dlx wrangler deploy
```

部署后把地址告诉用户：`vps-pilot telemetry endpoint https://<你的 worker 域名>`；
稳定后把地址写进 `packages/core/src/app.ts` 的 `APP_TELEMETRY_ENDPOINT` 作为默认值。

## 接口

请求体上限 256 KB（413）；错误统一 `{ "error": { "code", "message" } }`；其他路径 404。

| 方法 | 路径                                                 | 说明                                                                                                                                                    |
| ---- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST | `/v1/incidents`                                      | IncidentBundle（`schemaVersion: 1`、`kind: "vps-pilot-incidents"`，≤ 200 条）。按 (installId, incident.id) 去重 upsert，返回 `{ accepted, duplicates }` |
| POST | `/v1/telemetry`                                      | `{ schemaVersion: 1, installId, app, runs: RunSummary[] }`（≤ 100 条），按 (installId, runId) 去重，返回 `{ accepted, duplicates }`                     |
| GET  | `/v1/manifest`                                       | 公开，`{ latestCli, minCli, playbooks, notices }`，`Cache-Control: public, max-age=3600`；已过期（`until`）的公告不返回                                 |
| GET  | `/v1/admin/incidents?since=&errorCode=&step=&limit=` | 按 (step, errorCode, signature) 聚合：次数、installId 数、最近时间、样例 rootCause / fix                                                                |
| GET  | `/v1/admin/runs/stats?since=`                        | 按方案 / 版本统计成功率，以及失败步骤 / 错误码分布                                                                                                      |
| PUT  | `/v1/admin/manifest`                                 | 更新 manifest（校验结构）                                                                                                                               |

状态码：400 格式不对，401 未授权（管理接口，不区分原因，常量时间比较），405 方法不对，413 太大，
422 疑似敏感内容，429 限流（同一 installId 每种上传每天 ≤ 20 次，另有全局每日上限）。

## 维护者查看

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" "https://<域名>/v1/admin/incidents?since=2026-12-01"
curl -H "Authorization: Bearer $ADMIN_TOKEN" "https://<域名>/v1/admin/runs/stats"
curl -X PUT -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"latestCli":"0.2.0","minCli":"0.1.0","playbooks":{"single-3xui":"0.2.0"},"notices":[]}' \
  https://<域名>/v1/admin/manifest
```

## 开发与测试

- 源码只用 Web 标准 API，不依赖 Node 内置模块；D1 用 `src/types.ts` 里的最小类型。
- 测试在 Node 里用 `node:sqlite`（Node ≥ 22.13）实现 D1 适配器（`src/testing/d1-node.ts`），跑真实迁移和 SQL；
  `src/testing` 与测试文件不进 Worker 的类型检查范围（`tsconfig.json`），单独用 `tsconfig.test.json` 检查。
- 表结构见 `migrations/0001_init.sql`：`incidents`、`runs`、`rate`、`manifest`。
