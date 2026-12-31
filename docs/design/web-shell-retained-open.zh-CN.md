# 打开工作树已回收的会话

[English](web-shell-retained-open.md) | [简体中文](web-shell-retained-open.zh-CN.md)

## 问题与范围

普通加载或续接无法重建已回收的工作树，重试只会浪费请求。打开时应保留目标，不自动写入文件。历史、发送、侧栏展示和恢复失败分类另行处理。

## 决策

仅当工作区加载或续接返回 HTTP 409、`worktree_restore_unavailable` 且 `sessionId` 匹配请求时，才判定工作树已回收。保留选中的会话和工作区，停止重连，在支持 `session_worktree_restore_v1` 时提供显式恢复入口。其他冲突维持原有行为。

用原工作区调用 `restoreWorktreeSession`，进行中阻止重复点击。校验返回的工作区和会话，释放过期结果，将已加载的客户端作为 `restoredSession` 交给 `loadSession`。失败不能触发自动恢复。

## 验收

在隔离仓库和浏览器中验证真实回收的工作树：一次普通加载，不自动恢复，点击后一次恢复，不再加载。另测无关冲突、切换目标和重复点击。
