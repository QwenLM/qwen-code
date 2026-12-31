# Web Shell：快照恢复失败（S5）

[English](web-shell-hibernation-s5.md) | [简体中文](web-shell-hibernation-s5.zh-CN.md)

## 问题与范围

`SessionOverviewPanel` 直接显示异常原文，并把刷新列表失败误报为恢复失败。`App.tsx` 中的 S1 手动恢复回调也走了通用错误提示。仅调整错误呈现，不改变普通加载处理、hook、发送、历史、S3、能力声明和 daemon 行为。

## 设计与约束

在 `client/daemon/session/worktree-restore-error.ts` 增加 `formatWorktreeRestoreFailure(t, error)`，依据 `POST /session/:id/worktree-restore` 及其加载阶段返回的 SDK `DaemonHttpError` 状态与结构化错误码匹配。六种语言使用独立的 `worktreeRestore.*` 键。区分忙碌、容量不足、不支持、会话或工作区变化和完整性问题。409 `worktree_restore_unavailable` 涵盖多种快照和归属检查，不从文本推断损坏、路径冲突或提交缺失。未知错误先建议检查连接和会话状态，因为磁盘恢复可能早于加载失败。绝不展示原始响应。

拿到客户端后单独提示打开失败，交接失败仍执行 detach。`restoreWorktreeSession` 透传原始异常，不派发加载通知，也不标记已处理。只有调用方知道目标：概览使用行内提示，收件箱使用批处理结果，S1/S3 仅对当前访问共用一次提示。取消、轮次错误和已处理的异常不再提示。过载时，已回收会话的回调也将本地化警告用于 15 秒拒绝状态。普通加载通知不依赖当前选中的会话。不得重试、覆盖、普通打开、回退工作区或修改历史、草稿。不增加服务能力。更细的诊断需要服务端提供不同错误码，当前不做假设。

## 验收与验证

测试状态码与错误码组合、异常输入、全部语言和概览提示。确认仅请求一次、拒绝后不打开、解除忙碌且列表刷新失败后释放客户端。在隔离临时仓中模拟恢复错误，对比全局 CLI 和本地 bundle，检查桌面和窄屏。
