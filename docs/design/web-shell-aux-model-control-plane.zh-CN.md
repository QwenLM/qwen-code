# Web Shell 辅助模型设置控制面迁移设计

[English](web-shell-aux-model-control-plane.md) | [简体中文](web-shell-aux-model-control-plane.zh-CN.md)

状态：实现中（基于 #21321 的后续增量）
日期：2026-12-20

## 问题陈述

此前 Web Shell 在主工作区存在活跃会话时，修改 `fastModel` 和 `compactionModel` 是通过在当前会话里调用 `sendPrompt` 发送 `/model --fast ...` 或 `/model --compaction ...` 聊天命令来完成的。这种做法把工作区/用户级配置变更强绑到会话数据面轮次上，带来了五类缺陷：

1. 当前会话处于流式响应、存在在途请求或受 Goal 门控时，用户无法修改配置。
2. 在设置页中选择模型会强制调用 `closePanel()` 关闭设置面板，打断连续配置，并把斜杠命令轮次注入聊天时间线（在无会话时甚至会自动创建一个空白废弃会话）。
3. `modelCommand.ts` 只更新了执行命令的那**单个会话**内存中的 `Config` 实例（`config.setFastModel` / `config.setCompactionModel`）。同工作区其他存活会话、`--global`（`user` 作用域）下的其他工作区会话，以及其他已连接浏览器标签页（依赖 `settings_changed` SSE）都会停留在旧值。
4. `fastModel` 和 `compactionModel` 与同组辅助模型（`imageModel`、`visionModel`、`voiceModel`、`advisorModel`）行为割裂，后者均已走 REST 控制面。
5. 即便在 REST 路径上，也存在两处遗漏：
   - `visionModel` 在 schema 中声明 `requiresRestart: false`，但 `workspace-settings.ts` 与 `acpAgent.ts` / `Session.ts` 在热重载时从未调用 `config.setVisionModel`。
   - `prepareSettingWrite` 处理 `fastModel` 和 `compactionModel` 时，没有同步落盘 `modelProviders['qwen-subscription']` 元数据快照，也没有校验订阅场景适用性及 `fastOnly` 约束。

## #21321 合入后的现状

PR #21321（`feat(web-shell,serve,sdk): overhaul Model settings ...`）已于 2026-12-20 合入 `main`，已覆盖：

- 设置页发起的 `fastModel` / `compactionModel` 选择已通过 REST 落盘（`handleAuxCommandModelSelect` 中的 `invokedFromSettings` 分支）。
- `workspace-settings.ts` 已具备泛化的 `syncAuxModel(scope, key, routeLabel)` 辅助函数与 `LIVE_RELOAD_AUX_MODEL_KEYS`（目前包含 `imageModel`、`fastModel`、`compactionModel`——**未含 `visionModel`**）。
- `acpAgent.ts`（三处重载点）和 `Session.reloadModelProvidersFromDisk()` 已调用 `config.setFastModel(...)` 和 `config.setCompactionModel(...)`。

本 PR 保留 #21321 的全部行为，并补齐剩余缺口：

- `packages/web-shell/client/App.tsx`：`handleAuxCommandModelSelect` 在非设置页发起的路径（`invokedFromSettings` 为 false）仍回退到 `sendPrompt('/model --fast ...')` / `sendPrompt('/model --compaction ...')`；聊天框带参命令 `/model --fast <arg>` 与 `/model --compaction <arg>` 也仍通过 `sendPrompt` 提交。
- `LIVE_RELOAD_AUX_MODEL_KEYS` 漏掉 `visionModel`，`acpAgent.ts` / `Session.ts` 未调用 `config.setVisionModel(...)`，且 `POST /workspaces/:workspace/settings/vision-bridge` 落盘 `visionModel` 后未触发 `reloadModelProviders`。
- `prepareSettingWrite` 处理 `fastModel` / `compactionModel` 仍只做旧版 ACP route 解析：`fastModel` 不允许 `fastOnly` 模型，`compactionModel` 未拒绝 `fastOnly` 及非对话模型，未做 `qwen-subscription` 场景校验，也未写入伴随 `modelProviders['qwen-subscription']` 快照。

## 目标

1. Web Shell 中所有 `fastModel` 和 `compactionModel` 修改——无论是设置页弹窗还是聊天框输入 `/model --fast` / `/model --compaction`——统一改走 daemon REST 设置接口，彻底移除 `sendPrompt` 路径。
2. 所有无需重启的辅助模型（`imageModel`、`fastModel`、`compactionModel`、`visionModel`）在落盘或清除后统一热同步到运行中的 ACP 运行时与会话，覆盖主路由、`user` 作用域兄弟工作区路由、工作区限定路由以及 `POST /workspaces/:workspace/settings/vision-bridge`。
3. 保持严格的多工作区隔离：非主工作区活跃会话下的工作区作用域写入 fail-closed 地路由到 `/workspaces/:workspace/settings`，绝不静默回退到主运行时。
4. 将 REST 侧的 `fastModel` / `compactionModel` 解析校验与 `modelCommand.ts` 对齐：`fastModel` 支持 `fastOnly` 模型，`fastModel` / `compactionModel` 拒绝 `fastOnly`（compaction）及非对话模型，在具备订阅场景元数据时校验 `qwen-subscription` 场景资格，并在选中订阅模型时原子化同步写入 `modelProviders['qwen-subscription']` 快照。

## 范围边界

范围内：

- Daemon 设置路由（`POST`/`DELETE /workspace/settings`、`POST`/`DELETE /workspaces/:workspace/settings`、`POST /workspaces/:workspace/settings/vision-bridge`）及辅助模型写入准备辅助模块。
- ACP agent 与会话热重载路径（`acpAgent.ts`、`Session.ts`）。
- Web Shell 设置页与聊天框 `/model --fast` / `/model --compaction` 处理（`App.tsx`、`model-setting-target.ts`、`use-voice-model-setting-reset.ts`、`voice-workspace-target.ts`）。

范围外（后续工作）：

- 将 `general.outputLanguage` 从 `sendPrompt('/language output ...')` 迁移到控制面（涉及重写 `output-language.md` 与跨运行时刷新系统指令）。
- 为 `advisorModel` 增加热重载（其 schema 声明 `requiresRestart: true` 且涉及工具注册表变更）。
- 在既有 REST 路由之外新增 `modelProviders` 配置编辑能力。

## 方案设计

### 1. 辅助模型写入准备模块（`packages/cli/src/serve/aux-model-setting-write.ts`）

新增独立 serve 模块，导出 `LIVE_RELOAD_AUX_MODEL_KEYS`（`imageModel`、`videoModel`、`fastModel`、`compactionModel`、`visionModel`）与 `resolveAuxModelSettingWrites`：

- 基于 `ModelsConfig`（构造时自动加载缓存的订阅模型与场景目录）解析 ACP route / picker 格式（`qwen-route:v1:...` 或 `<id>(<authType>)`）。
- 将纯选择器（裸 `<id>` 或冒号 `<authType>:<id>`，可带 `\0<baseUrl>` 端点钉住）在已配置模型中做唯一匹配并校验能力/场景资格，未知、歧义或不合格的值会被拒绝而不再透传；裸订阅模型 ID 规范化为 `qwen-subscription:<id>\0<baseUrl>` 并附带伴随写入工厂，订阅选择器落盘前去除首尾空白，零/多匹配的 `qwen-subscription:<id>` 选择器同样拒绝。以裸 ID 或冒号形式重选已钉住的模型时，仅当已持久化 `\0<baseUrl>` 仍指向匹配端点时保留该钉住，否则按当前匹配端点重新钉住，并用该端点消解同 ID 多端点歧义。
- `fastModel` 允许 `fastOnly` 模型，拒绝 `isRuntimeModel`、`visionOnly`、`voiceOnly`、`imageOnly` 模型；`compactionModel` 额外拒绝 `fastOnly` 模型，同时支持仅限 `compaction` 场景的订阅模型（`subscriptionChatModel: false`、`subscriptionScenes: ['compaction']`）。
- 对 `qwen-subscription` 模型（无论是 ACP picker ID 还是 `qwen-subscription:<id>` 选择器），在存在 `subscriptionScenes` 时校验对应场景（`fast` 或 `compaction`），并通过 `buildSubscriptionModelProviders` 准备伴随写入工厂（`modelProviders['qwen-subscription']`，在提交时基于锁内 fresh 设置重算），保证重启后元数据不丢失且并发供应商更新不会被覆盖。
- 返回 `{ persistedValue, companionWriteFactory? }`；调用方继续用 `publicAuxModelSelectorValue` 在响应与 SSE 广播中剔除 URL 凭据信息。

### 2. Daemon 设置路由与热同步（`workspace-settings.ts`、`server.ts`）

- 在主路由与工作区限定路由的变更处理器中统一使用共享的 `LIVE_RELOAD_AUX_MODEL_KEYS`（现已包含 `visionModel` 与 `videoModel`）。
- 为 `WorkspaceSettingsRouteDeps` 增加接受 `WorkspaceSettingsWrites`（数组或 `(fresh: LoadedSettings) => WorkspaceSettingsWrite[]`）的 `persistSettings`；主路由由 `server.ts` 传入 `deps.persistSettings`，限定路由原本已传入。
- 新增 `prepareSettingWrites`（返回 `{ persistedValue, publicValue, companionWriteFactory? }`），保留 `prepareSettingWrite` 作为兼容包装。
- 新增 `persistSettingWithCompanions`：当 `companionWriteFactory` 存在时，向 `persistSettings` 传入函数形式写入 `(fresh) => [...companionWriteFactory(fresh), { scope, key, value }]`，使订阅供应商数组在设置锁内基于 fresh 设置重算，且两个键原子落盘；当缺少 `persistSettings` 时显式报错拒绝伴随写入，而非退化为非原子顺序写入。解包 `WorkspaceSettingsPartialPersistError` 以正确识别代际关闭错误。
- 在落盘后，对 `LIVE_RELOAD_AUX_MODEL_KEYS` 中的全部键在以下三类入口触发热重载：
  - `POST` / `DELETE /workspace/settings`（`user` 作用域经 `syncModelProvidersRuntime` 扇出到全部工作区运行时，`workspace` 作用域仅同步主运行时）。
  - `POST` / `DELETE /workspaces/:workspace/settings`（严格隔离到已解析的目标工作区运行时）。
  - `POST /workspaces/:workspace/settings/vision-bridge`（严格隔离到已解析的目标工作区运行时）。
- 主路由与工作区限定路由在热重载前广播 `settings_changed`；`vision-bridge` 路由先执行热重载与同步后的代际检查，只有该检查通过才广播，因此代际关闭的同步会返回 HTTP 503 且不广播。
- 若热同步返回失败或抛错（`WorkspaceGenerationClosedError` 除外，该错误返回 HTTP 503），保留已落盘结果并在响应中返回 `requiresRestart: true`。

### 3. ACP 运行时同步（`acpAgent.ts`、`Session.ts`）

保留 #21321 的 `setFastModel` / `setCompactionModel` 调用，并在全部四处重载点补齐 `setVisionModel`（`reloadConfig`、`workspaceReload`、会话启动终态重载以及 `Session.reloadModelProvidersFromDisk`）：

```ts
config.setFastModel?.(merged.fastModel);
config.setCompactionModel?.(merged.compactionModel);
config.setVisionModel?.(merged.visionModel);
await config.setImageModel(merged.imageModel);
```

### 4. Web Shell 控制面统一

- 在 `use-voice-model-setting-reset.ts` 的 `RoutedModelWriteKey` 与 `voice-workspace-target.ts` 的 `unsetTargetedModelSetting` 中纳入 `'fastModel'` 和 `'compactionModel'`，确保非主工作区活跃会话保持 fail-closed 隔离路由。
- 在 `targetedWorkspaceSettings` 中按需用 `qualifiedWorkspaceSettings` 的 `fastModel` / `compactionModel` 覆盖主工作区条目（并在覆盖数据未就绪时隐藏主工作区条目），确保非主工作区活跃会话读到并修改自身的工作区覆盖值。
- 在 `readCurrentModelSettings` 中从 `visionSource` 读取 `fastModel` / `compactionModel`，使限定工作区覆盖生效。
- 在 `model-setting-target.ts` 中原地升级 `matchAuxSlashModelCommand`，不再返回 `submit-prompt`，而是结构化解析 `--fast` / `--compaction`、任意位置的 `--project` / `--global`、作用域冲突校验、`clear`（unset）、无参打开弹窗以及带模型参数的直接写入。
- 移除 `App.tsx` 中 `handleAuxCommandModelSelect` 的 `sendPrompt`、`blockCommand()` 与 `closePanel()` 分支；抽取 `runAuxModelSettingWrite` 共享写入后的重启提示、重载与错误上报逻辑。无论是弹窗选择还是聊天框带参命令，均走 REST 落盘、刷新设置与（对 `fastModel`）模型目录，在热同步降级时展示 `requiresRestart` 提示，且永不创建废弃会话或污染对话流。
- 工作区限定会话中的聊天框选择器写入经 `writeModelSetting` 路由（由 `mainVoiceTarget` 解析活跃目标）并刷新目标/限定工作区设置快照；设置页的次级选择器继续按 `modelSettingWorkspaceCwd` 路由。命令打开选择器时会清除陈旧的设置页工作区目标与作用域。
- 在所有路径（设置页与聊天框 `/model --fast`）保留 #21321 引入的 `reloadProviders` / `settingsCatalogProviders.reload` 刷新逻辑。
- 允许 standalone 会话在项目工作区能力不可用时仍执行 `/model --global --fast|--compaction` 的用户作用域写入；工作区作用域的辅助模型写入仍以 `session.workspaceActionUnavailable` fail-closed 拒绝。

## 设计决策与理由

- **在 #21321 之上叠加而非替换**：#21321 已引入 `syncAuxModel(scope, key, routeLabel)` 与设置页 REST 写入。本改动沿用其结构，为 `LIVE_RELOAD_AUX_MODEL_KEYS` 补上 `visionModel`，在不破坏现有 `persistSetting` 调用方的前提下增加 `persistSettings` 函数形式伴随写入（设置锁内重算），并移除剩余的聊天框 `sendPrompt` 分支。
- **复用 `reloadModelProviders` 做热同步**：`imageModel` 已在主工作区、兄弟工作区和限定工作区三条路径验证过该 RPC 的生命周期与代际守卫，复用它能把协议变更降到最低并自动覆盖全部存活和初始化中的会话。
- **同步收口聊天框 `/model --fast` / `/model --compaction`**：Web Shell 里的 `/model --vision` 与 `/model --voice` 早已直接走 REST。将 `--fast` 与 `--compaction` 对齐后，彻底消除了同一弹窗内不同入口行为分裂的问题。

## 约束与风险

- **文件体积棘轮**：`App.tsx`、`acpAgent.ts`、`Session.ts`、`server.ts` 均超过 5,000 行（净增硬上限 `+30` 行），`workspace-settings.ts` 需保持在 2,000 行以内。将写入准备抽到 `aux-model-setting-write.ts`、命令解析放到 `model-setting-target.ts`，可确保所有大文件均在预算之内。
- **Serve 边界**：`packages/cli/src/serve/aux-model-setting-write.ts` 仅从 `@qwen-code/qwen-code-core`、`@qwen-code/settings`、`@qwen-code/serve/support` 及 serve 内部相对模块导入。
- **非受信任工作区**：工作区作用域写入继续由 daemon 返回 HTTP 403（`untrusted_workspace`）；`--global`（`user`）作用域写入保持可用。
- **订阅模型发现**：REST 解析基于已持久化/合并的 `modelProviders`（缓存的订阅条目），看不到尚未持久化的运行时动态发现模型；这类模型仍可通过 `/model --fast` / `/model --compaction` 斜杠命令路径生效。
- **i18n**：复用既有键（`model.invalidOption`、`settings.requiresRestart`、`session.workspaceActionUnavailable`）与既有 `Failed to switch <label>` 错误文案，不增加语言包与导出渲染器体积。

## 验证计划

1. 单元测试：
   - `packages/cli/src/serve/aux-model-setting-write.test.ts`：ACP route 解析、`fastOnly` 在 `fastModel` 放行与 `compactionModel` 拒绝、`visionOnly`/`voiceOnly`/`imageOnly`/`isRuntimeModel` 拒绝、裸 ID 与冒号选择器校验（资格、未知、歧义、冒号原样落盘、端点钉住保留、过期钉住刷新与钉住消歧）、裸订阅规范化、订阅选择器去空白落盘、未匹配订阅选择器拒绝、无场景订阅 `subscriptionChatModel` 回退、`qwen-subscription` 场景校验与伴随工厂基于 fresh 设置重算。
   - `packages/cli/src/serve/routes/workspace-settings.aux-model-validation.test.ts`：REST 路由拒绝不合格/未知裸 ID 与未匹配订阅选择器，以及裸订阅 ID 的规范化与伴随快照落盘。
   - `packages/cli/src/serve/server.aux-model-settings.test.ts`：`createServeApp` 主路由接线将订阅 `fastModel` 选择的函数式伴随写入转发给 `deps.persistSettings`。
   - `packages/cli/src/serve/routes/workspace-settings.test.ts` 与 `workspace-settings.unset.test.ts`：`fastModel`、`compactionModel`、`visionModel` 与 `vision-bridge` 在主路由/限定路由 set/unset 下的热同步、同步失败或异常时的降级 `requiresRestart: true`、`vision-bridge` 代际关闭与同步后代际守卫的 503 且不广播、订阅原子落盘、函数形式锁内重算保留并发供应商条目、缺少 `persistSettings` 时拒绝写入，以及 `WorkspaceSettingsPartialPersistError` 解包为 503 且不广播。
   - `packages/cli/src/acp-integration/acp-agent-aux-model-reload.test.ts`、`acp-agent-approval-reload.test.ts`、`session-aux-model-reload.test.ts` 与 `session-lifecycle.test.ts`：验证重载路径真实调用了 `setFastModel`、`setCompactionModel`、`setVisionModel`。
   - `packages/web-shell/client/settings/model-setting-target.test.ts`、`AppCompactionModel.test.tsx`、`AppVoiceAndSettings*.test.tsx`、`AppNavigationAndSkills.test.tsx`：验证零 `sendPrompt`、设置面板不关闭、流式与 Goal 门控下正常生效、不创建废弃会话、聊天框选择器的次工作区隔离、陈旧设置页目标清除、限定工作区辅助模型覆盖/剥离读取、standalone 用户作用域写入、非法选项提示，以及带参数 `/model --fast` / `/model --compaction` 走 REST。
2. 静态与构建门禁：`npm run build`、`npm run typecheck`、`node scripts/check-serve-boundary.mjs`、`node scripts/ts-file-size-ratchet.mjs`、`eslint`、`oxlint --deny-warnings`、`prettier --check`。
3. 打包后真实环境验证：在隔离 `HOME` 下启动打包后的 `qwen serve`，实测通过 REST 修改 `fastModel`、`compactionModel`、`visionModel` 后磁盘持久化、`settings_changed` SSE 广播以及存活 ACP 会话内存配置即时生效，且不产生聊天轮次；并在真实浏览器中验证聊天框 `/model --fast` / `/model --compaction` 不产生任何 prompt 请求。

## 验收标准

- 在 Web Shell 设置页或聊天框（`/model --fast` / `/model --compaction`）修改辅助模型时，不再调用 `sendPrompt`、不再关闭设置面板、不再自动创建空白会话，且在流式输出或 Goal 激活期间可正常保存。
- 通过主设置路由、工作区限定设置路由或 `vision-bridge` 路由设置/清除 `fastModel`、`compactionModel`、`visionModel`、`videoModel`、`imageModel` 时，均会触发 ACP 热同步并更新存活会话内存配置；热同步失败时返回 `requiresRestart: true`。
- 通过 REST 为 `fastModel` 或 `compactionModel` 选中 `qwen-subscription` 模型时，会校验场景适用性并将元数据快照原子写入 `modelProviders['qwen-subscription']`。
- 所有单测、类型检查、构建、serve 边界守卫、文件体积棘轮、lint/格式检查与真实打包 daemon 验证全部通过。
