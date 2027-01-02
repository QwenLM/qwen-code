# 收件箱 PR 证据与运营配置 API

[English](inbox-pr-api.md) | [简体中文](inbox-pr-api.zh-CN.md)

## 范围

Wave 3 已保存私有评审，但没有查看和配置入口。在 `/daemon/inbox` 下新增仅限主凭据的严格 REST 和 SDK 接口。不执行、不发布、不编辑凭据。

## 决策与验证

`github-pr-tasks` 要求显式工作区 ID 且符合运行中服务的映射。读取私有报告或用量后，再核对可信活跃代次及任务和会话身份。验证回执摘要，仅投影有界计数、预算和已知失败码。拒绝链接、公开文件与畸形记录，不暴露异常。`github-pr-settings` 通过版本校验仅编辑 User JSONC 子树，受管配置优先。仅提供运营方目录 ID、review、GitHub.com 和并发 1–16，重启生效。用本地夹具验证撤权、过期保存、未知用量、凭据门禁及 SDK 投影。
