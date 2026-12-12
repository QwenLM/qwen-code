# Web Shell 左侧栏会话重命名 AI 生成标题

> 语言：[English](./2026-12-10-web-shell-rename-ai-title.md) | 中文

## 背景与动机

目前在 Web Shell 左侧栏重命名会话时，用户只能纯手动输入标题，尽管核心层已经具备基于快速模型的会话标题生成能力（`tryGenerateSessionTitle`），交互式 CLI 也提供了 `/rename --auto`。

这带来了三个实际体验缺口：

1. 首条较短的单行输入（4–40 字符）会在发送时被 `titleFromPrompt` 直接作为 `initialDisplayName` 写入 `custom_title`，从而抑制后台自动生成标题，即便首条消息只是泛泛的指令。
2. 后台自动标题强依赖显式配置的 `fastModel`（默认未配置），且每个会话仅锚定开头运行一次，长会话主题漂移后标题很快过时。
3. 在 Web Shell（尤其是移动端触摸视口）整理多个并行会话时，缺少按需重新概括会话标题的便捷入口。

## 目标与非目标

### 目标

- 在 Web Shell 左侧栏重命名入口内提供按需 AI 生成标题按钮（桌面端活跃/归档行内编辑 `SessionRenameEditor`，以及移动端触摸重命名与独立会话弹窗 `SessionRenameDialog`）。
- 生成结果回填到重命名输入框并聚焦选中文本，用户可直接回车/点击保存、手动微调或重新生成；绝不静默覆盖已有标题。
- 同时支持内存中的活跃会话和磁盘上的冷会话/归档会话，对冷会话与归档会话采用只读方式解析转录，不拉起完整 ACP 会话、不修改会话状态。
- 用户显式触发时优先使用 `fastModel`，未配置时回退至工作区/会话主模型；后台自动标题与交互式 `/rename` 保持原有仅用 fast model 的语义不变。
- 新增 `session_title_suggestion` daemon 能力位，使 Web Shell 在旧版 daemon 或不支持的会话类型（如 `qwen-live`、Managed 会话）上自动隐藏该按钮。

### 非目标

- 不在会话右键菜单或移动端 Action Sheet 中额外增加顶级“AI 重命名”菜单项。
- 本次不修改后台 `maybeTriggerAutoTitle()` 触发策略或 `titleFromPrompt` 行为。
- 不为 Managed 服务端或远程 Host 新增标题生成接口。

## 架构与设计

### 1. Core 层（`packages/core/src/services/sessionTitle.ts`）

- 新增导出 `extractSessionTitleInputs(records: readonly ChatRecord[])`，从持久化 JSONL 记录构造 `{ history, userDisplayTexts, modPromptKeys }`。`MAX_TITLE_TAIL_RECORDS = 400` 严格限制转换为 API 历史的记录数；提示词投影独立保留最近 `MAX_TITLE_USER_DISPLAY_TEXTS` 条用户提示，包括位于历史尾窗之前的提示。因此，超长 agentic 回合不会丢弃更早的提示，也不会因输入只剩 assistant 记录而失败闭合。提示词与 Mod 顺序跨越压缩边界保持，展示文本规则与 `ChatRecordingService` 一致。仅在有界历史没有可用用户文本时，缺失 `displayText` 的旧普通用户记录才回退到其原始可见文本；其它普通原始记录和 tool_result 不会被伪造为展示提示。
- 新增导出 `tryGenerateSessionTitleFromHistory(config, history, abortSignal, options)`，支持 `{ preferOpening?, userDisplayTexts?, modPromptKeys?, allowMainModelFallback? }`：
  - 当 `allowMainModelFallback` 为 `true` 时，模型解析优先使用 `config.getFastModel()`，未配置时回退到 `config.getModel()`。
  - 在允许回退的情况下若两者均为空，返回 `{ ok: false, reason: 'no_model' }`。
  - 既有 `tryGenerateSessionTitle` 委托给 `tryGenerateSessionTitleFromHistory`（`allowMainModelFallback: false`），完全保持现有调用方与行为兼容。

### 2. ACP 控制协议与代理层（`packages/acp-bridge`、`packages/cli/src/acp-integration`）

- 在 `SERVE_CONTROL_EXT_METHODS` 新增两条控制扩展方法：
  - `sessionTitleSuggest = 'qwen/control/session/title/suggest'`
  - `sessionTitleSuggestCancel = 'qwen/control/session/title/suggest/cancel'`
- 在 `packages/cli/src/acp-integration/session-title-suggestion.ts` 中实现：
  - 使用共享的 `isValidSessionId` 校验 `sessionId` 与可选的 `storageSessionId`（同时支持 UUID 与 Arena `-agent-*` 后缀），并校验可选的 `archiveState` 与 `requestId`。
  - 在独立的 `sessionTitleSuggestionControllers` 映射中登记每次请求的 `AbortController`（关停时经共享的 `abortControllerMaps` 清扫统一中止），子进程超时上限 25 秒（严格小于桥接层 30 秒兜底超时，避免慢请求先触发传输超时），并支持通过 `sessionTitleSuggestCancel` 主动中止。服务端生成超时上报为 `model_error`（而非 `aborted`，后者仅用于调用方主动取消），使消费方呈现可重试的失败。
  - **活跃会话路径**：若 `sessions.get(sessionId)` 存在，先执行 `assertHistoryContextAvailable()`（存在待删除历史状态时返回 `session_history_context_unavailable` / HTTP 503）。若其 `LlmClient` 历史至少有 2 条记录，直接使用该会话的 `Config`、`recording.getUserDisplayTextsForTitle()` 与 `recording.getModPromptKeysForTitle()`，以 `preferOpening: false`、`allowMainModelFallback: true` 调用 `tryGenerateSessionTitleFromHistory`。若内存历史不足 2 条，则只读回退至持久化存储（无持久化转录或托管宿主机时返回 HTTP 200 `{ title: null, reason: 'empty_history' }`）。
  - **冷会话 / 归档会话路径**：若会话未在内存中活跃，在 `runWithPinnedRuntimeBaseDirForRequest(this.config.getTargetDir(), ...)` 内通过 `SessionService` 只读加载：
    - 优先按显式传入的 `archiveState` 加载，否则通过 `sessionService.getSessionLocation(lookupId)` 定位。
    - 遇 `'conflict'` 返回结构化 `session_conflict`（409），缺失时返回 `resourceNotFound`（404）。
    - 对冷活跃与归档统一施加对称的 16 MiB 字节上限（`COLD_TITLE_SUGGESTION_MAX_BYTES`）。冷活跃保留 `fs.stat` 预检，活跃与归档恢复均向共享的有界读取器传递 `maxBytes`；有界流逐块计数，最多读取 `maxBytes + 1` 字节，并在解析超限内容前拒绝，不再为受限转录聚合全量缓冲副本，因此 stat 之后追加内容不能绕过载荷预算，允许的大文件也不再付出双份瞬态内存。超限与 `SessionTranscriptTooLargeError` 均映射为 `{ sessionId, title: null, reason: 'transcript_too_large' }`。
    - 用 `extractSessionTitleInputs` 提取输入后，使用 `this.config` 以 `preferOpening: false`、`allowMainModelFallback: true` 调用 `tryGenerateSessionTitleFromHistory`。
- 在 `packages/acp-bridge/src/session-title-suggestion.ts` 中实现：
  - 只要存在活跃 entry 就校验 `resolveTrustedClientId`——该校验上提到健康通道分支之上，使得通道缺失或垂死时走的工作区控制回退不会把活跃会话的转录提供给从未附着该会话的客户端。
  - 若 `sessionId` 在 `byId` 中活跃且对应 harness 健康存活，则在 `beginSideRequest` 下通过该会话通道派发。
  - 否则预留运行期操作（`harness.reserveRuntimeOperation()`），确保工作区控制通道就绪（`harness.ensure()`），并在 `harness.withWorkspaceControl(...)` 内派发。运行期 reason 白名单由穷尽的 `Record<BridgeSessionTitleSuggestionReason, true>` 派生，新增 union 成员会成为编译错误而非被静默剥离的 reason。
  - 将调用方 `AbortSignal` 联动至 `sessionTitleSuggestCancel`，并与通道关闭及超时竞态。

### 3. Daemon HTTP 路由、归属分类、能力位与 SDK

| 路由                                                    | 归属分类                                                       | 失败与隔离语义                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /session/:id/title/suggest`                       | `live-session-owner`（冷会话回退 `legacy-primary` 持久化存储） | 在运行时解析前先校验 `sessionId` 格式（400 `invalid_session_id`）。活跃会话路由至其所属运行期；非活跃会话在 `archiveCoordinator.runSharedMany([sessionId])` 与 `runWithWorkspaceRuntimeStorage` 保护下检查主运行期活跃/归档存储。未知、排空中、歧义等状态按既定 404/503/409 错误码返回。                                                                                              |
| `POST /workspaces/:workspace/session/:id/title/suggest` | `selected-runtime` / `persisted-workspace`                     | 通过 `requireTrustedRuntimeForWorkspaceRoute` 解析目标工作区，绝不回退主运行期。未信任、未知、启动中、排空中或已移除工作区均按声明语义拒绝；若会话活跃于其他工作区则返回 409 `session_workspace_conflict`。在 `archiveCoordinator.runSharedMany([sessionId])` 与 `captureRuntimeGenerationAssertion` 下严格在所选运行期内定位活跃或持久化（`active`/`archived`/`conflict`/404）会话。 |
| `POST /standalone/sessions/:id/title/suggest`           | 独立会话运行期（`persisted-workspace` + 活跃属主）             | 与 `PATCH /standalone/sessions/:id/metadata` 和 `GET /standalone/sessions/:id/export` 对齐：确保独立运行期就绪、执行 `runRuntimeActivity`、`assertRuntimeCurrent`、`assertExactRoot`、`reconcilePendingDeletions`，持有 `lifecycle.runSharedMany([sessionId])`，校验 `requireTopLevelStoredStandalone`，并传递 `storageSessionId` 与 `archiveState`。                                 |

- 响应格式（HTTP 200）：`{ sessionId: string, title: string | null, reason?: DaemonSessionTitleSuggestionReason }`。
- 能力位：在 `SERVE_CAPABILITY_REGISTRY` 注册 `session_title_suggestion: { since: 'v1' }`，并在 `CAPABILITY_PARITY` 中标记 `NO_MANAGED_EQUIVALENT`。
- SDK（`@qwen-code/sdk/daemon`）：暴露 `DaemonClient.suggestSessionTitle`、`WorkspaceDaemonClient.suggestSessionTitle`、`DaemonClient.suggestStandaloneSessionTitle`，并导出 `DaemonSessionTitleSuggestionResult` 与 `DaemonSessionTitleSuggestionReason`。

### 4. Web Shell UI（`packages/web-shell/client`）

- **`SessionRenameEditor`**（桌面端活跃与归档行内重命名）：
  - 接收可选的 `onSuggestTitle` 与 `onSuggestError`。
  - 在 `.renameForm` 尾部内嵌紧凑图标按钮（常态 `SparklesIcon`，生成中旋转 `Loader2Icon`）。
  - 通过按钮 `onMouseDown={(e) => e.preventDefault()}` 及表单级 `onBlur`（判断 `!event.currentTarget.contains(event.relatedTarget)`）避免点击或 Tab 聚焦按钮时提前触发取消编辑。
  - 在按 Esc/取消、卸载、提交表单或用户手动键入时主动中止在途请求，确保迟到响应不会覆盖用户手写内容。
  - 获得非空建议后回填草稿，并将焦点定位回输入框并全选文本。
- **`SessionRenameDialog`**（移动端触摸重命名与独立会话重命名）：
  - 接收可选的 `onSuggestTitle`。
  - 在 `<Input>` 右侧放置共享 `<Button>` 原语按钮（含 `SparklesIcon` / `Loader2Icon`）。
  - 生成失败或返回 `title: null` 时在输入框下方显示本地化 `role="alert"` 提示，并在用户编辑或重试时清除。
  - 关闭弹窗、提交、卸载或用户手动编辑时中止在途请求。
- **能力与范围门控**：
  - `WebShellSidebar` 仅在 `capabilities.features` 包含 `'session_title_suggestion'`、`canRenameSession(session)` 为真且 `session.sourceType !== 'qwen-live'` 时启用。
  - `StandaloneRecents` 仅在 `capabilities.features` 包含 `'session_title_suggestion'` 时启用。
  - `ManagedSessionsPage` 不传入 `onSuggestTitle`，保持按钮隐藏。
- **多语言本地化**：在 Web Shell 全部五套语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）补齐按钮标签、生成中提示、空对话提示、转录过大提示及通用失败提示，并纳入键一致性测试。

## 验收标准

1. Core 单测覆盖 `extractSessionTitleInputs`（普通历史、压缩历史、展示文本、Mod 提示词）与 `tryGenerateSessionTitleFromHistory`（优先 fast model、显式开启时回退主模型、默认严格 `no_fast_model`、两者均无时返回 `no_model`）。
2. ACP Bridge 与 ACP Agent 单测覆盖活跃会话生成、冷/归档会话只读生成且不拉起活跃会话、404/409/转录过大语义及取消信号透传。
3. Daemon 路由单测覆盖全部三条 HTTP 路由，包括工作区信任边界、跨工作区冲突拒绝、不回退主运行期、独立会话顶层校验以及 HTTP 断连中止在途请求。
4. SDK 单测与公共接口测试覆盖新方法、能力位与导出类型。
5. Web Shell 组件与侧边栏测试覆盖桌面活跃/归档行内重命名、按钮防失焦关闭、移动端 `SessionRenameDialog`、独立会话重命名、手动输入/取消时中止请求、能力位门控、`qwen-live` / Managed 排除，以及五套语言包一致性。
6. 构建、类型检查、Lint、格式化、能力一致性、遥测路由表与 TS 文件行数棘轮检查全部通过。
