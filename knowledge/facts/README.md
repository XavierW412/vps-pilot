# 平台知识（facts）

记录“某类环境的固定特点”，不是具体的某次故障（那是错题本 `knowledge/incidents/`）。
排错 agent 和剧本作者都会参考这里。每个文件一个主题，YAML 格式：

```yaml
id: oracle-cloud-iptables
title: Oracle Cloud 的 Ubuntu 镜像自带 iptables 拒绝规则
applies:
  provider: oracle
  os: [ubuntu]
detail: |
  镜像在 /etc/iptables/rules.v4 里预置了 REJECT 规则，只放行 22 端口。
  即使开放了安全组，入站端口也连不上。
action: |
  需要在 INPUT 链的 REJECT 规则之前插入放行规则，并用 netfilter-persistent 保存。
status: unverified # unverified / verified
```
