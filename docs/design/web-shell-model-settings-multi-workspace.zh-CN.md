# Web Shell「设置 → 模型」：多工作区模型管理一致性与「当前」列语义

[English](web-shell-model-settings-multi-workspace.md) | [简体中文](web-shell-model-settings-multi-workspace.zh-CN.md)

## 问题背景

当用户在 Web Shell 设置面板中将工作区选择器切换到次级受信任工作区 `B`（而当前活跃对话会话位于工作区 `A`）时，存在两项紧密关联的 P0 问题：

1. **模型管理跨工作区脑裂**：`SecondaryWorkspaceSettingsBridge` 与 `WorkspaceModelSettings`（`GET /workspaces/:workspace/model-preferences`）均已加载工作区 `B`，但 `ModelManagementSection` 仍读取主/会话工作区 `A` 的 `providersState` 与 `modelConfigurations`，并将上下文窗口修改（`PATCH /workspace/models`）与删除（`DELETE /workspace/models`）发送到主工作区 `A`。
2. **「默认」单选列语义误导**：单选列表头标注为「默认」（`settings.source.default`），实际点击调用的是 `handleModelSelect`——有活跃会话时会经 `Session.setModel` 切换当前会话模型并按 `getPersistScopeForModelSelection` 落盘（无视当前设置作用域页签与所选次工作区）；在欢迎页（`!connection.sessionId`）仅写入 React 内存而不会落盘到 `settings.json`；在会话写阻塞（`sessionWriteBlocked`，如加载转录、历史预览或回退同步）时无禁用态、无提示地静默返回 `false`。

## 设计决策

### 1. 工作区限定（selected-runtime）的模型配置写路由

在 `packages/cli/src/serve/routes/workspace-models.ts` 中与既有 `GET /workspaces/:workspace/models` 对齐，新增两条工作区限定写路由：

| 路由                                   | 归属级别         | 失败语义与隔离边界                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PATCH /workspaces/:workspace/models`  | selected-runtime | 使用 `mutate({ strict: true })`，经 `resolveWorkspaceRuntimeFromParam` 与 `requireTrustedWorkspaceRuntime` 解析目标运行时；对未知、不受信任、存在歧义、启动中、排空中或已移除的工作区严格 fail-closed，绝不回退到主运行时。使用 `runtime.generationGuard.assertOpen()` 守卫代际，并基于 `runtime.bridge` 校验 `X-Qwen-Client-Id`。 |
| `DELETE /workspaces/:workspace/models` | selected-runtime | 具备相同的运行时、信任、变更门控、代际与 clientId 边界；使用目标运行时的有效环境变量（`runtime.env.effectiveEnv`）展开 `${VAR}` 占位符，确保配置 key 与 `GET /workspaces/:workspace/models` 一致。                                                                                                                                 |

**事件广播与供应商重载隔离**：

- 写入落盘到 `SettingScope.Workspace` 时，仅向 `runtime.bridge` 广播 `settings_changed`（携带 `originatorClientId`），并仅调用 `runtime.workspaceService.reloadModelProviders` 重载目标工作区；主工作区及其他次工作区不受影响。
- 写入落盘到 `SettingScope.User`（修改 `~/.qwen/settings.json`）时，向 `runtime.bridge` 广播 `settings_changed`（携带 `originatorClientId`），向主工作区及所有其他次工作区扇出无 `originatorClientId` 的 `settings_changed` 事件，失效 serve 特性缓存，并通过 `syncModelProvidersRuntime(SettingScope.User, method)` 重载全部活跃运行时。

### 2. SDK 与 Web Shell 多工作区路由对齐

- **SDK（`WorkspaceDaemonClient`）**：在既有的 `modelConfigurations()`（`GET /workspaces/:workspace/models`）旁补充 `updateModelContextWindow(key, contextWindowSize, opts?)`（`PATCH /workspaces/:workspace/models`）与 `deleteModel(target, opts?)`（`DELETE /workspaces/:workspace/models`），保持与主方法一致的 `DEFAULT_PROVIDER_MUTATION_TIMEOUT_MS` 超时策略。
- **Web Shell Hooks 与 `App.tsx`**：
  - 为 `useModelConfigurations(enabled, cwd?)` 增加可选 `cwd` 参数，通过 `client.workspaceByCwd(cwd).modelConfigurations()` 与 `useCwdAttributedLoader` 按工作区归属加载，防止主工作区陈旧数据串入次工作区视图。
  - 保留会话/主工作区的 `modelConfigurations` 供仅用户作用域的选择器（如 `advisorModel`）使用，同时让 `ModelManagementSection` 消费当前所选设置工作区的 `providers` 与 `modelConfigurations`。
  - 当查看次工作区时，`handleUpdateContextWindow` 与 `handleDeleteModel` 统一经 `client.workspaceByCwd(targetCwd)` 路由；变更完成及关闭「+ 增加模型」认证弹窗后，同步刷新该次工作区的 providers、模型配置、设置快照及 `WorkspaceModelDefaultsBridge` 背后的每模型默认参数（经 `catalogVersion` 触发器刷新，避免已删模型以幽灵行残留）。
  - 说明：`POST /workspace/auth/provider` 当前仍为主/用户级供应商安装路由并触发全运行时 `syncModelProvidersRuntime`；在弹窗关闭后主动重载次工作区目录，可保证新增的用户级供应商模型立即出现在次工作区列表中。

### 3. 如实表达「当前」单选列语义（选方案 A 而非方案 B）

我们对单选列评估了两种方案：

- **方案 A（采纳）**：将单选列表头更名为**当前**（`settings.models.current`），与卡片副标题（`当前：<模型>`）及底层 `Session.setModel` / 欢迎页预选行为保持一致，并在不可切换时显式禁用单选框并展示原因提示。
- **方案 B（放弃）**：新增 REST 端点按当前设置作用域直接写入 `model.name`、`model.baseUrl` 与 `security.auth.selectedType`。放弃原因如下：(1) 会重复实现 `Session.setModel` 的鉴权/凭证校验与作用域优先级逻辑（`getPersistScopeForModelSelection`）；(2) 当工作区已覆盖 `model.name` 或 `security.auth.selectedType` 时，用户作用域写入会被静默遮蔽导致回弹；(3) 工作区级新会话固定模型已有专门配置 `serve.newSessionModel`；(4) 将单选框与当前会话解耦会破坏既有在设置中切换当前会话模型的行为。

**「当前」单选框的完整状态矩阵**：

1. **活跃会话所在工作区且空闲**：单选框可用，反映 `connection.currentModel`，点击切换当前会话模型。
2. **活跃会话所在工作区但处于写阻塞（`sessionWriteBlocked`）**：单选框禁用，并展示内联状态提示与悬浮提示（`settings.models.switchBlocked`）；查看供应商配置、修改窗口上限、删除模型及编辑模型默认参数仍可正常操作。
3. **查看次级工作区 `B`**：不传入工作区 `A` 的 `currentModelId`，使列表高亮展示工作区 `B` 自身的 `isCurrent` 模型；单选框禁用并展示内联状态提示与悬浮提示（`settings.models.switchOtherWorkspace`），同时设置页选择回调在次工作区激活时直接拦截，确保在 `B` 中的任何交互绝不会切换 `A` 的活跃会话。
4. **欢迎页（`!connection.sessionId`，当前工作区空闲）**：单选框保持可用以预选下一次新建会话使用的模型，同时展示明确的内联状态提示（`settings.models.welcomePreselectHint`），说明在会话启动前不会更新 `settings.json`。

## 约束与非目标

- 不改动 `handleAuxCommandModelSelect`、`ModelDialog.tsx`、`ModelFallbacksDialog.tsx`、`settings-search.ts` 及 `settings/settings-formatting.ts` 中的 `formatValue`。
- 本切片不新增工作区限定的 `POST /workspaces/:workspace/auth/provider` 路由。
- 严格控制 `App.tsx` 与 `DaemonClient.ts` 的净增量行数在仓库文件体积棘轮上限（`<= +30` 净增行）以内。

## 验收标准

- `PATCH /workspaces/:workspace/models` 与 `DELETE /workspaces/:workspace/models` 严格在目标受信任运行时内完成解析、持久化、广播与重载（仅在写入 `SettingScope.User` 时跨运行时扇出），对未知、不受信任或不可用运行时返回 400/403/503 fail-closed 响应。
- 在 Web Shell 设置中切换至次工作区 `B` 后，模型列表、上下文窗口修改、模型删除与默认参数刷新均一致归属 `B`，且关闭「+ 增加模型」弹窗后 `B` 能立即刷新；绝不向 `B` 泄露 `A` 的 `currentModel` 或误改 `A`。
- 单选列在全部支持语言中均展示为「当前」（`Current`），在 `sessionWriteBlocked` 与次工作区视图下明确禁用并给出可读原因，在欢迎页明确说明预选行为。
