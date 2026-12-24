# 同批工具并行执行 PreToolUse

[English](parallel-pre-tool-use.md) | [简体中文](parallel-pre-tool-use.zh-CN.md)

共享工具调度器在批次准备阶段逐个等待 `PreToolUse`。模型一次发出多个读取调用时，工具本身可以并行，hook 等待时间仍会累加。

解析工具别名和桥接目标后，对相邻调用分组。现有调度器判定可并行且并行资格与参数无关的调用可以分在同一组。Shell、写入工具、Skill 和工具身份尚未确定的调用继续串行准备 hook。组内各调用经过现有的工具身份和可用性检查后，再启动该组的 hook。

组内并发派发 hook，遵循 `QWEN_CODE_MAX_TOOL_CONCURRENCY`，默认上限为 10。每个调用使用各自的 ID 触发一次事件。`sequential: true` 控制单个事件内的 hook 顺序。按请求顺序应用结果，然后校验参数和权限。现有执行分组继续以最终参数为准，启动工具前继续检查会话 hook 注册情况。取消后停止派发新 hook，已经启动的 hook 通过现有取消信号收尾。

验证六个读取调用各自等待 250 ms 的 hook 都在首个 hook 结束前启动。对比 PR 直接父提交与改动后两次模型请求之间的间隔，加入单调用和关闭 hook 的对照。覆盖调用顺序、取消、并发上限和现有 hook 裁决。
