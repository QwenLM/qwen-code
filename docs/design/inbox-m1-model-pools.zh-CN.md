# Inbox M1：模型池设置

[English](inbox-m1-model-pools.md) | [简体中文](inbox-m1-model-pools.zh-CN.md)

## 问题与范围

模型池可能引用设置视图未授权的模型。SDK 原先接受这种不一致的响应，生成的设置 schema 也缺少模型池。M1 对齐配置与响应契约，不涉及 UI、执行或回退选择。

## 契约

- Settings（`serve-inbox-agent-schema.ts`）允许省略 `modelPools`，无需迁移。除 `off` 外，所有模式仍要求 `modelServiceId`。提供列表时必须非空且池 ID 唯一。每个池严格保留 `id`、`name`、`purpose`、`costTier`（`flash` 或 `high`）和有序的 `members`。
- 成员必须有非 `inbox-http:` 的 `modelServiceId` 和布尔值 `enabled`（Inbox 专用 HTTP 决策路由不能作为模型池执行成员）。至少启用一名成员。同池拒绝重复组合，即使启用状态不同。省略 `reasoningEffort` 与显式指定任一 Core 档位（`low`、`medium`、`high`、`xhigh`、`max`）均不同。写入保留组合和数组顺序，不排序或自动去重。生成的 JSON Schema 描述结构，运行时校验字段间关系。
- Serve（`agent-settings.ts`）在 `mode !== 'off'` 的写入时按当前作用域精确检查主模型、执行模型和全部成员 ID（包括禁用项），不去空格或折叠大小写，未授权写入在落盘前拒绝（400）。写入 `mode: 'off'`（Pause）始终允许，使已保存池引用被撤销模型时仍可紧急暂停；再次启用时会重新校验所有配置模型。读取时与 #22576 保持一致，原样保留已保存的 `modelPools` 返回 200，避免锁死设置页并让 UI 标出不可用成员供用户修复。主决策模型或执行模型不再授权时，共享规范化逻辑会清空失效项并返回 `mode: 'off'`（fail-closed），设置视图、受限运行时准入、学习模式记录、学习回放基线与 PATCH 响应均使用同一有效状态。待审策略提案、策略挖掘与管理/配置校验使用已保存配置，因此临时停用既不会使提案失效，也不会压低其模式上限。禁用成员不能绕过授权。
- 独立 SDK（`inbox-scheduler.ts`）不导入 Core，镜像档位与 `inbox-http:` 排除规则，GET 响应校验主模型与执行模型并允许返回暂时下线的池成员以配合 UI 修复；PATCH 响应在 `mode !== 'off'` 时重新校验池成员是否属于 `modelServiceIds`，而 `off` 暂停响应保留不可用成员供修复。这能发现响应不一致，不能替代服务端授权。

- 决策或执行模型不可用时，GET 和 PATCH 在有效的 `settings` 之外返回 `unavailableModels`，仅包含同一修订版的已保存模式和失效 ID。这些 ID 不授予访问权。模型恢复后临时停用结束。显式暂停会保存 `off` 并保留这些 ID。管理操作和策略变更仅将已确认的字段写入原配置，临时停用不会丢弃待审提案或压低其模式上限；策略回放始终以有效状态为基线、以已保存配置构造候选，使实时预览与确认比较同一摘要，也不能静默删除模型或启用失效路由。

daemon 与 SDK 应一起升级。旧 daemon 会拒绝含 `modelPools` 的配置文件（503）。旧 SDK 校验器会拒绝含 `modelPools` 或 `unavailableModels` 的视图。读取已撤销模型不会改写 `settings.json`。

## 验收

通过 GET/PATCH 往返旧设置与有序组合。拒绝空列表、重复 ID 或组合、非法档位、`inbox-http:` 池成员、缺失开关、全部禁用及非 `off` 缺主模型。验证大小写和空格不一致、授权撤销（GET 可读供修复、PATCH 400 拒绝）及拒绝后存储不变。无待定契约问题。
