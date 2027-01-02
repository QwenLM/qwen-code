# Web Shell Settings：多工作区模型管理对齐

[English](web-shell-settings-workspace-model-scoping.md) | [简体中文](web-shell-settings-workspace-model-scoping.zh-CN.md)

状态：已在本地实现（2026-12-17）

## 问题与范围

当用户在 `Settings` 中选择次工作区 B（`secondarySettingsWorkspaceCwd`）时，设置桥接、作用域化模型选择器和每模型默认参数都读取工作区 B，但模型清单、当前模型徽章、选模/删除回调以及上下文窗口更新仍然来自当前活动会话工作区 A。结果同一张 `WorkspaceModelSettings` 卡片里，一边是 B 的默认参数，一边是 A 的模型行，点击删除或修改供应商窗口上限甚至会静默改动 A。

### 目标

- 当 Settings 查看次工作区 B 时，通过工作区限定路由读取 B 的 providers 与 model configurations，展示 B 的每模型默认参数，绝不把 A 的会话当前模型贴到 B 的列表上，也不从 B 的视图触发 A 的会话级写操作。
- 查看当前活动会话工作区时行为保持不变。

### 非目标

- 不新增非活跃工作区下添加/删除/选模的 daemon 写接口，也不改动仅主工作区可用的模型写路由。
- 不改变设置作用域策略、移动端布局、搜索/筛选行为，也不触碰独立的 `SettingsMessage` 模块拆解。

## 设计

- **后端现状盘点：** `packages/cli/src/serve/routes/workspace-models.ts` 已有 `GET /workspaces/:workspace/models`；workspace providers 已有 `GET /workspaces/:workspace/providers`；`packages/sdk-typescript/src/daemon/DaemonClient.ts` 通过 `WorkspaceDaemonClient` 暴露二者。每模型默认参数也已通过 `/workspaces/:workspace/model-preferences` 工作区限定。模型添加/删除/选择与 `PATCH /workspace/models` 上下文窗口更新没有工作区限定写路由；选模与当前模型天然属于当前活跃会话。
- **Hook 抽取：** 将 `buildSettingsModelManagementProps` 从 `hooks/use-settings-panel-navigation.ts` 移入 `packages/web-shell/client/settings/use-settings-model-management.ts`，并新增 `useSettingsModelManagementProps`。它始终调用 `useProviders({ workspaceCwd, ... })` 与扩展后的 `useModelConfigurations(enabled, cwd)`（现在会把 `cwd` 转发给 `workspaceByCwd(cwd).modelConfigurations()`），仅在 Settings 打开且选中了次工作区时启用二者加载。
- **次工作区契约：** 对次工作区 B，该 hook 用 B 的 providers 与 model configurations 组装 props，合并 B 的加载/错误状态，清空 `currentModelId` 以免展示 A 的会话模型，并设置 `suppressCurrent: true` 以免 B 的 provider `isCurrent` 标记渲染出误导性的 Current 徽章或摘要，关闭 `allowAdd`/`allowDelete`/`allowSelect`，移除 `onUpdateContextWindow`，把添加/选模/删除回调替换为 no-op，并设置 `otherWorkspaceNotice: true`。每模型默认参数仍通过 `WorkspaceModelSettings`（`workspaceCwd = B`）渲染，并通过工作区限定的 model-preferences 路由保存。
- **组件面：** `ModelManagementSection` 新增可选 `allowSelect`（默认 `true`）、`otherWorkspaceNotice`（默认 `false`）与 `suppressCurrent`（默认 `false`）。`allowSelect` 为 false 时行内不再提供 “Set current”；`suppressCurrent` 为 true 时不会把任何行（或 `Current:` 摘要）标记为当前；提示标志开启时卡片渲染本地化提示，说明模型清单属于所选工作区，而添加/删除/选模/供应商窗口操作仍作用于当前活动工作区。提示文案同步补齐 EN、ZH-CN、ZH-TW、RU、AR。
- **禁止跨工作区写入：** 在 `allowAdd`/`allowDelete`/`allowSelect` 为 false 且无 `onUpdateContextWindow` 的情况下，B 的视图无法触发 A 的会话级写操作。切回主工作区后恢复活动会话的 props 与回调。

> **已被多工作区模型设置切片部分取代。** 上述限制的前提是当时没有工作区限定的写路由。该切片新增了 `PATCH`/`DELETE /workspaces/:workspace/models` 与 `POST /workspaces/:workspace/models/test`，均按已解析且受信任的所选运行时执行，绝不回退到主工作区。有了这些路由，B 中的目录变更是安全的，因此 `allowAdd`/`allowDelete` 与 `onUpdateContextWindow` 保持启用并作用于 B。仍与会话绑定的只有当前对话模型：`allowSelect` 仍为 false，`currentModelId` 仍清空，`suppressCurrent` 仍为 true；本地化提示改为说明添加/删除/供应商窗口修改与每模型默认参数作用于所选工作区，而设为当前对话模型仍只作用于活动工作区。

## 约束与验证

- `useModelConfigurations(enabled)` 在省略 `cwd` 时保持会话作用域行为；携带 cwd 的变体经 `useCwdAttributedLoader` 归属，旧工作区的迟到响应不会泄漏。
- 测试覆盖：hook 在主/次工作区下的行为（工作区限定读取、禁用写操作、no-op 回调、禁用时不加载）、按 cwd 归属的模型配置加载、`ModelManagementSection` 提示与禁用动作，以及 App 集成测试在主/次工作区间切换 Settings。
- 验证执行：`npm run lint`、web-shell typecheck、聚焦 vitest 套件（`ModelManagementSection`、`AppVoiceAndSettings`、`i18n`、`useModelConfigurations*`、`use-settings-model-management`）、`node scripts/ts-file-size-ratchet.mjs` 以及 diff 范围测试体积检查。后端未改路由代码，工作区限定的模型/provider 读取由现有 CLI 路由测试作为契约校验。

## 验收标准

- 次工作区的 `Settings -> Model` 只展示 B 的 providers/configurations 与每模型默认参数，同时隐藏 Current 徽章与摘要，会话级操作被诚实禁用并显示说明。
- 切回主工作区后恢复活动会话的模型管理操作。
- 既有与新增测试全部通过；lint、typecheck 与文件体积门禁零错误。
