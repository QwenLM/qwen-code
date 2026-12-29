# Managed Agent 目录模型关闭思考

[English](2026-12-28-managed-model-thinking-off.md) | [简体中文](2026-12-28-managed-model-thinking-off.zh-CN.md)

状态：提案。Issue：[#22945](https://github.com/QwenLM/qwen-code/issues/22945) 第二部分。

## 问题与现状

Managed Agent 会话可以选择目录模型及其思考强度档位（`low` 到 `max`），但不能关闭思考。客户端也无法得知哪些模型允许关闭、默认是哪一档。

只在允许值里加上 `"none"` 是不够的。如果目录模型没有写在 Harness 设置里，Harness 只能根据模型名和服务地址猜测该用哪个请求字段。下表是在没有任何声明时关闭思考，当前 core 向本地测试网关实际发送的内容：

| 模型                  | “关闭”时发送的字段                                      |
| --------------------- | ------------------------------------------------------- |
| `deepseek-v4.1-flash` | `enable_thinking: false`                                |
| `qwen3.7-plus`        | `chat_template_kwargs.enable_thinking: false`           |
| `glm-5.2`             | **什么都不发**，模型可能继续思考，而且不会报错          |
| `kimi-k3`             | `reasoning_effort: "max"`：该模型必须思考，而且不会报错 |

思考强度有同样的弱点：`qwen3.7-plus` 和 `glm-5.2` 的强度以嵌套的 `reasoning` 对象发送，而 Harness 无法知道网关是否识别该字段。

`packages/core` 已经有按模型解决这个问题的声明，即 `capabilities.reasoning`，但宿主目录目前无法携带它。

## 目标与范围

- 宿主可以在动态目录中为每个模型发布思考能力声明。
- 客户端可以在创建时以及通过 `session-models/change` 选择 `"none"`，并能读到默认档位和是否允许关闭思考。
- 只要 Harness 不知道如何发送 `"none"`，就拒绝它，绝不静默丢弃。
- 没有声明的目录条目，行为与今天完全一致。

不在范围内：

- 显式 `model_config` 中的 `"none"`，以及静态 `qwen.managed-agent.model-catalog` 中的声明。
- 新的 Web Shell 控件。Web Shell 客户端只需要能接受新的取值。
- 在 ACP `configOptions` 中提供强度选项。ACP 仍然只提供模型选择，在那里更换模型会把强度重置为默认值，现在也包括 `"none"`。
- 子会话。它们目前不继承父会话的强度，因此也不继承 `"none"`，而是从声明的默认值开始。
- 对 `packages/core` 的改动。

## 方案

### 1. 目录声明

动态目录条目增加可选的 `reasoning` 对象。它与 core 的 `capabilities.reasoning` 格式相同，宿主可以直接复制已经用于 `qwen serve` 的声明：

```json
{
  "modelId": "qwen3.8-max",
  "reasoning": {
    "thinking": true,
    "efforts": ["low", "medium", "xhigh"],
    "defaultEffort": "xhigh",
    "disableField": "reasoning_effort"
  }
}
```

服务端在发布目录时检查结构，以下情况返回 `400 invalid_model_catalog`：

- 未知的键、`profile`、`disableField` 或档位；
- 声明中既没有 `profile`，也没有 `thinking: true` 加 `disableField`；
- 分档声明缺少 `efforts` 或 `defaultEffort`，或者 `defaultEffort` 不在 `efforts` 中；
- 仅开关的声明（`toggleOnly: true`，或 profile 为 `dashscope-thinking`、`qwen-chat-template`）列出了 `efforts` 或 `defaultEffort`。

`reasoning.efforts` 即为该条目的 `reasoningEfforts`。如果条目同时设置了不同的 `reasoningEfforts`，则拒绝发布，这样两者不可能不一致。另有一个跨语言测试，比对 Java 与 core 中的 profile 列表和关闭字段列表。

### 2. 公共 API

- `reasoningEffort` 在创建和 `session-models/change` 中接受 `"none"`，所有回读接口都可能返回它。`reasoningEfforts` 仍然只列出档位。
- 带声明的模型选项增加 `reasoning: {canDisable, toggleOnly, defaultEffort?}`。`profile` 和 `disableField` 不对外暴露。
- 对没有声明或 `canDisable: false` 的条目选择 `"none"`，返回 `400 unsupported_reasoning_effort`。
- OpenAPI 的 `info.version` 需要提升。

### 3. 持久化

一次迁移，编号取合并时的下一个可用编号（未合并的 PR #22383 已占用 V18）：

- 在 `ma_session` 和 `ma_turn` 中增加可空列 `model_reasoning VARCHAR(512)`，保存声明的规范化 JSON，冻结方式与 `model_reasoning_efforts` 相同。继承了模型的子会话也继承该模型的声明；
- 替换 `ck_ma_session_reasoning_effort` 和 `ck_ma_turn_reasoning_effort`，使其接受 `none`。

该迁移不标记为 `compat_`：旧版本写入新 Turn 时会丢掉声明，旧版本读取时会拒绝 `"none"`。

新工作仍像今天一样重新读取目录。如果条目不再允许已保存的 `"none"`，准入失败并返回 `409 model_unavailable`。已准入的 Turn 保留自己的快照。

### 4. Harness 协议

- `modelSelection` 增加可选的 `reasoning` 对象，`reasoningEffort` 接受 `"none"`。
- Harness 通告 `model-reasoning/1`。凡是所选模型带声明的会话、Turn 和压缩，服务端都要求 Harness 具备该能力；Harness 不具备时，服务端不向客户端展示这类条目。因此旧 Harness 不会收到它会拒绝的字段。

### 5. Harness 执行

认证完成后，由一个共用步骤把选择应用到该 Turn 自己的配置上，主 Turn 和上下文压缩都走这一步：

| 声明 | `reasoningEffort` | 结果                                                   |
| ---- | ----------------- | ------------------------------------------------------ |
| 有   | 省略              | 开启思考，使用声明的默认值                             |
| 有   | 档位              | 开启思考，使用该档位                                   |
| 有   | `none`            | 通过声明的字段关闭思考；`canDisable` 为 `false` 时拒绝 |
| 无   | 省略或档位        | 与今天一致                                             |
| 无   | `none`            | 拒绝                                                   |

对带声明的模型，该步骤先把声明设为当前路由的思考能力快照，再清除来自 Harness 设置的思考字段，最后设置所选状态。拒绝时使用现有的 `reasoning_effort_unsupported` 错误，且发生在任何模型请求之前。声明与路由协议不匹配时，同样拒绝。

## 设计决策与理由

- **复用 core 的声明，不新造格式。** 它已经覆盖已知的请求格式，也是 `qwen serve` 所用的格式。如果只用 `reasoningEfforts: ["none", …]` 这样的列表，只能说明可以关闭思考，不能说明怎么关闭。
- **对带声明的模型，省略表示开启。** 如果 Harness 设置默认关闭思考，那么省略和 `"none"` 都表示关闭，仅开关的模型就永远无法打开。测试运行证实了这一点。希望某个模型默认关闭思考的宿主，应自行发送 `"none"`。
- **对带声明的模型，目录优先于 Harness 设置。** 服务端是根据目录接受选择的，Harness 必须按同一套规则执行。
- **只有模型选择接受 `"none"`。** 现有的强度档位检查是共用的，`model_config`、目录中的档位列表，以及 #22383 提出的个人默认值都在用它。它仍然只接受档位，模型选择使用单独的检查，这样 `"none"` 不会意外进入这些地方。
- **拒绝，而不是降级。** 没有声明时，“关闭”可能什么都不发，用户会为自己已经关闭的思考付费。

## 约束与风险

- **声明是宿主对自身网关的陈述。** Managed Agent 能检查声明的字段是否发出，但不能检查网关是否遵守。宿主应对每个条目实测一次。
- **仅开关的条目应使用 `profile`。** `{"profile": "dashscope-thinking"}` 会把 `enable_thinking` 明确发送为 `true` 或 `false`。只有 `disableField` 的仅开关声明在“开启”时什么都不发，取决于网关的默认行为。
- **发布声明会影响已有会话。** 从下一个 Turn 开始，省略强度表示使用声明的默认值，即使 Harness 设置关闭了思考。
- **上线顺序。** 先升级所有 Harness，再升级服务端，最后发布声明。
- **类大小限制。** `AgentSessionCommands` 和 `AgentSessionPolicies` 不允许变大。新逻辑放在目录存储类或一个新的小类中。

## 验证计划与验收标准

已有一个原型：在内存中打上第 5 节的步骤，用构建好的 Harness 的 Turn 入口访问本地网关。无论模型不在 Harness 设置中，还是设置里关闭了思考，表中带声明的各行，以及没有声明时的拒绝，行为都与描述一致。原型没有覆盖 Java 侧、压缩、重启，以及 OpenAI Chat Completions 以外的协议。

满足以下条件即为完成：

1. **请求。** 对分档、仅开关、必须思考和未声明的模型，无论 Harness 设置中是否有对应条目，抓取到的请求都与上表一致；并至少覆盖一条 Anthropic 路由。
2. **API。** 创建、修改、回读、幂等重试、冲突，以及上述每一种拒绝，都在 H2 和 MySQL 上对内置 agent 和已发布定义进行覆盖。
3. **目录。** 每一种错误声明都在发布时被拒绝。移除声明后，已保存的 `"none"` 返回 `409 model_unavailable`，已准入的 Turn 不变。
4. **兼容性。** 旧 Harness 不会收到声明或 `"none"`。不含新字段的请求和摘要与今天逐字节一致。
5. **真实进程。** 使用真实的服务端和 Harness 时，`"none"` 在 Harness 重启后以及上下文压缩中保持有效，之后改为某个档位会重新开启思考。

## 未决问题

- **对带声明的模型，“省略表示开启”是否可以接受？** 本提案建议接受，理由见上文。代价由目前默认关闭思考的宿主承担：它们必须自行发送 `"none"`，否则这些模型会开始思考。另一种做法是在目录条目中增加服务端的“默认关闭”标记，但仅开关的模型还需要一种明确表示“开启”的方式。这一点必须在开始实现前确定。
