# Qwen Next 聊天消息保存失败提醒

[English](qwen-recording-failure-warning.md) | [简体中文](qwen-recording-failure-warning.zh-CN.md)

## 问题

0.x 的 ACP 子进程会在记录失败时通知守护进程。Qwen Next 保存一轮对话失败时，
可能不会发送这条提醒。用户可能在复制重要消息前关闭会话，之后无法从历史记录找回这些消息。

## 设计与范围

- 在 `packages/qwen/src/acp/qwen-acp-server.ts` 中，守护进程打开会话时开始观察主聊天记录的写入。
  Harness 现有的提交观察接口只报告成功写入。在会话内包装获取写入器和写入消息的方法，
  即使磁盘已满的错误没有携带路径，也能定位到对应会话。保留原始结果或错误。
- 首次写入消息失败时，通过现有的 `qwen/notify/session/recording-degraded` 通知，
  只发送 `v: 1`、`sessionId` 和 `reason: write_failed`。忽略已失效的会话和其他记录。
  发送通知失败不能掩盖原始写入错误。
- 桥接层已为重新连接的客户端保存警告状态。更新 `packages/sdk-protocol/src/ui/normalizer.ts`
  中的共用提醒，建议用户复制重要消息并检查磁盘空间和权限。
  新版后续写入可能成功，但这无法证明之前的消息已保存。
- 不改变 Harness、0.x 的记录行为、独立客户端、自动重试和恢复机制。
  移除 `packages/qwen/e2e/conformance-child.ts` 中的未支持标记。

## 验证

对构建后的子进程运行记录失败兼容性用例。在两轮对话之间，将测试会话记录文件替换为同名目录，
确认收到对应会话的警告。检查正常写入、连续失败、重新打开会话、通知发送失败，
以及 Web Shell 实时接收事件和重连时的提醒。
