# Inbox M2：模型池设置（#22553）

[English](inbox-m2-model-pools.md) | [简体中文](inbox-m2-model-pools.zh-CN.md)

## 问题与范围

设置契约接受可选的 `modelPools`，但 Web Shell 只能编辑决策模型和新会话模型。扩展 `InboxSchedulerSettings` 和 `inbox-settings-messages.ts` 中的六语文案。这里只保存配置，不自动切换、不探测能力、不估价，不改 SDK 或服务。除 `off` 外仍须选择决策模型。

## 设计

复用绑定修订号的草稿、预览和保存流程。提供 `maintenance` 和 `development`，保留已有的自定义用途。成本标签为 `flash` 和 `high`。删除最后一个池时省略该字段，保存旧配置时不初始化它。

池 ID 唯一，ID、名称和用途不得为空白或含控制字符，成本档位必须为 `flash` 或 `high`，每池至少启用一名成员。仅提供 `view.modelServiceIds` 中的非 `inbox-http:` 会话模型，非 `off` 模式下停用成员也必须已授权。整行移动以保留顺序、启用状态和推理档位。禁止池内重复的模型与档位组合。默认省略 `reasoningEffort`；`low`、`medium`、`high`、`xhigh` 和 `max` 是请求值，不代表模型已确认支持。无效草稿禁止预览和保存，不擅自替换失效 ID；将模式切换为 `off` 时保留已下线成员，允许保存 fail-closed 暂停并保留修复现场。

当 `unavailableModels` 中的已保存模式为非 `off` 时，提示模型恢复后将继续运行，并保留暂停入口。决策模型和执行模型的失效项显示为禁用选项。暂停时保留它们，启用前必须明确修复。改为继承会话模型也需要用户主动选择。

## 验收

合成组件测试覆盖旧配置往返、校验、独立档位、排序和删除。Chromium 配合模拟 daemon 检查窄屏与桌面布局以及保存载荷。运行时选模不在 M2 范围内。
