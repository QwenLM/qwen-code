# Web Shell 压缩模型设置与 `/model --compaction` 支持

[English](2026-12-13-web-shell-compaction-model.md) | [简体中文](2026-12-13-web-shell-compaction-model.zh-CN.md)

**状态：** 已实现（2026-12-13）

## 问题背景

Core（`ChatCompressionService`）与 CLI（`/model --compaction`）已经支持配置独立的 `compactionModel`（留空时回退到主会话模型），但 Web Shell 侧存在两处缺口：

1. **Settings → Model 缺失入口**：`compactionModel` 在 `settingsSchema.ts` 中标记为 `showInDialog: false`，且未加入 Daemon 的 `WEB_SHELL_SETTINGS` 白名单（`packages/cli/src/serve/routes/workspace-settings.ts`）、Web Shell 的 `SUB_DIALOG_KEYS`（`SettingsMessage.tsx`）和公开别名表 `SETTING_KEYS`（`settings.ts`）。与 `fastModel`、`visionModel`、`advisorModel`、`voiceModel`、`imageModel` 不同，用户无法在 Web Shell 设置面板查看或修改 `compactionModel`。
2. **`/model --compaction` 斜杠命令断链**：Web Shell 在 `packages/web-shell/client/App.tsx` 中拦截了 `/model`，但只处理了 `--fast`、`--voice`、`--vision`。在输入框敲 `/model --compaction`、`/model --compaction <model>` 或 `/model --compaction clear` 会直接落入 `sessionActions.setModel(...)`，被误当成切换主模型而报错。此外，CLI `modelCommand.ts` 的 `--compaction` 分支尚未解析 ACP 模型选项 ID（`modelId(authType)` / `qwen-route:v1:...`），且 `--compaction clear` 无条件调用 `config.setCompactionModel(undefined)`，在 user scope 仍有值时会造成运行态与磁盘有效值分裂。

## 设计决策：补齐配置级 `compactionModel`，不在输入框压缩气泡加单次选模型

本改动选择将 `compactionModel` 接入 **Settings → Model** 与 `/model --compaction`，而**不**在输入框上下文用量气泡（`ContextUsagePopover`）或右侧上下文面板（`ContextUsagePanel`）里增加单次指定模型的下拉框，原因如下：

1. **KV 提示词缓存复用**：`ChatCompressionService` 仅当压缩与主会话走同一模型路由（`sideQueryOnMainRoute === true`，见 `chat-compression-cache-sharing.zh-CN.md`）时才共享热缓存；切换到其他模型会强制走冷侧查询重算整段历史 prefill，往往反而更慢、未必更省。
2. **心智模型与交互一致性**：所有辅助模型（`fastModel`、`visionModel`、`advisorModel`、`voiceModel`、`imageModel`、`compactionModel`）都属于低频偏好，统一收口在 Settings → Model 与 `/model --<role>`；输入框气泡保持轻量非模态，兼顾桌面键盘与移动端触屏体验。
3. **小窗口降级预期**：当上下文负载超出所配压缩模型窗口时，`ChatCompressionService` 会自动降级回主模型并提示 warning。这一机制对持久化偏好合理，但对“刚刚在单次压缩按钮旁显式选中的模型”会造成“选了没生效”的困惑。
4. **命令与协议边界**：`/compress` 的参数位已绑定给 `customInstructions`（上限 2,000 字符）；Managed Web Shell 的压缩接口在服务端锁定会话模型与策略，不接收前端单次模型覆盖。

## 目标与范围边界

### 目标

- 在 Daemon 设置路由（`/workspace/settings` 与 `/workspaces/:workspace/settings`）放行 `compactionModel`，并具备与 `fastModel` 一致的 ACP 路由解析和凭证脱敏（`publicAuxModelSelectorValue`）。
- 在 Web Shell 的 Settings → Model 中将 `compactionModel` 渲染为模型选择行，支持 workspace / user 双作用域、次级工作区隔离，并在清除当前作用域能够真实回退到主模型时提供「使用主模型」默认选项。
- 在 Web Shell 中支持 `/model --compaction`（打开压缩模型选择器）以及带参命令（含 `clear` 与任意位置的 `--global` / `--project`）透传给 ACP。
- 在 CLI `modelCommand.ts` 的 `--compaction` 分支补齐 ACP 模型选项 ID 解析，并在 `--compaction clear` 后将运行态 `config.setCompactionModel(...)` 同步为清理后的有效合并值。
- 新增公开展示别名 `'setting:compaction-model'`，并在全部 5 套 Web Shell 语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）中补齐文案。

### 非目标

- 不在 `ContextUsagePopover`、`ContextUsagePanel` 或 `/compress` 中新增单次压缩模型选择器。
- 不修改 Managed Web Shell 的 `POST /api/agent/web-shell/v1/sessions/compress` 契约。
- 本次不新增 `/compress-fast` 的 UI 控件（如有需要另行规划）。

## 方案设计

### 1. Daemon 设置路由（`packages/cli/src/serve/routes/workspace-settings.ts`）

- 将 `'compactionModel'` 加入 `WEB_SHELL_SETTINGS`，使主路由 `/workspace/settings` 和工作区限定路由 `/workspaces/:workspace/settings` 均支持读、写与删除（`writableScopes: ['workspace', 'user']`）。`AUX_MODEL_SELECTOR_SETTING_KEYS` 已包含 `'compactionModel'`，读取、写入响应及 `settings_changed` 广播自动对内嵌 endpoint 凭证做脱敏。
- 扩展 `prepareSettingWrite()`：对 `'compactionModel'` 传入的 ACP 选项 ID（`qwen-route:v1:...` 或 `modelId(authType)`），同样通过 `resolveAcpFastModelSelector()` 按目标工作区已配置模型解析为精确持久化选择器，不可用时拒绝持久化并报错。

### 2. CLI `/model --compaction`（`packages/cli/src/ui/commands/modelCommand.ts`）

- 与 `--fast` 对齐：在调用 `resolveModelId()` 和 `preservedAuxModelSetting()` 之前，用 `resolveAcpFastModelSelector()` 解析 ACP 路由 ID 与 `modelId(authType)` 选项。
- 在 `--compaction clear` 分支落盘清除后，读取 `settings.merged?.compactionModel`（非空字符串则保留，否则 `undefined`）同步给 `config.setCompactionModel(...)`，避免仅清除 workspace 覆盖而 user 覆盖仍在时运行态与磁盘分叉。

### 3. Web Shell 设置、选择器与斜杠命令（`packages/web-shell/client/`）

- **公开展示别名**：在 `settings.ts` 的 `SETTING_KEYS` 中新增 `'setting:compaction-model': 'compactionModel'`。
- **设置行（`SettingsMessage.tsx`）**：将 `'compactionModel'` 加入 `SUB_DIALOG_KEYS`，有效值为 `''` 时显示 `t('model.useMain')`；行旁通用 Reset 按钮自动复用 `DELETE` 清除当前作用域覆盖。
- **子弹窗导航（`use-settings-panel-navigation.ts`）**：点击 `'compactionModel'` 行时按当前作用域和目标工作区打开 `setModelDialogMode('compaction')`。
- **模型选择弹窗（`ModelDialog.tsx`、`model-setting-target.ts`、`App.tsx`）**：
  - `ModelDialogMode`、`MODE_TITLE_KEY` 与 `providersEnabled` 新增 `'compaction'` 模式。
  - 将 `buildModelDialogCatalogs`、`buildCompactionPickerModels`、`matchAuxSlashModelCommand`、`settingsKeyToModelDialogMode`、`unsetModelSettingForTarget` 抽入 `settings/model-setting-target.ts`，确保 `App.tsx` 行数低于 TS 文件体积棘轮上限。
  - 仅在 `modelSettingScope === 'user' || !compactionUserScopeSet` 时在首行提供 `{ id: '', label: t('model.useMain') }`（保证该选项每次点击都真实回退到主模型，不会因继承 user 覆盖而产生误导）；选中该空 ID 占位行时隐藏 `ModelDialog` 底部空白详情栏。
  - 过滤 runtime-only 模型（`!model.isRuntime`），并对当前已保存但已不在目录中的值追加禁用占位行。
  - 统一 `fast` 与 `compaction` 选择逻辑：活跃主会话发送 `/model --compaction <id> --global|--project`（选中空 ID 时发送 `/model --compaction clear --global|--project`），同步落盘并立即更新运行中 ACP `Config`；非活跃会话或次级工作区则通过 `writeScopedModelSetting` / `unsetModelSettingForTarget` 落盘并刷新设置。
- **斜杠命令（`App.tsx`、`localCommands.ts`）**：
  - 更新 `/model` 的 `argumentHint` 为 `[--fast|--compaction|--voice|--vision] [<model>]`。
  - `/model --compaction` 打开 `compaction` 选择器（并清理 settings-owned 对话框键）；带参形式（`/model --compaction <arg>`、`/model --global|--project --compaction ...`）透传给 `submitPromptFromEditor`（忙时入队）；在 `!workspaceContextActive` 时提示工作区操作不可用。
- **多语言文案**：在 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 中补齐 `model.setCompaction`、`settings.label.compactionModel`、`settings.description.compactionModel`。

## 约束与风险

- **文件体积棘轮**：`packages/web-shell/client/App.tsx` 的棘轮上限为 31,354 行。通过将目录构建与命令匹配辅助函数抽入 `model-setting-target.ts`，改动后 `App.tsx` 行数低于改动前基线。
- **Workspace / User 双作用域语义**：当 User 作用域已配置 `compactionModel` 时，在 Workspace 作用域清除覆盖只会恢复继承 User 值，而非回退到主模型。因此该情形下弹窗不展示误导性的「使用主模型」行，用户仍可通过行旁 Reset 按钮删除工作区覆盖，或切至 User 作用域恢复主模型。

## 验证方案与验收标准

- **Daemon 路由测试**（`workspace-settings.test.ts`）：GET 返回带凭证脱敏的 `compactionModel`；POST 在主路由与工作区限定路由均能解析 ACP 路由 ID；不可用 ACP 路由拒写且零副作用；DELETE 可清除 `compactionModel`。
- **CLI 命令测试**（`modelCommand.test.ts`）：`--compaction` 支持 `qwen-route:v1:...` 与 `modelId(authType)` 解析、保留 endpoint pin、拒绝不可用 ACP 路由；`--compaction clear --project` 在存在 user 覆盖时将运行态同步为合并后的 user 值。
- **Web Shell 单元与组件测试**：覆盖 `settings.test.ts`、`model-setting-target.test.ts`、`use-settings-panel-navigation.test.ts`、`ModelDialog.test.tsx`、`SettingsMessage` 行渲染、`AppCompactionModel.test.tsx` 以及 `i18n.test.ts`（含 `zh-TW` 繁简字形检查）。
- **仓库门禁**：`npm run build`、`npm run typecheck`、`npm run lint`、`node scripts/ts-file-size-ratchet.mjs`，以及基于真实构建产物的 `/workspace/settings` + `/model --compaction` 端到端冒烟验证。
