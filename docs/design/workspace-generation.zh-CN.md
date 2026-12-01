# 工作区生成

[English](workspace-generation.md) | [简体中文](workspace-generation.zh-CN.md)

## 目标

在解析出的工作区 runtime 中提供无状态、无工具的模型生成。刷新建议等调用方可选择工作区并控制单次生成的成本和延迟，无需创建聊天会话。

## 归属

`POST /workspace/generate` 根据登记的公开 `workspaceId` 选择工作区 runtime，省略 ID 时使用主工作区 runtime。带生成选项的请求要求 runtime 处于可用状态且工作区可信。daemon 使用该 runtime 的 provider、模型配置和 ACP 子进程。bridge 按需启动工作区通道，在请求期间保留通道，并在完成、失败或取消后恢复正常的空闲回收。目标不可用时请求直接失败。

## 公开协议

接口会消耗模型 token，因此沿用常规的 mutation gate。请求体支持以下字段。

| 字段              | 行为                                                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `prompt`          | 必填非空字符串，最多 32 KiB UTF-8。                                                                                           |
| `workspaceId`     | 可选，取自 `GET /capabilities` 返回的工作区 ID。                                                                              |
| `modelPolicy`     | 可选，接受 `"fast-only"`。解析目标工作区配置的 fast 文本模型，包含已绑定的端点。省略时，fast 模型解析失败后仍可回退到主模型。 |
| `reasoningEffort` | 可选，接受 `"none"`、`"low"`、`"medium"`、`"high"`、`"xhigh"`、`"max"`。省略时沿用原有的单次请求思考行为。                    |

非法选项和未知 ID 返回 HTTP 400。对于带选项的请求，不可信工作区即使正在退出也会返回 403。其他 runtime 不可用的情况返回 503。SSE 建立后，`fast-only` 下无法解析模型时会在发送补全请求前返回 `fast_model_unavailable`。刷新建议的调用方可以在失败后保留上一次的结果。

显式思考设置仅作用于本次请求解析出的模型。daemon 依据模型声明或内置的思考能力识别支持项，并沿用 provider 的请求映射。请求已知不支持的档位，或试图关闭强制思考时，返回 `reasoning_not_supported`。

带 `fast-only` 或显式思考等级的请求使用隔离的 provider 调用。provider 的请求配置不能换成其他模型或添加工具。当 `fast-only` 请求省略思考档位，且 OpenAI Chat Completions provider 拒绝关闭思考时，可以在同一模型上启用思考并重试一次。

工作区生成使用 v1 SSE 消息格式，包含以下事件。

- `started` 包含 `v`、`type`、`requestId`、`model`、`modelSource`
- `thinking` 包含 `v`、`type`、`requestId`
- `delta` 包含 `v`、`type`、`requestId`、`seq`、`text`
- `done` 包含 `v`、`type`、`requestId`、`model`、`modelSource` 和可选用量
- `error` 包含 `v`、`type`、`code`、`message`

接口先写入连接注释，定期发送心跳并处理 HTTP 背压。客户端断开时取消生成，连接持续时发送一个 `done` 或 `error` 终止事件。`error` 可以发生在 `started` 前后。

## 现有 Agent 生成

`POST /workspace/agents/generate` 独立保留现有请求和兼容性约定，并通过现有 `subagentGenerator` 以 JSON 返回 Agent。只需自由文本生成的新界面可以使用通用工作区接口。原有接口及 SDK 方法保持现有约定。

## 兼容性

- 仅发送 `prompt` 的调用沿用原有主工作区行为。
- `workspace_generation` 表示已激活的主工作区 runtime 提供生成 bridge。`workspace_generation_options` 表示至少一个公开、已激活且可信的 runtime 提供生成 bridge。如果支持该能力的是次工作区，调用方传入其 `workspaceId`。单工作区启动时，能力和 daemon 状态响应依据主工作区的启动信任判定声明该选项能力。
- TypeScript SDK 仅在 daemon 声明 `workspace_generation_options` 后发送新字段。只传 `prompt` 的调用仍可使用旧 daemon。
- 会话生成以及 Agent 专用的 ACP 和 SDK 方法沿用现有约定。建议界面、缓存和 DataAgent 调度属于后续工作。

## 验证

先用全局 CLI 跑基线，再用构建后的 CLI 启动两个配置了不同回环 fast provider 的工作区。检查实际请求的 provider、模型和思考字段，并在每次覆盖后用下一次请求验证设置隔离。覆盖省略选项、旧 daemon、未知或不可用工作区、缺少 fast 模型以及强制思考。比较请求前后的会话列表，并确认关闭流会取消生成。

检查可信和不可信的单工作区启动时是否声明能力。使用拒绝关闭思考的 mock provider，验证省略档位时可在已绑定模型上恢复，显式 `none` 时保持关闭思考。
