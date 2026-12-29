# 本地子会话的模型选择

[English](sub-session-selection.md) | [简体中文](sub-session-selection.zh-CN.md)

状态：已在 PR #20909（`22f85d3929f5`）实现，评审跟进见 PR #20949。`create_sub_session` 的显式 `reasoningEffort` 见下文。

## 问题与范围

`create_sub_session` 省略 `model` 时，新进程使用工作区默认值。如果父会话只在当前会话中切换了模型，任务可能发往另一渠道，或使用不同的推理预算。同工作区通过工具新建子会话（包括 worktree）应在派发时获取父会话的当前选择。本改动不开放嵌套派发，也不改变权限。

调用方还需要在新建子会话时直接指定思考强度，而不是依赖父会话继承或工作区 `serve.subSessionEffort` 策略。该按次参数不覆盖追加任务、定时任务界面和人工 Welcome 发送。

## 决策

daemon 派发器使用 ACP 模型标识和选中的推理强度，不传显示名或凭据。在首条消息前应用选择，不修改工作区默认值。若调用方当前没有可继承的模型选项，则省略 `startupConfig` 并沿用工作区默认；若应用已继承的选择失败或未被子会话确认，则回滚启动，不向备用渠道发送任务。显式 `model`、追加任务、定时任务、人工发送、其他工作区或 daemon 保持独立。同步更新 core 工具说明，不新增用户配置或持续同步。

### 显式 `reasoningEffort`

`create_sub_session` 接受可选的 `reasoningEffort`：`none`、`default`、`low`、`medium`、`high`、`xhigh` 或 `max`，与会话 `reasoning_effort` 配置项相同。

- 仅用于新建子会话。不能与 `sessionId` 同时出现（与 `model`、`name` 相同）。
- 该值优先于继承的思考强度和 `serve.subSessionEffort`。不修改工作区默认值。
- 通过 ACP `startupConfig` 作用在本次启动本会使用的模型上（优先使用显式 `model`，其次是工作区策略选定或继承的模型，最后使用目标工作区默认模型）。`startupConfig` 需要模型 id；若指定了强度但解析不到模型，则拒绝启动。
- 只指定 `model`、不指定 `reasoningEffort` 时，仍不继承思考强度。
- 目标模型不支持该强度时拒绝启动（`startup_config_rejected`）并回滚。策略推导的强度仍会按能力收敛；工具显式值不会静默降档。
- 链路对端 daemon 声明 `supportsRequestedReasoningEffort`。调用方指定了 `reasoningEffort` 而目标没有该能力时直接拒绝，而不是丢掉该字段（启动路由对未知键失败关闭）。

## 验收

父会话切离默认模型后，对比子会话首个请求与父会话的端点、模型及推理强度。检查同名模型、并行 worktree、显式覆盖与跨工作区隔离。继承被拒时不得发送消息。父会话后续切换不得改变已有子会话的目标。

显式强度：同工作区只带 `reasoningEffort`、不带 `model` 的启动应使用继承或策略模型并应用该强度；同时指定 `model` 与 `reasoningEffort` 时两者都生效；追加任务带 `reasoningEffort` 应被拒绝；不支持的强度不得发送消息。
