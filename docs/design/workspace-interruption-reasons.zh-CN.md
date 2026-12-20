# 工作区中断原因

[English](workspace-interruption-reasons.md) | [简体中文](workspace-interruption-reasons.zh-CN.md)

## 问题

工作区桥接服务停止时，会在关闭会话前为每个未完成的请求发送终止错误。会话事件带有实际停止原因，但请求和磁盘记录始终报告 daemon_shutdown。即使其他工作区仍正常，客户端也可能误判整个服务已退出。

## 行为

turn_error.code、磁盘记录的错误码和 session_died.reason 使用同一原因。信任变更使用 trust_reconfigured，移除工作区使用 workspace_removed，正常退出沿用 daemon_shutdown。保持原有错误结构，每个未完成的请求在事件流关闭前只写一次终止记录。

会话列表和监督器共享续聊判断。重启恢复也识别这两个新错误码，保留对服务失联、显式关闭或终止会话的原有区别。历史记录仍可读取，原始原因无法可靠还原，因此不改写历史。恢复流程不会自动授予信任或重发请求。

## 验证

分别通过更改信任、移除运行时和发送 SIGTERM 中断进行中的请求，对照会话事件、请求事件及磁盘记录。恢复信任后检查恢复列表并在原会话续聊。已完成的请求和模型错误应保留原分类。
