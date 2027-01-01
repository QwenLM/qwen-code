# Managed Agent 目录模型关闭思考

[English](2026-12-28-managed-model-thinking-off.md) | [简体中文](2026-12-28-managed-model-thinking-off.zh-CN.md)

状态：已实现。[#23224](https://github.com/QwenLM/qwen-code/pull/23224) 加入了 Harness 侧（第 4 至 7 节）。[直接指定模型](2026-12-29-managed-direct-model-selection.zh-CN.md)加入了第 3 节的存储、声明的发送、复制到子会话，以及读回 `"none"`。把状态改为“已实现”的这次改动加入了目录中的声明和请求中的 `"none"`（第 1、2 节）。Issue：[#22945](https://github.com/QwenLM/qwen-code/issues/22945) 第二部分。本设计扩展了[会话级思考强度](2026-12-22-managed-session-reasoning-effort.zh-CN.md)。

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

`packages/core` 已经有按模型解决这个问题的声明，即 `capabilities.reasoning`，但宿主目录目前无法携带它。有了声明也不能解决所有情况：在同一个测试网关上，走 OpenAI Responses 和 Anthropic 协议时，即使有声明，core 在“关闭”时也什么都不发。

## 目标与范围

- 模型通过 OpenAI Chat Completions 提供服务时，宿主可以在动态目录中为它发布思考能力声明。
- 客户端可以在创建时以及通过 `session-models/change` 选择 `"none"`，并能读到默认档位和是否允许关闭思考。
- 对所选模型，`"none"` 要么在请求中带上明确的“关闭”字段，要么失败，绝不静默丢弃。
- 公开子会话按启动它的那个 Turn 的模型选择运行，包括 `"none"`。
- 没有声明的目录条目，行为与今天完全一致。

不在范围内：

- 为通过 OpenAI Responses、Anthropic 或 Gemini 提供服务的模型发布声明。要支持它们，core 需要先为各协议提供明确的“关闭”字段。
- 显式 `model_config` 中的 `"none"`，以及静态 `qwen.managed-agent.model-catalog` 中的声明。
- 新的 Web Shell 控件。Web Shell 客户端只需要能接受新的取值。
- 在 ACP `configOptions` 中提供强度选项。ACP 仍然只提供模型选择，在那里更换模型会把强度重置为默认值，现在也包括 `"none"`。
- 对所选模型以外的模型作出保证。见约束一节的“同一 Turn 中的其他模型”。

## 方案

### 1. 目录声明

动态目录条目增加可选的 `reasoning` 对象。它是 core 的 `capabilities.reasoning` 的严格子集：

```json
{
  "modelId": "qwen3.8-max",
  "reasoning": {
    "profile": "dashscope-effort",
    "efforts": ["low", "medium", "high", "xhigh", "max"],
    "defaultEffort": "xhigh"
  }
}
```

`profile` 必填，用来指明请求格式。接受以下六种：

| Profile              | 分档 | “开启”时的字段                               | “关闭”时的字段                                |
| -------------------- | ---- | -------------------------------------------- | --------------------------------------------- |
| `openai-effort`      | 是   | `reasoning_effort: <档位>`                   | `reasoning_effort: "none"`                    |
| `dashscope-effort`   | 是   | `reasoning_effort: <档位>`                   | `reasoning_effort: "none"`                    |
| `openai-reasoning`   | 是   | `reasoning.effort: <档位>`                   | `reasoning.enabled: false`                    |
| `deepseek-openai`    | 是   | `thinking.type: "enabled"` 加档位            | `thinking.type: "disabled"`                   |
| `dashscope-thinking` | 否   | `enable_thinking: true`                      | `enable_thinking: false`                      |
| `qwen-chat-template` | 否   | `chat_template_kwargs.enable_thinking: true` | `chat_template_kwargs.enable_thinking: false` |

“关闭”按每种 profile 14 个模型名做了测试，除 `gpt-6-astra` 外，core 发送的都是表中的字段；core 认为 `gpt-6-astra` 必须思考（见第 5 节）。“开启”按每种 profile 两个模型名做了测试。

- 分档的 profile 必须提供 `efforts` 和 `defaultEffort`，且 `defaultEffort` 必须在 `efforts` 中。与 core 一样，`efforts` 不能有重复项。不分档的 profile 两者都不接受。
- `canDisable: false` 可选，表示该模型始终思考。与 core 一样，只接受 `false` 这一个值。
- 其余内容在发布目录时一律返回 `400 invalid_model_catalog`：未知的键、profile 或档位，以及 core 的 `thinking`、`toggleOnly` 和 `disableField`。

`reasoning.efforts` 即为该条目的 `reasoningEfforts`。如果条目同时设置了不同的 `reasoningEfforts`，则拒绝发布，这样两者不可能不一致。另有一个跨语言测试，检查 core 接受这六种 profile，并且每一种都发送上表中的字段。

### 2. 公共 API

- `reasoningEffort` 在创建和 `session-models/change` 中接受 `"none"`，所有回读接口都可能返回它。`reasoningEfforts` 仍然只列出档位。
- 带声明的模型选项增加 `reasoning: {canDisable, toggleOnly, defaultEffort?}`。`toggleOnly` 由 profile 得出，`profile` 本身不对外暴露。
- 对没有声明或 `canDisable: false` 的条目选择 `"none"`，返回 `400 unsupported_reasoning_effort`。
- `"none"` 按声明检查，绝不按 `reasoningEfforts` 检查。目前服务端在创建、修改和新工作准入时的检查，以及 Harness 对收到的模型选择的检查，都在该列表中查找强度。这几处都需要这条规则，否则合法的 `"none"` 会被拒绝。
- OpenAPI 的 `info.version` 需要提升。

### 3. 持久化

迁移 V26，由直接指定模型加入：

- 在 `ma_session` 和 `ma_turn` 中增加可空列 `model_reasoning VARCHAR(512)`，保存声明的规范化 JSON，冻结方式与 `model_reasoning_efforts` 相同；
- 替换 `ck_ma_session_reasoning_effort` 和 `ck_ma_turn_reasoning_effort`，使其在该行有声明时接受 `none`。

该迁移不标记为 `compat_`：旧版本写入新 Turn 时会丢掉声明，旧版本读取时会拒绝 `"none"`。

新工作仍像今天一样重新读取目录，并用条目的声明替换已保存的声明，条目没有声明时也一样。如果条目不再允许已保存的 `"none"`，准入失败并返回 `409 model_unavailable`。已准入的 Turn 保留自己的快照。对子会话的手动压缩遵循同一规则：子会话继承的声明描述的是父会话的模型，不一定是子会话自己的模型。

### 4. Harness 协议

- `modelSelection` 增加可选的 `reasoning` 对象，`reasoningEffort` 接受 `"none"`。公开子会话使用另一个模型时，两者描述的都是启动它的那个 Turn 的模型，与目前的强度一致。
- Harness 通告 `model-reasoning/1`。凡是所选模型带声明的会话、Turn 和压缩，服务端都要求 Harness 具备该能力；Harness 不具备时，服务端不向客户端展示这类条目。因此旧 Harness 不会收到它会拒绝的字段。

### 5. Harness 执行

认证完成后，由一个共用步骤把选择应用到该 Turn 自己的配置上，主 Turn 和上下文压缩都走这一步。它扩展了目前在这两处应用强度档位的函数（`applyHostedReasoningEffort`）。Hook 模型和 workflow Turn 也调用该函数，但只用于显式 `model_config`，因此行为不变。

| 声明 | `reasoningEffort` | 结果                                        |
| ---- | ----------------- | ------------------------------------------- |
| 有   | 省略              | 开启思考，分档的 profile 使用默认档位       |
| 有   | 档位              | 开启思考，使用该档位                        |
| 有   | `none`            | 通过 profile 的字段关闭思考，或拒绝（见下） |
| 无   | 省略或档位        | 与今天一致                                  |
| 无   | `none`            | 拒绝                                        |

对带声明的模型，该步骤依次做三件事：

1. 把声明设为当前路由的思考能力快照。
2. 从 Harness 设置带来的 `extra_body` 和 `samplingParams` 中删除 `enable_thinking`、`reasoning_effort`、`reasoning`、`thinking`、`thinking_budget` 和 `chat_template_kwargs.enable_thinking`，其他键保留。现有的强度切换辅助函数不够用：它会留下其中一部分键，并且跳过 GPT 模型。测试中，残留的 `reasoning_effort: "none"` 或 `reasoning: {"enabled": false}` 会在已选择档位的情况下把思考关掉。
3. 设置所选状态，取代 Harness 设置中的 `reasoning` 值。

以下情况在发出任何模型请求之前，以现有的 `reasoning_effort_unsupported` 错误拒绝：

- 带声明的模型没有解析到 Chat Completions 路由，无论选择了什么强度；
- 选择了 `"none"`，而 Harness 设置把该模型标记为 `thinkingMandatory`；
- 选择了 `"none"`，而 core 自己认为该模型必须思考。对 `gpt-6-astra` 等部分模型，core 根据模型名得出这一结论，服务端看不到。

### 6. 不静默地重试并开启思考

对于坚持要求思考的网关，core 有一个兜底逻辑：不带思考的请求收到 `400`、且错误说明 `enable_thinking` 必须为 true 时，core 会去掉“关闭”字段重发，报告成功，之后发给该模型的请求也不再带这个字段。作为默认行为这很有用，但它违背了显式选择的 `"none"`。

这需要对 `packages/core` 做一处小改动：Turn 的配置可以把“关闭”标记为必须，此时 core 直接返回网关的 `400`，不再重试。只有第 5 节的步骤会设置该标记，因此 `qwen serve` 和 CLI 保留原有的兜底逻辑。同一 Turn 中的其他模型（例如回退模型）不继承该标记，同样保留兜底逻辑。提供同一模型 ID 的另一个端点也是如此，并且保留它自己设置中的声明。

### 7. 子会话

只有当子会话的 provider 配置摘要与从父 Turn 捕获的一致时，Harness 才允许它运行。该摘要包含强度和声明，因此子会话不能从默认值开始：它必须同时得到这两项，否则以 `model_unavailable` 失败。

- 服务端把启动它的 Turn 的强度和声明复制给子会话。公开子会话只有一个 Turn，因此复制的内容不需要再与更新后的目录核对。
- 如果 agent 定义指定了另一个模型，Harness 先把这两项应用到父会话的模型上并核对摘要，再由此推导 agent 的模型，与父会话捕获路由时的顺序相同。

强度已经是这样处理的：[#23158](https://github.com/QwenLM/qwen-code/pull/23158) 让服务端复制强度、Harness 采用上述顺序，[#23193](https://github.com/QwenLM/qwen-code/pull/23193) 让 agent 自己的模型使用该强度，或它支持的最接近的强度。本设计把两者扩展到声明和 `"none"`：

- 声明只描述父会话的模型。agent 的模型如果在 Harness 设置中有声明，仍使用自己的声明。
- `"none"` 同样关闭 agent 模型的思考，即使该模型自己的设置开启了思考。必须思考的模型保留自己的设置。

## 设计决策与理由

- **复用 core 的 profile，不新造格式。** 它们已经覆盖已知的请求格式。如果只用 `reasoningEfforts: ["none", …]` 这样的列表，只能说明可以关闭思考，不能说明怎么关闭。
- **只接受声明中能明确表达“开启”和“关闭”的部分。** 只有 `disableField`、没有 profile 的声明，结果取决于模型名。对 `qwen3.8-max` 声明 `disableField: "reasoning_effort"` 时，core 除了 `reasoning_effort: "none"`，还发送了未声明的 `chat_template_kwargs.enable_thinking: false`。没有 profile 的仅开关声明在“开启”时什么都不发。代价是，宿主不能把这类声明从 `qwen serve` 原样复制过来，必须选定一个 profile。以后可以再接受更多形式，不会破坏已发布的条目。
- **对带声明的模型，省略表示开启。** 如果 Harness 设置默认关闭思考，那么省略和 `"none"` 都表示关闭，仅开关的模型就永远无法打开。测试运行证实了这一点。代价由目前默认关闭思考的宿主承担：它们必须自行发送 `"none"`，否则这些模型会开始思考。没有采用服务端的“默认关闭”标记，因为仅开关的模型还需要一种明确表示“开启”的方式。这原本是未决问题，已在 [#23130](https://github.com/QwenLM/qwen-code/pull/23130) 的评审中确定。
- **对带声明的模型，目录优先于 Harness 设置。** 服务端是根据目录接受选择的，Harness 必须按同一套规则执行。`thinkingMandatory` 是例外：它说明该模型无法停止思考，因此拒绝 `"none"`。
- **只有模型选择接受 `"none"`。** 现有的强度档位检查是共用的，`model_config`、目录中的档位列表，以及 #22383 提出的个人默认值都在用它。它仍然只接受档位，模型选择使用单独的检查，这样 `"none"` 不会意外进入这些地方。
- **拒绝，而不是降级。** 没有声明时，“关闭”可能什么都不发，用户会为自己已经关闭的思考付费。

## 约束与风险

- **声明是宿主对自身网关的陈述。** Managed Agent 能检查声明的字段是否发出，但不能检查网关是否遵守。宿主应对每个条目的开启和关闭各实测一次。
- **迁移会阻塞写入。** MySQL 8.4 通过复制整张表来添加 `CHECK` 约束，期间 `ma_session` 和 `ma_turn` 不能写入。V10 有同样的代价。只有添加约束的那条语句会复制整张表，因此每张表只复制一次。迁移中每个动作单独写一条语句，因为 H2 不接受包含多个动作的 `ALTER TABLE`。发布说明提醒大型部署的运维人员安排维护窗口。
- **服务端可能接受 Harness 会拒绝的 `"none"`。** 只有 Harness 知道某个模型必须思考时会出现这种情况。此时 Turn 以 `reasoning_effort_unsupported` 失败，不发送任何请求。宿主为该条目加上 `canDisable: false` 即可解决。
- **同一 Turn 中的其他模型。** 上述保证只针对所选模型。回退模型，或 agent 定义指定的另一个模型，会得到“关闭”状态，但如何发送仍像今天一样由 core 根据 Harness 设置决定；对部分模型和协议，core 什么都不发。
- **agent 要指定另一个模型，父会话的模型必须写在 Harness 设置中。** 如果 Turn 自己的模型只存在于宿主目录，Harness 无法为它查找第二个模型。这一限制早于本设计，与声明无关。
- **发布声明会影响已有会话。** 从下一个 Turn 开始，省略强度表示使用声明的默认值，即使 Harness 设置关闭了思考。
- **上线顺序。** 先升级所有 Harness，再升级服务端，最后发布声明。
- **类大小限制。** `AgentSessionCommands` 和 `AgentSessionPolicies` 不允许变大。新逻辑放在目录存储类或一个新的小类中。

## 验证计划与验收标准

已有一个原型：在内存中打上第 5 节的第一和第三个动作，用构建好的 Harness 的 Turn 入口访问本地网关。无论模型不在 Harness 设置中，还是设置里通过顶层 `reasoning` 值关闭了思考，表中带声明的各行，以及没有声明时的拒绝，行为都与描述一致。原型没有覆盖残留的请求字段，这些字段由第二个动作删除。本文引用的其他结果来自对 core 和 Harness Turn 入口的单独运行。Java 侧、压缩、重启和真实网关都还没有覆盖。

满足以下条件即为完成：

1. **请求。** 对全部六种 profile、必须思考的模型和未声明的模型，无论 Harness 设置中是否有对应条目，也无论设置中残留第 5 节列出的哪个字段，抓取到的请求都与第 1 节和第 5 节的表一致。
2. **拒绝。** 对带声明但走 OpenAI Responses、Anthropic 或 Gemini 路由的模型，对 `thinkingMandatory`，以及对 core 认为必须思考的模型，Turn 以 `reasoning_effort_unsupported` 失败，网关收不到任何请求。
3. **不重试。** 网关以要求思考的 `400` 回应 `"none"` 时，Turn 在一次请求后失败。没有显式选择 `"none"` 时，兜底逻辑与今天一致。
4. **API。** 创建、修改、回读、幂等重试、冲突，以及第 2 节的每一种拒绝，都在 H2 和 MySQL 上对内置 agent 和已发布定义进行覆盖。对这两者，显式 `model_config` 中的 `"none"` 仍被拒绝。
5. **目录。** 每一种错误声明都在发布时被拒绝。移除声明后，已保存的 `"none"` 返回 `409 model_unavailable`，已准入的 Turn 不变。
6. **子会话。** 父 Turn 选择 `"none"`、选择档位和省略强度时，子会话都能运行，包括继承模型和 agent 定义指定另一个模型两种情况。继承模型且选择 `"none"` 的子会话，抓取到的请求带有该 profile 的“关闭”字段；网关要求思考时，子会话在一次请求后失败。
7. **兼容性。** 旧 Harness 不会收到声明或 `"none"`。不含新字段的请求和摘要与今天逐字节一致。
8. **真实进程。** 使用真实的服务端和 Harness 时，`"none"` 在 Harness 重启后以及上下文压缩中保持有效，之后改为某个档位会重新开启思考。
9. **迁移。** 每张表恰好复制一次，在 MySQL 8.4 上检查；发布说明写明维护窗口。

## 未决问题

无。#22945 的提出者已确认，第一版支持 Chat Completions 和这六种 profile 就够用。
