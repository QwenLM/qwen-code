# 工具调度器的批次处理

[English](tool-scheduler-batches.md) | [简体中文](tool-scheduler-batches.zh-CN.md)

## 范围

0.x 调度器同时处理批次策略和调用生命周期。将批次操作拆出，便于独立测试。
`CoreToolScheduler` 继续管理调用状态、生命周期转换和宿主回调。
保留原有导出、协议和用户可见行为。

## 职责边界

- `tool-scheduler/concurrency.ts` 按输入顺序将连续且可安全并发的调用分组。
  不适合并发的调用单独执行。钩子替换后的 Shell 命令不再享有 Code Mode 豁免。
- `tool-scheduler/run-concurrent-batch.ts` 跳过被拒绝启动的调用并遵守并发上限。
  执行失败后停止启动新调用，等已启动的调用结束后再报告首个错误。
- `tool-scheduler/batch-output.ts` 按调用顺序应用输出预算。
  如果宿主在结果处理期间结束任务，则保留原始结果。
- `tool-call-permission.ts` 以纯文本展示 `PreToolUse` 请求确认的原因。
  已审核的编辑内容保持锁定，MCP 调用须标明目标。

## 验证

在 `packages/core` 下运行调度器测试。

```sh
npx vitest run src/core/coreToolScheduler src/core/core-tool-scheduler src/core/tool-scheduler
```

检查混合批次的执行顺序、启动上限、失败处理、输出预算和确认内容是否与原有行为一致。
