# single-3xui 排错指南

本方案在一台全新的 Ubuntu / Debian VPS 上安装 3x-ui，并创建 VLESS + Reality + Vision 入站。

## 关键事实

- 3x-ui 安装在 `/usr/local/x-ui/`，服务名 `x-ui`，数据库 `/etc/x-ui/x-ui.db`，日志用 `journalctl -u x-ui`。
- 命令行工具：`/usr/local/x-ui/x-ui setting -show true` 查看端口和路径；`-getListen true` 查看监听地址。
- 面板**只监听 127.0.0.1**，端口和路径分别是 `{{secret:panelPort}}`、`{{secret:panelBasePath}}`。
  面板 API：`http://127.0.0.1:{{secret:panelPort}}/{{secret:panelBasePath}}/panel/api/...`，
  需要 `Authorization: Bearer <token>`，token 用 `x-ui setting -getApiToken -tokenName vps-pilot` 获取（每次获取都会轮换）。
- 入站由面板管理，xray 进程由面板拉起。面板会在后台任务里重启 xray，创建入站后可能要等几十秒才监听。
- 入站 tag 固定为 `vps-pilot-<端口>`。

## 各步骤的常见失败

| 步骤           | 错误码                     | 排查方向                                                                                                                                                          |
| -------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| install-3xui   | `E_DOWNLOAD`               | VPS 访问 GitHub 失败。检查 DNS 和网络，重试                                                                                                                       |
| install-3xui   | `E_CHECKSUM`               | 安装脚本内容和锁定的 sha256 不一致。**不能跳过**，`give_up` 并说明需要更新 versions.lock.yaml                                                                     |
| install-3xui   | `E_XUI_FOREIGN`            | 系统里已有其他来源的 3x-ui。`give_up`，让用户重装系统                                                                                                             |
| install-3xui   | `E_XUI_NOT_RUNNING`        | 看 `journalctl -u x-ui -n 100`。常见：端口冲突、数据库损坏                                                                                                        |
| panel-lockdown | `E_PANEL_*`                | 用 `x-ui setting -show true` 对比；设置后需 `systemctl restart x-ui`                                                                                              |
| reality-target | `E_REALITY_TARGET_*`       | 目标网站不满足要求或 VPS 连不上它。用 `ask_user` 建议用户换一个目标（不要自己随便换）                                                                             |
| add-inbound    | `E_PORT_IN_USE`            | 用 `ss -ltnp` 找到占用者，询问用户：换端口，或停掉占用的服务                                                                                                      |
| add-inbound    | `E_XRAY_NOT_LISTENING`     | 看 `journalctl -u x-ui -n 200` 里的 xray 报错；检查 `/usr/local/x-ui/bin/config.json`                                                                             |
| xray-hardening | `E_XRAY_TEMPLATE`          | 面板返回的 xray 模板读不出来或没有 tag 为 direct 的 freedom 出站。用面板 API `POST /xray/` 看原始响应；不要直接改数据库                                           |
| xray-hardening | `E_XRAY_HARDENING_MISSING` | 写回后模板或 `/usr/local/x-ui/bin/config.json` 缺项（消息里列出）。多半是 xray 重启失败：`journalctl -u x-ui -n 100`，常见原因是 sendThrough 的地址不在本机网卡上 |
| client-probe   | `E_CLIENT_TCP_TIMEOUT`     | 本机连不上：先在 VPS 上确认 xray 在监听且防火墙放行；都正常则多半是**云厂商安全组**或端口被墙，`ask_user`                                                         |
| client-probe   | `E_CLIENT_TLS_FAIL`        | TCP 通但握手失败：可能是 Reality 配置不对，或中间有干扰                                                                                                           |
