# 子会话派发恢复

[English](sub-session-recovery.md) | [简体中文](sub-session-recovery.zh-CN.md)

## 决策

回执丢失容易被误判为创建失败，导致重复派发。`packages/core/src/tools/create-sub-session.ts` 仅在调用 spawner 前明确提示未发送。此后发生异常或取消时，即便实际是 daemon 拒绝，也保守地报告派发结果未知。首轮超时只结束等待。

## 恢复与验证

已知任务时先用 `taskIds` 和 `timeoutMs: 0` 调用 `wait_sub_sessions`。否则先用 `list_sub_sessions` 核对请求，再读取匹配的任务。查不到记录不能证明未派发。追发的目标是 `sessionId`，不是任务；发送会增加工作。仅新建会话保留原有的任务 ID 回退逻辑。

在相邻测试中覆盖调用前后的取消和错误、有无任务 ID 的超时。保留部分输出、中断标记和成功回执。不自动重试、不新增幂等协议、不改 daemon。
