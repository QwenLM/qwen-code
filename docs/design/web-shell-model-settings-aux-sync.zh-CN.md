# Web Shell 模型设置辅助模型热同步与语义修复（切片 S1）

[English](web-shell-model-settings-aux-sync.md) | [简体中文](web-shell-model-settings-aux-sync.zh-CN.md)

状态：已在分支 `fix/ws-model-settings-s1-aux-hot-sync` 上实现。

## 问题陈述

Web Shell「设置 → 模型」中的辅助模型与推理强度设置存在四个明确缺陷：

1. **`advisorModel` 空值文案与语义不符**：在 `packages/core/src/config/config.ts` 与 `packages/settings/src/config/settingsSchema.ts` 中，`advisorModel` 为空字符串时表示禁用 Advisor 工具，而非回退到主模型；但 Web Shell 仍将 `advisorModel === ''` 及选择器空选项显示为「使用主模型」（`t('model.useMain')`）。
2. **设置页修改 `fastModel` 与 `compactionModel` 仍走聊天斜杠命令**：在设置页选择 `fastModel` 或 `compactionModel` 时会关闭设置面板、在流式输出或 Goal 运行期间被拦截、无会话时强行新建会话，并向聊天转录注入 `/model --fast ...` 或 `/model --compaction ...`；同时 daemon 设置 REST 路由此前仅对 `imageModel` 执行运行中会话热同步。
3. **`model.reasoningEffort` 在 Web Shell 设置页无法选择 `'none'`（关闭）**：`settingsSchema.ts` 已在 `jsonSchemaOverride` 中允许 `'none'`（同时保持 `options` 仅含档位以维持 TUI 行为），`SettingsMessage.tsx` 也已能回退渲染 `'none'`，但 `GET /workspace/settings` 未返回 `'none'` 选项且 `POST` 在枚举校验中拒绝 `'none'`。
4. **辅助模型与 `modelFallbacks` 按钮值被原始硬截断**：`SettingsMessage.tsx` 将 `openai:qwen3-coder-flash\0https://dashscope.aliyuncs.com/compatible-mode/v1` 等持久化选择器按 24 个字符生硬截断且无 `title` 悬浮提示。

## 目标与范围边界

### 目标

- 将 `advisorModel === ''` 在设置行与选择器空项中统一更正为「已禁用」（`t('model.disabled')`），与 `imageModel` 保持一致；`compactionModel === ''` 保持「使用主模型」。
- 将设置页的 `fastModel` / `compactionModel` 选择与清除改为就地 REST（`POST`/`DELETE`）持久化 + daemon/ACP 运行时热同步，不关闭设置页、不向对话注入斜杠命令，流式输出与 Goal 激活期间均可正常保存。
- 保持输入框直接输入的 `/model --fast ...` 与 `/model --compaction ...` 斜杠命令行为不变。
- 在不改变 TUI 仅档位 schema 契约的前提下，让 Web Shell 设置路由与下拉框暴露并校验 `model.reasoningEffort` 的 `'none'`（`Off` / `关闭`）选项。
- 在设置按钮中展示可读的辅助模型名称（若绑定端点则附精简主机名）与清晰的 `modelFallbacks` 列表，移除 24 字符硬截断，改用 CSS `truncate` 省略并附完整 `title` 提示。

### 非目标与切片边界

- 多工作区模型管理 CRUD 接口及「默认」单选语义（归属切片 S2）。
- `ModelDialog.tsx`、`ModelFallbacksDialog.tsx`、`ModelManagementSection.tsx` 与 `workspace-models.ts` 的改造（归属切片 S2 / S5）。
- 不修改 `packages/settings/src/config/settingsSchema.ts` 中 `model.reasoningEffort.options`（保留 TUI 现有仅档位控件）。

## 设计方案

### 1. `advisorModel` 空值语义修复

- `packages/web-shell/client/components/messages/settings/settings-formatting.ts`（`formatValue`）：将 `advisorModel === ''` 渲染为 `t('model.disabled')`，与 `imageModel`、`voiceModel` 一致；`compactionModel === ''` 与 `fastModel === ''` 保持 `t('model.useMain')`；`visionModel === ''` 渲染为 `t('model.autoVision')`。
- `packages/web-shell/client/settings/model-setting-target.ts`（`buildModelDialogCatalogs`）与 `packages/web-shell/client/App.tsx`：新增 `disabledLabel: t('model.disabled')` 参数用于 `advisorModels` 的 `{ id: '' }` 首项。

### 2. `fastModel` 与 `compactionModel` 就地 REST 持久化及运行时热同步

- **前端（`packages/web-shell/client/App.tsx`，`handleAuxCommandModelSelect`）**：
  - 通过 `settingsDialogKeyRef.current === settingKey` 区分是否由设置页唤起（输入框执行 `/model --fast` / `/model --compaction` 时会显式清空该 ref）。
  - 由设置页唤起（以及独立会话或次工作区写入）直接走 REST：`modelId === ''` 时调用 `unsetModelSettingForTarget`，其余调用 `writeScopedModelSetting`。
  - 停留在设置页内，不受 `streamingState`、`sessionHasActivePromptRef` 或 `isGoalGateBlocked()` 拦截；当后端返回 `requiresRestart: true` 时派发需重启提示；完成后通过 `reloadAfterModelWrite()` 刷新设置，并在 `fastModel` 写入后按作用域刷新 `reloadProviders()` / `settingsCatalogProviders.reload()` 以保证 `current.fastModelId` 最新。
  - 非设置页唤起的输入框 `/model --fast` 与 `/model --compaction` 命令仍走原有斜杠命令分支。
- **Daemon 路由（`packages/cli/src/serve/routes/workspace-settings.ts`、`packages/cli/src/serve/server.ts`）**：
  - 将 `syncImageModel` 泛化为 `syncAuxModel(scope, key, routeLabel)`，并在 `POST` 与 `DELETE` 上对 `LIVE_RELOAD_AUX_MODEL_KEYS = new Set(['imageModel', 'fastModel', 'compactionModel'])` 统一触发运行时重载。
  - **路由归属与工作区隔离**：
    - 主路由（`POST`/`DELETE /workspace/settings`，legacy-primary / 用户级进程范围写入）：`scope === 'workspace'` 仅重载主工作区运行时；`scope === 'user'` 通过 `syncModelProvidersRuntime` 同步主工作区及所有非主工作区运行时。
    - 工作区限定路由（`POST`/`DELETE /workspaces/:workspace/settings`，selected-runtime 范围，仅允许 `workspace` 作用域）：仅调用已解析且受信任运行时的 `runtime.workspaceService.reloadModelProviders({ route: \`${routeLabel} ${key}\`, workspaceCwd: runtime.workspaceCwd })`，绝不回退到主工作区运行时。
  - 若热同步失败或抛错（排除 generation 已关闭错误），沿用 `imageModel` 既有语义返回 HTTP `200` 且置 `requiresRestart: true`。
- **ACP 运行时（`packages/cli/src/acp-integration/session/Session.ts`、`packages/cli/src/acp-integration/acpAgent.ts`）**：
  - 在 `Session.reloadModelProvidersFromDisk` 以及 `AcpAgent` 的启动/初始化重载、空闲会话重载与会话创建竞态兜底重载路径中，与 `setImageModel` 并列调用 `config.setFastModel?.(merged.fastModel)` 与 `config.setCompactionModel?.(merged.compactionModel)`。

### 3. Web Shell 中 `model.reasoningEffort: 'none'` 选项支持

- 保持 `packages/settings/src/config/settingsSchema.ts` 不变，确保 TUI 设置页与 `/config` 维持原有仅档位列表。
- 在 `packages/cli/src/serve/routes/workspace-settings.ts` 中：
  - `optionsForWebShellSetting` 在 `GET /workspace/settings` 与 `GET /workspaces/:workspace/settings` 中为 `model.reasoningEffort` 前置 `{ value: 'none', label: 'Off' }`。
  - `validateWebShellSettingValue` 在主路由与工作区限定路由的 `POST` 校验中使用包含 `'none'` 的选项集（允许写入 `'none'`，且非法值报错中包含 `none`）。
- 在 `packages/web-shell/client/components/messages/settings/settings-formatting.ts` 中：
  - `formatSettingOption` 与 `formatValue` 对 `model.reasoningEffort === 'none'` 复用各语言已存在的 `t('reasoning.effort.none')` 译文。

### 4. 辅助模型与 `modelFallbacks` 清晰格式化与完整提示

- 在 `packages/web-shell/client/settings/model-setting-target.ts` 中新增纯函数：
  - `formatAuxModelValue(raw, lookup)`：优先在 `modelManagementSectionProps` 提供的 `providers` / `configurations` 中匹配（含 `authType:modelId`、`authType:modelId\0baseUrl`、裸模型 ID 与角色选择器），命中唯一展示名时使用可读名称；未命中时仅剥离已知 `AuthType` 前缀（保留如 `gpt-4o:online` 这类带冒号的模型 ID），并在绑定 `baseUrl` 时追加 ` · <host>`（剥离 URL 凭据与路径）。
  - `formatModelFallbacksValue(raw, lookup)`：将逗号分隔或数组形式的回退列表逐项格式化后以 `', '` 拼接。
  - `formatSubDialogTooltip(key, value)`：返回将 `\0` 替换为 `' · '` 的完整非空文本用于按钮 `title` 属性。
- `SettingsMessage.tsx` 负责把 `modelManagementSectionProps` 作为模型值查找表传入 `formatValue`；`SUB_DIALOG_KEYS` 按钮本体位于 `packages/web-shell/client/components/messages/settings/SettingsPageRowItem.tsx`，在那里挂上 `title`、移除 24 字符硬截断，并在 `<Button className="max-w-[260px] min-w-0">` 内用 `<span className="truncate">` 包裹文案以让 flex 按钮正常显示 CSS 省略号。

## 约束与风险

- **文件体积棘轮**：`App.tsx`、`acpAgent.ts` 与 `Session.ts` 均超过 5,000 行（硬阈值净增 ≤ +30 行）。格式化逻辑全部收拢在 `model-setting-target.ts`，新增单测拆至小型专题测试文件，确保同时满足生产与测试文件体积门禁。
- **旧版 daemon 兼容**：`model.reasoningEffort` 下拉框仅渲染后端返回的 `options`，连接旧版 daemon 时不会展示会触发 400 的 `'none'` 选项。
- **保存后刷新容错**：REST 写入成功后的 settings/providers 重载若失败仅记录警告，不误报为保存失败。

## 验证计划

1. **CLI 单元测试**：
   - `workspace-settings.aux-hot-sync.test.ts`：覆盖主路由（user/workspace）与工作区限定路由的 `fastModel` / `compactionModel` `POST`/`DELETE` 热同步（含次工作区写绝不触发主运行时重载的隔离断言）、同步失败/抛错返回 `requiresRestart: true`，以及两条路由对 `model.reasoningEffort` `'none'` 的暴露与校验。
   - 既有 `workspace-settings.test.ts`、`workspace-settings.unset.test.ts`、`workspace-settings.tighten-only-real.test.ts`。
   - `session-aux-model-reload.test.ts` 与 `acp-agent-aux-model-reload.test.ts`：覆盖运行中 `Session` 与 `AcpAgent` 重载时对 `setFastModel` / `setCompactionModel`（设置与清除）的同步。
2. **Web Shell 单元测试**：
   - `model-setting-target.test.ts`：验证 `advisorModels[0]` 使用 `disabledLabel`、`compactionPickerModels[0]` 保持 `useMainLabel`，以及格式化与 tooltip 辅助函数的各类边界场景。
   - `SettingsMessage.aux-models.test.tsx`、`SettingsMessage.compaction-model.test.tsx`、`SettingsMessage.dom.test.tsx`。
   - `AppCompactionModel.test.tsx`、`AppVoiceAndSettings.test.tsx`、`AppVoiceAndSettings.settings-scope.test.tsx`、`AppModelsAndPermissions.test.tsx`、`AppWorkspaceActions.test.tsx`：验证设置页就地 REST 写入（含流式输出、Goal 运行与无会话场景）以及输入框 `/model --compaction` 保持不变。
3. **构建、类型检查、格式化与门禁检查**：
   - 构建受影响包（`@qwen-code/web-shell`、`@qwen-code/web-templates`、`@qwen-code/qwen-code`）。
   - 对 `packages/cli` 与 `packages/web-shell` 运行 `tsc --noEmit`、格式化/lint 检查与 `ts-file-size-ratchet` 检查。

## 验收标准

- `advisorModel === ''` 展示与选择均为「已禁用」（`t('model.disabled')`），`compactionModel === ''` 维持「使用主模型」。
- 在设置页修改或清除 `fastModel` / `compactionModel` 走就地 REST 持久化、不关闭设置页、在流式与 Goal 期间可用、仅热同步对应工作区运行时的 `Config`，并刷新 settings/providers 状态。
- 输入框 `/model --fast` 与 `/model --compaction` 斜杠命令行为保持兼容。
- Web Shell 设置页的 `model.reasoningEffort` 可选择并持久化 `'none'`（`Off` / `关闭`），且 TUI 仅档位选项保持不变。
- 辅助模型与 `modelFallbacks` 按钮展示可读模型名称与精简主机名、附完整 `title` 提示，并由 CSS `truncate` 处理溢出而非 24 字符硬截断。
