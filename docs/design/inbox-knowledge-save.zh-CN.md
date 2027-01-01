# Inbox：确认保存模型偏好（H2）

[English](inbox-knowledge-save.md) | [简体中文](inbox-knowledge-save.zh-CN.md)

## 边界

H1 只能预览，不能记住选择。H2 只新增本地数据，不生成 episode 或证据，不授权、不选模型，不改规划、UI 或 SDK。

## 协议

`/daemon/inbox/agent/manage/knowledge` 下所有 POST 都使用 no-store、严格来源检查和主凭证。管理层和存储层实时检查学习开关及工作区权限。`preview` 仅对全部明确的非空批次返回 `token`。进程内 HMAC 绑定规范化输入、草稿、设置版本和快照版本。`save` 只接受 `{preview, token, confirmed:true}`，`preview` 为原始预览输入。先重新解析再验证；重启或版本变化后须重新预览。`list` 接受 `{workspaceId}`，返回 `{revision, items}`。`revoke` 接受 `{item, revision, confirmed:true}`，仅删除当前完全匹配的一条。

## 持久化与验证

Daemon 学习模块按审计路径装配单个同步写入者。独立的 `.knowledge.json` 后缀文件存放格式版本 1、每次变更后的随机版本和最多 1000 条结构化记录（512 KiB），不存原文和令牌。私有文件原子替换，不做跨进程锁定。全局版本保守地使跨工作区的待处理编辑失效。键为工作区、事件、可选 PR 信号和例程。重复选择不写入；批内有冲突则整批失败。替换须先撤销。

隔离 HTTP 与存储测试须验证重启持久化、拒绝过期与伪造请求、实时拒绝访问、限定作用域删除，以及对损坏或过大文件安全失败。H2 无待决问题。
