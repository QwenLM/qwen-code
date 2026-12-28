# ConfigService

`ConfigService` 定义配置值访问、更新订阅、请求就绪和服务生命周期的统一契约，
由 `@qwen-code/core` 导出。调用方无需了解配置来自环境变量、文件还是远端。

- `EnvConfigService` 是基础实现，实时读取 `QWEN_CONFIG_<UPPER_SNAKE_CASE>` 环境变量。
  未设置环境变量时，已知功能开关默认开启（自动记忆同时启用用户、项目范围及每轮后台提取）；
  显式环境变量值优先，包括关闭值和空字符串。功能所需的阈值、组织名单等参数沿用现有默认值，
  未知 key 和非开关配置仍返回 `undefined`，由消费者决定缺省行为。
- 产品层的 `QoderConfigService` 是 QCS 实现，管理身份隔离、首批配置、缓存/默认值降级及后台更新。
- AppFramework 的 `createConfigService()` 创建服务，`getConfigService()` 返回持有的实例；
  `asyncInitConfigService` / `awaitInitConfigService` 和
  `asyncDisposeConfigService` / `awaitDisposeConfigService` 管理初始化与释放。
- Core 的 `installConfigService()` 注入同一个服务，`initializeConfigService()` 初始化，
  `stopConfigService()` 停止服务并清理登记状态；不再包装或额外创建产品服务。

## 配置读取与就绪

`getValue()` 返回原始配置值，具体业务消费者负责解析、校验和缺省策略。
`onValueChange()` 订阅某个 key 的后续更新，不保证立即回放当前值；消费者先读取，
再监听更新。`stop()` 使现有订阅失效，取消订阅函数允许重复调用。

`ensureConfigReadyForRequest()` 等待当前身份的首批配置完成或得到明确降级结果。
取消某个请求的等待不会取消服务共享的初始化。`ConfigReadiness` 的 `source` 字段
仍表示实际值来自 remote、local、cache 或 defaults，名称与取值保持原样。
需要独立新鲜读取的消费者仅在实现提供 `resolveValue()` 时使用该能力。

## Grep 和 Glob 的展示开关

CN 和 Global 均读取 `qodercli-feature-gates` 下的 `glob_grep`。两端可以分别下发
`{"enabled":true}` 展示两个工具，或下发 `{"enabled":false}` 在可用 Bash 替代搜索时
同时隐藏它们。也支持直接下发布尔值。没有配置、值无效或删除配置时默认展示。
每次生成模型工具列表时读取当前账号的配置快照，更新后无需重启。

显式设置 `QODER_ENABLE_GLOB_GREP`（`1` / `true` 或 `0` / `false`）优先于 QCS。
关闭时，Windows、没有可用 Bash、子 Agent 的 Bash 命令受限或启用了 CodeMode 的场景
仍保留原本允许的搜索工具。Fork 沿用原工具列表。开关只影响模型可见性，不改变工具注册和权限。

## Qoder 上下文模型身份

QCS 在 `qodercli-feature-gates` 下使用 `qoder_model_identity`。使用
`EnvConfigService` 的独立 CLI 可以通过 `QWEN_CONFIG_QODER_MODEL_IDENTITY`
传入相同的 JSON 字符串。以下是配置示例，实际 ID 应由模型路由维护方确认。

```json
{
  "enabled": true,
  "models": {
    "qmodel_latest": "qwen4-max",
    "qmodel_38max": "qwen3.8-max",
    "qfmodel": "qwen3.8-flash"
  },
  "enterprise_models_by_id": {
    "example-enterprise-id": "qwen4-max"
  },
  "enterprise_models_by_key": {
    "example-enterprise-key": "glm-5.4"
  }
}
```

仅在会话开启模型身份附件时生效。请求准备阶段按已选模型的目录字段精确匹配，
区分大小写。每个条目只查一张表，未命中时不再查其他表。

| 服务端目录条目                                                                 | 映射表                     | 查找字段              |
| ------------------------------------------------------------------------------ | -------------------------- | --------------------- |
| 带非空企业 ID 的模型，包括 `assistant` 场景                                    | `enterprise_models_by_id`  | `enterprise_model_id` |
| 没有企业 ID 的 Enterprise 条目（`byok_enterprise` 场景或 `organization` 来源） | `enterprise_models_by_key` | `key`                 |
| 平台系统模型                                                                   | `models`                   | `key`                 |

企业 ID 只用来查表。上下文仅提示映射值，不直接使用企业 ID 或展示名。
企业映射应按组织下发，仅配置已确认的具体模型。旗舰、高级、基础等路由档位
没有固定对应模型，应从表中省略。直连 BYOK、自定义 Provider、外部渠道和
企业多模态专用条目不查这些表。选模、请求路由、计费和界面展示保持原样。

配置支持对象或 JSON 字符串。`enabled` 必须为布尔值 `true`，ID 以英文字母或
数字开头，其余字符可包含英文字母、数字、点、下划线、冒号、斜杠和连字符。
配置缺失、关闭、未命中或对应 ID 无效时不声明具体模型，不从展示名推断。
配置更新整表替换，下次准备请求时生效。新 ID 与历史一致时不重复提示。
旧映射移除，或切换到没有可声明 ID 的模型时，会提示一次原身份已失效。
别名切换版本时要同步更新映射。

## Auto mode 审批预设名单

QCS namespace 为 `qodercli-feature-gates`，key 为 `auto_mode_review_presets`。
初始值直接使用 [autoModeReviewPresets.defaults.json](./features/autoModeReviewPresets.defaults.json)
的完整内容；该文件也是客户端内置兜底，保留原有硬编码名单。

有效配置整体替换预设名单，四个字段均必填：

- `commands`：小写命令名数组，精确匹配去除路径和 `.exe` 后缀后的命令名。
- `git_subcommands`：Git 子命令参数前缀数组，例如 `["reset"]`、`["stash", "drop"]`。
  匹配前仍会跳过 Git 全局参数；每个子数组至少包含一个参数。
- `find_delete`：是否复核 `find` 的 `-delete` 操作。
- `mkfs_variants`：是否复核 `mkfs.*` 命令。

命令名和子命令参数仅接受小写字母、数字、点、下划线、连字符，且以字母或数字开头，
不支持命令路径、空格、通配符或正则。两个数组都为空、两个开关都为 `false` 时，明确清空预设名单。
对象和 JSON 字符串均可下发；配置缺失、删除或任何字段非法时，整体回到内置默认值。
非法配置通过 `runLogger.warn` 记录配置 key 和使用默认值的提示，不记录配置原文。
连续读取相同非法值只告警一次；非法值变化时重新告警，恢复为有效配置或缺失后重置去重状态。
未配置该 key 不告警。

每次审批从 ConfigService 的本地缓存读取一次，配置更新作用于下一次审批，无需重启或额外网络请求。
配置只决定哪些命令进入审批模型复核，命中并不直接拒绝；原有权限规则、模型 `risk`、
危险命令、危险删除及受保护路径检查不受此配置影响。

## 恢复读取开关

QCS namespace 为 `qodercli-feature-gates`，key 为 `transcript_resume_fast_read`，值为
`true` 或 `false`；本次没有值或值非法时沿用上次记住的有效值，没有记忆值才默认 `true`。
配置缺失（包括远端删除 key）或非法（包括 `null`）都不会清除记忆值。
空字符串按 `false` 处理。`false` 只关闭两项优化：带保留段的压缩
边界不作为读取起点，首遍逐行解码。环境变量 `QODER_TRANSCRIPT_RESUME_FAST_READ=0/1`
优先于 QCS。

关闭开关不恢复旧的 256 MiB 读取路径，仍可能先释放正文再完整重读，因此读取次数和
性能不保证与改前相同。

恢复读取通常早于本次启动的 QCS 首批配置到达，所以 QCS 最近一次下发的值会写到用户
配置目录的 `transcript-resume-fast-read.json`，下次启动先用它，QCS 到达后再以 QCS 为准。
QCS 的改动通常从下次启动的恢复读取生效。QCS 推送或发请求前确认远端快照时，只记住
可解析的有效值；服务停止、切换账号或远端删除 key 都不会清除记忆值。恢复开启必须显式
下发 `true`；如果远端始终未配置、本地也没有记忆值，则默认开启。
写盘失败不改变本进程生效值，后续处理有效配置时重试写入（即使值相同）。成功落盘前退出，
下次启动仍使用磁盘旧值或默认值。

## 职责边界和命名迁移

该服务提供配置值和更新。用户、项目、本地 settings 的文件读取、合并、优先级和
持久化由现有 settings 模块负责；Core `Config` 的会话运行时职责也保持原样。

原 `ConfigSourceService`、`EnvConfigSourceService` 和相应函数改为
`ConfigService`、`EnvConfigService` 和 `…ConfigService`；类型
`ConfigSourceReadiness` / `ConfigSourceErrorListener` 改为
`ConfigReadiness` / `ConfigErrorListener`。契约文件为 `config-service.ts`，
环境实现为 `env-config-service.ts`。

本次直接更名，不提供旧名称兼容别名。QCS 的命名空间、配置 key、环境变量、
来源元数据、请求时序、身份切换和停止语义均保持原样。
