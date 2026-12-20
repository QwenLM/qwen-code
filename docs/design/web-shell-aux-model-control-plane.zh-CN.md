# Web Shell 辅助模型设置控制面迁移设计

[English](web-shell-aux-model-control-plane.md) | [简体中文](web-shell-aux-model-control-plane.zh-CN.md)

状态：提案 / 实现中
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

## 现状

- `packages/web-shell/client/App.tsx`：`handleAuxCommandModelSelect` 在 `workspaceContextActive` 且非次工作区场景下通过 `sendPrompt` 发送 `/model --fast ...` / `/model --compaction ...`；聊天框直接输入带参数的 `/model --fast <arg>` 与 `/model --compaction <arg>` 同样走 `sendPrompt`。
- `packages/cli/src/serve/routes/workspace-settings.ts`：只有 `imageModel` 会在落盘后触发 `syncImageModel` / `reloadModelProviders`；`POST /workspaces/:workspace/settings/vision-bridge` 写入 `visionModel` 后未触发运行时重载。
- `packages/cli/src/acp-integration/acpAgent.ts` 与 `packages/cli/src/acp-integration/session/Session.ts`：热重载路径只调用了 `config.setImageModel(...)`，未同步 `config.setFastModel(...)`、`config.setCompactionModel(...)` 和 `config.setVisionModel(...)`。

## 目标

1. Web Shell 中所有 `fastModel` 和 `compactionModel` 修改——无论是设置页弹窗还是聊天框输入 `/model --fast` / `/model --compaction`——统一改走 daemon REST 设置接口，彻底移除 `sendPrompt` 路径。
2. 所有无需重启的辅助模型（`imageModel`、`fastModel`、`compactionModel`、`visionModel`）在落盘后统一热同步到运行中的 ACP 运行时与会话，覆盖主路由、`user` 作用域兄弟工作区路由、工作区限定路由以及 `POST /workspaces/:workspace/settings/vision-bridge`。
3. 保持严格的多工作区隔离：非主工作区活跃会话下的工作区作用域写入 fail-closed 地路由到 `/workspaces/:workspace/settings`，绝不静默回退到主运行时。
4. 将 REST 侧的 `fastModel` / `compactionModel` 解析校验与 `modelCommand.ts` 对齐：`fastModel` 支持 `fastOnly` 模型、`compactionModel` 拒绝 `fastOnly`、在具备订阅场景元数据时校验 `qwen-subscription` 场景资格，并在选中订阅模型时原子化同步写入 `modelProviders['qwen-subscription']` 快照。

## 范围边界

范围内：

- Daemon 设置路由（`POST`/`DELETE /workspace/settings`、`POST`/`DELETE /workspaces/:workspace/settings`、`POST /workspaces/:workspace/settings/vision-bridge`）及辅助模型写入准备辅助模块。
- ACP agent 与会话热重载路径（`acpAgent.ts`、`Session.ts`）。
- Web Shell 设置页与聊天框 `/model --fast` / `/model --compaction` 处理（`App.tsx`、`model-setting-target.ts`、`use-voice-model-setting-reset.ts`、`voice-workspace-target.ts`）。

范围外（后续工作）：

- 将 `general.outputLanguage` 从 `sendPrompt('/language output ...')` 迁移到控制面（涉及重写 `output-language.md` 与跨运行时刷新系统指令）。
- 为 `advisorModel` 增加热重载（其 schema 声明 `requiresRestart: true` 且涉及工具注册表变更）。
- 用新的专用 aux-only ACP RPC 替换 `reloadModelProviders`（复用 `reloadModelProviders` 可保持协议最简，且已完整覆盖所有存活会话和初始化中的配置）。

## 方案设计

### 1. 辅助模型写入准备模块（`packages/cli/src/serve/aux-model-setting-write.ts`）

将辅助模型选择器解析与 `LIVE_RELOAD_AUX_MODEL_KEYS` 集合（`imageModel`、`fastModel`、`compactionModel`、`visionModel`）抽离到独立 serve 模块：

- 基于 `ModelsConfig`（构造时自动加载缓存的订阅模型与场景目录）解析 ACP route / picker 格式（`qwen-route:v1:...` 或 `<id>(<authType>)`）。
- `fastModel` 允许 `fastOnly` 模型，拒绝 `isRuntimeModel`、`visionOnly`、`voiceOnly`、`imageOnly` 模型；`compactionModel` 额外拒绝 `fastOnly` 模型，同时支持仅限 `compaction` 场景的订阅模型（`subscriptionChatModel: false`、`subscriptionScenes: ['compaction']`）。
- 对 `qwen-subscription` 模型（无论是 ACP picker ID 还是 `qwen-subscription:<id>` 选择器），在存在 `subscriptionScenes` 时校验对应场景（`fast` 或 `compaction`），并通过 `buildSubscriptionModelProviders` 生成伴随写入 `modelProviders['qwen-subscription']`，保证重启后元数据不丢失。
- 返回 `{ persistedValue, publicValue, companionWrites }`，响应与 SSE 广播中的 `publicValue` 均剔除 URL 凭据信息。

### 2. Daemon 设置路由与热同步（`workspace-settings.ts`、`server.ts`）

- 将 `syncImageModel` 泛化为 `syncAuxModel(key, scope, mode)`（同时保留 `syncImageModel` 作为 `imageModel` 的向后兼容回退）。
- 当 `companionWrites.length > 0` 且注入了 `persistSettings` 时，在单次 `persistSettings` 锁内原子持久化 `modelProviders['qwen-subscription']` 与目标辅助模型键；其余场景保持既有 `persistSetting` 调用路径。
- 在落盘并广播 `settings_changed` 后，对 `LIVE_RELOAD_AUX_MODEL_KEYS` 中的全部键在以下三类入口触发热重载：
  - `POST` / `DELETE /workspace/settings`（`user` 作用域经 `syncModelProvidersRuntime` 扇出到全部工作区运行时，`workspace` 作用域仅同步主运行时）。
  - `POST` / `DELETE /workspaces/:workspace/settings`（严格隔离到已解析的目标工作区运行时）。
  - `POST /workspaces/:workspace/settings/vision-bridge`（严格隔离到已解析的目标工作区运行时）。
- 若热同步返回失败或抛错（`WorkspaceGenerationClosedError` 除外，该错误返回 HTTP 503），保留已落盘结果并在响应中返回 `requiresRestart: true`。

### 3. ACP 运行时同步（`acpAgent.ts`、`Session.ts`）

在全部四处模型/工作区重载点（`reloadModelProviders` 的 `reloadConfig`、`workspaceReload`、会话启动终态重载以及 `Session.reloadModelProvidersFromDisk`）统一同步：

```ts
config.setFastModel?.(merged.fastModel);
config.setCompactionModel?.(merged.compactionModel);
config.setVisionModel?.(merged.visionModel);
await config.setImageModel(merged.imageModel);
```

### 4. Web Shell 控制面统一

- 在 `use-voice-model-setting-reset.ts` 的 `RoutedModelWriteKey` 与 `voice-workspace-target.ts` 的 `unsetTargetedModelSetting` 中纳入 `'fastModel'` 和 `'compactionModel'`，确保非主工作区活跃会话保持 fail-closed 隔离路由。
- 在 `targetedWorkspaceSettings` 中存在 `qualifiedWorkspaceSettings` 时覆盖 `fastModel` 与 `compactionModel`，确保非主工作区活跃会话读到并修改自身的工作区覆盖值。
- 在 `model-setting-target.ts` 中原地升级 `matchAuxSlashModelCommand`，不再返回 `submit-prompt`，而是结构化解析 `--fast` / `--compaction`、任意位置的 `--project` / `--global`、作用域冲突校验、`clear`（unset）、无参打开弹窗以及带模型参数的直接写入。
- 移除 `App.tsx` 中 `handleAuxCommandModelSelect` 的 `sendPrompt`、`blockCommand()` 与 `closePanel()` 分支。无论是弹窗选择还是聊天框带参命令，均走 REST 落盘、刷新设置、在热同步降级时展示 `requiresRestart` 提示，且永不创建废弃会话或污染对话流。

## 设计决策与理由

- **复用 `reloadModelProviders` 做热同步**：`imageModel` 已在主工作区、兄弟工作区和限定工作区三条路径验证过该 RPC 的生命周期与代际守卫，复用它能把协议变更降到最低并自动覆盖全部存活和初始化中的会话。
- **同步收口设置页与聊天框 `/model --fast` / `/model --compaction`**：Web Shell 里的 `/model --vision` 与 `/model --voice` 早已直接走 REST。将 `--fast` 与 `--compaction` 对齐后，彻底消除了同一弹窗内不同入口行为分裂的问题。
- **保持 `prepareSettingWrite` 向后兼容**：无订阅伴随写入时继续走既有 `persistSetting` 调用形态并保留 `syncImageModel` 回退，最大限度避免破坏既有路由单测与调用方。

## 约束与风险

- **文件体积棘轮**：`App.tsx`、`acpAgent.ts`、`Session.ts`、`server.ts` 均超过 5,000 行（净增硬上限 `+30` 行），`workspace-settings.ts` 需保持在 2,000 行以内。将写入准备抽到 `aux-model-setting-write.ts`、命令解析放到 `model-setting-target.ts`，可使 `App.tsx` 净减行数且所有大文件均远低于红线。
- **Serve 边界**：`packages/cli/src/serve/aux-model-setting-write.ts` 仅从 `@qwen-code/qwen-code-core`、`@qwen-code/settings`、`@qwen-code/serve/support` 导入，不触碰 CLI 私有模块。
- **非受信任工作区**：工作区作用域写入继续由 daemon 返回 HTTP 403（`untrusted_workspace`）；`--global`（`user`）作用域写入保持可用。
- **导出渲染器体积与多语言一致性**：全部复用既有 i18n 键（`model.setFast`、`model.setCompaction`、`model.invalidOption`、`settings.requiresRestart`、`session.workspaceActionUnavailable`），不增加语言包和导出产物体积。

## 验证计划

1. 单元测试：
   - `packages/cli/src/serve/aux-model-setting-write.test.ts`：ACP route 解析、`fastOnly` 在 `fastModel` 放行与 `compactionModel` 拒绝、`qwen-subscription` 场景校验与伴随 `modelProviders['qwen-subscription']` 写入、凭据脱敏。
   - `packages/cli/src/serve/routes/workspace-settings.test.ts` 与 `workspace-settings.unset.test.ts`：`fastModel`、`compactionModel`、`visionModel` 与 `vision-bridge` 在主路由/限定路由 set/unset 下的热同步、降级 `requiresRestart: true` 以及订阅原子落盘。
   - `packages/cli/src/acp-integration/acp-agent-approval-reload.test.ts`（及相关重载测试）：验证重载路径真实调用了 `setFastModel`、`setCompactionModel`、`setVisionModel`。
   - `packages/web-shell/client/settings/model-setting-target.test.ts`、`AppCompactionModel.test.tsx`、`AppVoiceAndSettings*.test.tsx`、`AppNavigationAndSkills.test.tsx`：验证零 `sendPrompt`、设置面板不关闭、流式与 Goal 门控下正常生效、不创建废弃会话、次工作区隔离，以及带参数 `/model --fast` / `/model --compaction` 走 REST。
2. 静态与构建门禁：`npm run build`、`npm run typecheck`、`node scripts/check-serve-boundary.mjs`、`node scripts/ts-file-size-ratchet.mjs`。
3. 打包后真实环境验证：在隔离 `HOME` 下启动打包后的 `qwen serve`，实测通过 REST 修改 `fastModel`、`compactionModel`、`visionModel` 后磁盘持久化、`settings_changed` SSE 广播以及存活 ACP 会话内存配置即时生效，且不产生聊天轮次。

## 验收标准

- 在 Web Shell 设置页或聊天框（`/model --fast` / `/model --compaction`）修改辅助模型时，不再调用 `sendPrompt`、不再关闭设置面板、不再自动创建空白会话，且在流式输出或 Goal 激活期间可正常保存。
- 通过主设置路由、工作区限定设置路由或 `vision-bridge` 路由设置/清除 `fastModel`、`compactionModel`、`visionModel`、`imageModel` 时，均会触发 ACP 热同步并更新存活会话内存配置；热同步失败时返回 `requiresRestart: true`。
- 通过 REST 为 `fastModel` 或 `compactionModel` 选中 `qwen-subscription` 模型时，会校验场景适用性并将元数据快照原子写入 `modelProviders['qwen-subscription']`。
- 所有单测、类型检查、构建、serve 边界守卫、文件体积棘轮与真实打包 daemon 验证全部通过。
