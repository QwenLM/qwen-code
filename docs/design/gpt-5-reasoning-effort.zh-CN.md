# GPT 推理强度

[English](gpt-5-reasoning-effort.md) | [简体中文](gpt-5-reasoning-effort.zh-CN.md)

GPT-5 模型目前在 ACP 和 Web Shell 预览中缺少按模型区分的推理控制。OpenAI 管线还会将内部的 `reasoning.effort` 对象直接发送给 Chat Completions，而该接口期望的是扁平字段 `reasoning_effort`。配置 `samplingParams` 会完全绕过内部推理强度控制。当 GPT-6 / 6.1 / 6.2 模型回退到通用提供商行为时，同样存在这些问题。

## 设计

在 core 现有的 reasoning-effort 模块中共享 GPT 模型能力。识别显式列出的有文档记录的 GPT-5 和 GPT-6 / 6.1 / 6.2 模型；未知的次版本号和家族后缀保持通用提供商行为。复用共享的模型规范化器来处理提供商前缀、空白字符和路由标签。在规范化前于本地剥离 `:batch`；其他能力查询保持现有的 token 上限和模态行为。已识别模型的带日期快照版本和数字补丁版本继承其能力。Chat 变体继续排除在外。复用现有的 `low`、`medium`、`high`、`xhigh`、`max` 档位阶梯，不新增 CLI 档位。

GPT-5 和 GPT-5.1 最高支持到 `high`，但 GPT-5.1-Codex-Max 除外，其支持 `xhigh`。已知的 GPT-5.2、GPT-5.3 Codex、GPT-5.4 和 GPT-5.5 变体支持 `xhigh`；GPT-5.6（Sol、Terra 和 Luna）支持 `max`。Pro 变体从 `medium` 起步（GPT-5 Pro 仅支持 `high`）。所列出的 GPT-5、Codex 和 Pro 模型均为强制思考。GPT-5.1、GPT-5.2 和 GPT-5.4 默认关闭思考；基础版 GPT-5.5 和 GPT-5.6 默认启用 `medium` 并支持关闭。GPT-5 Pro 和 GPT-5.5 Pro 默认 `high`；GPT-5.2 Pro 和 GPT-5.4 Pro 默认 `medium`。这些 Pro 变体均为强制思考。

[GPT-5 系列指南](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-5) 列出了 `gpt-5`、`gpt-5-mini` 和 `gpt-5-nano`，支持 `minimal`、`low`、`medium` 和 `high`。它们的 `minimal` 模式仍然使用推理；`none` 是在 [GPT-5.1](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-5.1) 中引入的。共享的 SDK 联合类型并不是按模型区分的支持列表。保持这三个模型为强制思考，不要把关闭请求转换为不受支持的 `none`。

识别显式的 GPT-6 / 6.1 / 6.2 变体（采用带点号的 `6.1` / `6.2` 次版本命名），以及它们的日期快照、已命名变体的数字补丁版本和提供商前缀，同时保持裸 `gpt-6`、`gpt-6.1` 和 `gpt-6.2`（包括 `gpt-6.2.1` 这类裸补丁版本）及未知后缀不被识别。GPT-6 Astra（`gpt-6-astra`）支持全部五个档位（从 `low` 到 `max`），为强制思考，并默认启用 `medium`。已公开文档的 GPT-6 Luna、GPT-6 Sol、GPT-6.1 Terra 和 GPT-6.1 Sol 同样支持全部五个档位并默认启用 `medium`：`gpt-6-luna`、`gpt-6-sol` 和 `gpt-6.1-terra` 允许关闭思考（`none`），而 `gpt-6.1-sol` 为强制思考并拒绝关闭。GPT-6.2 变体（`gpt-6.2-astra`、`gpt-6.2-sol`）同样为强制思考，但已公布的模型文档未列出档位表，因此暂时保留 `xhigh` 上限（`low`、`medium`、`high`、`xhigh`），待确认最高档位后再调整。共享辅助函数同时覆盖这两代 GPT 模型。管线的强制思考校验必须针对实际发送的模型（wire model）消费同一套能力定义，包括扁平关闭值和 OpenRouter 自动关闭请求。

Chat Completions 提供商（包括提供 GPT 模型的 DashScope 兼容网关）将配置的推理强度映射到扁平传输字段，并钳制到该模型支持的子集。显式的 `samplingParams` 和 `extra_body` 推理覆盖保持现有优先级。OpenRouter 保持其嵌套的 reasoning 协议。仅从嵌套对象中移除经转换的 effort 字段；同级字段（如推理预算）予以保留。nullish 和空字符串的扁平占位值不会抑制已配置的推理强度。当推理处于开启状态时，原始嵌套的 `reasoning`（包括 `null`）仍作为显式的整对象覆盖处理，不解释为已清除的扁平字段。与推理无关的采样选项不得抑制 GPT 的已配置推理强度。在支持关闭思考的模型上禁用思考时，管线对原生 GPT 端点发送扁平的 `none`；OpenRouter 则接收其嵌套的关闭结构。

显式声明的模型推理能力优先于内置档位表，并保留其声明的关闭字段。GPT 的已配置档位在提供商映射之前进行校验，并仅在原始请求覆盖合并之后才执行转换。已知的强制思考 GPT 模型仍然不能被关闭。现有的运行时快照（runtime-snapshot）和 ACP 路由守卫保持有效。

GPT 覆盖项不纳入现有的 Qwen 专用 ACP 覆盖清理逻辑。控件显示与提供商一致的钳制后档位，同时在使用内置 GPT 回退的模型切换中保留共享偏好以供其他模型使用。显式配置的能力保持更严格的协调逻辑。当强制思考约束来自 GPT 内置表而非显式声明的能力时，已保存的关闭偏好也会得以保留；而显式配置的 `canDisable: false` 保持现有的严格协调逻辑。原始请求覆盖可能会决定不同的实际生效档位。原生扁平值和受支持的 OpenRouter 嵌套推理强度会报告实际生效的原始档位；当 OpenRouter 的采样扁平值抑制了配置的嵌套推理强度时同样如此。OpenRouter 的启用标志和 token 预算会以模型默认档位报告启用状态。原生嵌套值和无法识别的原始档位保持不透明。任何阻止替换已配置档位的原始覆盖都会拒绝显式档位变更（包括与当前显示值相同的档位），且不持久化也不留下运行态变更。OpenRouter 仅位于 extra-body 中的扁平字段不会阻塞已配置的嵌套推理强度；采样中的扁平字段则会阻塞，除非显式配置的能力注入了嵌套对象。

显式关闭非强制思考模型仍然可用。被阻塞的原始覆盖仅在原始状态允许思考且已配置的推理默认值未关闭时，才对外声明 `enableValue: 'default'`。此时思考开关可以在关闭后恢复已配置的原始默认值。否则，`canEnable: false` 会禁用关闭开关而不修改已保存的偏好。这也涵盖没有默认值的已配置档位以及仅开关型控件。直接发起的被阻塞档位请求仍然失败。显式的 `default` 命令保留其重置语义，包括默认关闭的情况。当强制清理移除了曾抑制已配置档位的原始扁平 `none` 后，控件报告模型默认值并拒绝无效变更。泛化 CLI/SDK 的覆盖报告不在本次变更范围内。

ACP 使用共享能力对外声明支持的推理强度、是否强制思考以及默认启用状态。现有的 Web Shell 消费方复用这些选项。思考开关在开启分档模型时会选择对外声明的默认推理强度，从而使 API 默认关闭的模型可以被启用。Welcome 界面会将由开关生成的档位绑定到其源模型，在切换模型时丢弃该待生效意图并保留目标模型的现有偏好；显式选择且兼容的档位仍会迁移。Welcome 界面的模型切换不会把现有的 `max` 或 `none` 偏好变成重置命令。带有 `canEnable: false` 的已禁用预览在模型切换以及首条提示前应用刷新元数据时，都会拒绝待生效的启用意图。存在原始覆盖的预览在已启用状态下也会拒绝待生效的显式档位：`enableValue: 'default'` 或 `canEnable: false` 用于标识其已配置档位无法替换原始值的控件。两种冷工作区（cold workspace）提供商预览都使用目标提供商的生成默认值来投影原始覆盖状态，并应用与活跃会话相同的启用约束。提供商默认值不会继承被忽略的顶层生成设置。对于允许关闭思考的模型，已保存的关闭偏好在预览中保持关闭。启用受原始配置控制的模型时，若允许则选择 `default`；无法启用思考的原始配置会阻止在会话创建前开启思考。ACP 的 `default` 保留其重置语义。不新增 daemon 路由或持久化格式。仅支持 Responses 的模型仍需要兼容的 Chat Completions 网关；新增 Responses 传输层不在本次变更范围内。已识别的 GPT-6 / 6.1 / 6.2 变体支持 Chat Completions，但在 Chat Completions 上使用函数工具调用要求 `reasoning_effort: 'none'`：仅支持关闭思考的变体（`gpt-6-luna`、`gpt-6-sol` 和 `gpt-6.1-terra`）可在关闭思考时通过 Chat Completions 使用函数工具，而强制思考变体（`gpt-6-astra`、`gpt-6.1-sol`、`gpt-6.2-astra` 和 `gpt-6.2-sol`）拒绝 `none`，其官方工具调用需要 Responses；所配置的网关仍负责该兼容性。

## 影响范围与验证

- Core 推理强度能力及测试。
- 默认 OpenAI 提供商请求映射及测试。
- OpenAI 管线采样、关闭处理及测试。
- CLI ACP 模型配置及测试。

使用本地录制 mock 端点验证全局 CLI 基线和本地打包 CLI，并运行聚焦的 core/CLI 测试、构建、类型检查、格式化和 lint。E2E 计划及结果位于 `.qwen/e2e-tests/gpt-5-reasoning-effort.md`。实测使用用户配置的提供商以及隔离的设置和运行时目录。GPT-5.5 和 GPT-5.6 Sol 通过验证；GPT-5.4 在所配置的网关上不可用。GPT-6 Astra 扩展前的打包版本能返回真实响应，但会发送嵌套 `high`、将 `max` 钳制为 `xhigh`，并在存在采样参数时丢失推理强度。其实测验证计划位于 `.qwen/e2e-tests/gpt-6-reasoning-effort-live.md`。新增的 GPT-6 / 6.1 / 6.2 条目（`gpt-6-luna`、`gpt-6-sol`、`gpt-6.1-terra`、`gpt-6.1-sol`、`gpt-6.2-astra` 和 `gpt-6.2-sol`）通过 core 能力、提供商映射（包括 `max` → `xhigh` 钳制）以及管线关闭/强制思考单元测试进行验证。

## 参考来源

- [Chat Completions request](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
- [GPT-5](https://developers.openai.com/api/docs/models/gpt-5)
- [GPT-5.1](https://developers.openai.com/api/docs/models/gpt-5.1)
- [GPT-5.4](https://developers.openai.com/api/docs/models/gpt-5.4)
- [GPT-5.5](https://developers.openai.com/api/docs/models/gpt-5.5)
- [GPT-5.6 Sol](https://developers.openai.com/api/docs/models/gpt-5.6-sol)
- [GPT-5 Pro](https://developers.openai.com/api/docs/models/gpt-5-pro)
- [GPT-5.4 Pro](https://developers.openai.com/api/docs/models/gpt-5.4-pro)
- [GPT-6 Astra](https://developers.openai.com/api/docs/models/gpt-6-astra)
- [GPT-6 reasoning and transport requirements](https://developers.openai.com/api/docs/guides/latest-model)
- [gpt-5-mini](https://developers.openai.com/api/docs/models/gpt-5-mini)
- [gpt-5-nano](https://developers.openai.com/api/docs/models/gpt-5-nano)
- [gpt-5.1-codex](https://developers.openai.com/api/docs/models/gpt-5.1-codex)
- [gpt-5.1-codex-max](https://developers.openai.com/api/docs/models/gpt-5.1-codex-max)
- [gpt-5.2](https://developers.openai.com/api/docs/models/gpt-5.2)
- [gpt-5.2-codex](https://developers.openai.com/api/docs/models/gpt-5.2-codex)
- [gpt-5.2-pro](https://developers.openai.com/api/docs/models/gpt-5.2-pro)
- [gpt-5.3-codex](https://developers.openai.com/api/docs/models/gpt-5.3-codex)
- [gpt-5.4-mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini)
- [gpt-5.4-nano](https://developers.openai.com/api/docs/models/gpt-5.4-nano)
- [gpt-5.5-pro](https://developers.openai.com/api/docs/models/gpt-5.5-pro)
- [gpt-5.6-terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra)
- [gpt-5.6-luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna)
- [gpt-6-luna](https://developers.openai.com/api/docs/models/gpt-6-luna)
- [gpt-6-sol](https://developers.openai.com/api/docs/models/gpt-6-sol)
- [gpt-6.1-terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra)
- [gpt-6.1-sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol)
- [gpt-6.2-astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra)
- [gpt-6.2-sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol)
- [Model catalog, including the GPT-5.6 alias](https://developers.openai.com/api/docs/models)

原始网关扩展字段予以保留；其内部行为无法从原生 Chat Completions 协议推断。
