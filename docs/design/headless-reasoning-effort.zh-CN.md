# 非交互模式下的推理强度

[English](headless-reasoning-effort.md) | [简体中文](headless-reasoning-effort.zh-CN.md)

## 提案

[Issue #22667](https://github.com/QwenLM/qwen-code/issues/22667) 提议支持
`qwen --reasoning-effort low -p "Review this change"`。目前，脚本只能依赖已保存的
偏好或修改共享设置。并发运行的脚本需要独立选择推理强度。

使用提示参数、位置参数或标准输入文本时，可以指定一个原生档位（`low`、`medium`、
`high`、`xhigh`、`max`），无需同时指定 `--model`。本次范围不包括 `none`、
`default`、交互模式、ACP 和 stream-json **输入**。省略该参数时保留原有行为。

## 选择与发送

1. 在 `top-level-options.ts` 中注册选项，在 `parse-arguments.ts` 中检查参数组合。
   鉴权可能重建生成器，因此在 `validateNonInteractiveAuth` 末尾、`refreshAuth` 之后
   校验路由。
2. 将所选档位保存在本次调用的 `Config` 中。在 `llm-chat.ts` 中仅将其传给主会话请求。
   共享生成器的默认值、设置文件和上下文压缩等辅助请求保持不变。
3. 先筛选回退路由，再在每次重试的上下文中校验实际模型。单次尝试的恢复请求会忽略
   模型重定向。使用原生偏好键检查配置模型、本次尝试的模型以及目标模型的系统策略。
   该参数优先于已保存的档位和关闭思考偏好（包括 `systemDefaults`），但不能覆盖
   系统锁定或提供方的禁用设置。
4. 使用原生严格解析器校验声明和内置能力。拒绝仅支持开关或格式错误的声明。重新加载
   被拒绝后，保留的有效声明仍然生效。对未声明能力的自定义路由原样传递所选档位，
   通用 Chat Completions 使用 `reasoning_effort`。
5. 保留原始控制参数及兼容的同级字段。同一预算字段的优先级从高到低依次为
   `extra_body`、`samplingParams` 和生成配置默认值。保留独立预算，包括因已保存的
   关闭思考偏好而隐藏的默认值。拒绝冲突的组合，例如在 OpenRouter 上同时指定
   `reasoning.max_tokens` 和推理强度。
6. 在 `openaiContentGenerator/pipeline.ts` 中，待提供方完成请求构造后、调用 SDK 前，
   检查模型、档位（`reasoning_effort` 或 `reasoning.effort`）和实际生效的正数预算。
   任一项被替换或丢弃时拒绝发送。

该检查覆盖 OpenAI 兼容的 Chat Completions 和 Qwen OAuth。其他传输方式在客户端
能够确认其请求表示之前拒绝显式选择。客户端无法验证后端如何使用所选档位。

显式指定档位时，JSON 和 stream-json 的 `system/init` 消息通过 `reasoning_effort`
报告启动时校验通过的档位。请求体校验在之后进行。省略参数时不输出该字段。

## 验收

使用隔离的提供方记录请求。将省略参数时的行为与基线版本比较。验证档位和预算、已保存的
偏好、共享设置下的并发调用、文件内容不变、增量输出和按模式完成结构化输出。无效或冲突的
选择不得发出推理请求，包括主模型失败后不得向不兼容的回退模型发送请求。单独测试鉴权重建、
提供方归一化及上下文压缩。
