# D9：LOCAL Worker 的 Session Git 检查

[English](managed-git-d9.md) | [简体中文](managed-git-d9.zh-CN.md)

## 缺口与范围

changes 引擎尚无 bootstrap 入口。仅在 Worker 帮助中增加 `workspaceGitInspect: 1`。不改 D8 清单、Java、引擎或写操作。可信调用方提供 Session 绑定并计算 `scopeVersion`；Worker 无法独立确认控制面的版本是否最新。

## 分发与检查

`managed-runtime-bootstrap.ts` 仅在不带 SSH 身份或标记的 `local-files` 独占 probe 中接受 `inspect`。拒绝未知字段。`managed-workspace-git.ts` 要求 protocolVersion 为 1，`baseCommit` 为非全零的 40/64 位小写十六进制，`scopeVersion` 为 64 位小写十六进制。仅 `patch` 要求且接受 64 位小写十六进制 `snapshot`；`changes` 返回该值。

复用执行前后的只读目录和检出检查，共享 22 秒截止时间。只有绑定的关联工作树能进入引擎。返回带版本的数据或稳定错误，不暴露 Git 原始诊断。按序列化后的 UTF-8 成功响应整体计算 2 MiB 限制，包含转义和末尾 LF；超限拒绝而非截断。

## 验收与后续

通过 bootstrap 验证真实 changes 和 patch、内容与作用域过期、绑定无效、混合消息、SSH 和大小限制。回归已有 Git 读取与帮助。LOCAL 调用方接线与能力清单启用另行处理；Worker 协议无待决问题。
