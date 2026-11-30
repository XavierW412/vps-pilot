# 真实 VPS 测试反馈模板

在真实 VPS 上测试后，把下面的内容复制给开发会话。**发送前确认里面没有密码、IP 等隐私**
（日志和错题本已自动脱敏，但手动复制的内容需要自己检查）。

```markdown
## 测试环境

- 方案：single-3xui vX.Y.Z（`vps-pilot schemes` 可查看）
- 系统：Ubuntu 24.04 / Debian 12 / …
- 架构：amd64 / arm64
- 厂商（可选）：
- 本机系统：Windows / macOS / Linux；本机是否开着代理：是 / 否
- 排错模型：（`vps-pilot provider list`）

## 结果

- [ ] 全部成功
- [ ] 失败，停在步骤：
- [ ] agent 修复成功（步骤：…）

## 现象

（失败时 CLI 显示的错误码和说明）

## 日志

（`<数据目录>/deployments/<主机>/single-3xui/logs/` 里最新的 .log，贴出失败步骤附近的部分）

## 错题

（`vps-pilot incidents` 列出的相关条目，`vps-pilot incidents show <id>` 的内容）

## 客户端验证

- 用哪个客户端导入：
- 能否上网：
- 速度 / 延迟（可选）：
```

数据目录：Windows `%APPDATA%\vps-pilot`，macOS `~/Library/Application Support/vps-pilot`，Linux `~/.config/vps-pilot`。
