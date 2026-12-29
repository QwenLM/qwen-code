# Managed Agent 轨迹详情按需加载工具入参与输出设计

[English](2026-12-19-managed-trajectory-tool-details.md) | [简体中文](2026-12-19-managed-trajectory-tool-details.zh-CN.md)

状态：已实现

## 问题背景

Managed Agent 会话已经复用共享的 `TrajectoryPanel` 与 `TrajectoryDetail` 详情检查器，但服务端 `HarnessEventProjector.safeToolData()` 在投影会话事件和转录项时会刻意裁剪工具参数、输出与 Diff。因此，此前在轨迹详情中打开任意 Managed 工具调用时，看不到 `Input`/`Command` 节、看不到 `Path`/`Pattern` 摘要、`edit` 调用无 Unified Diff，`Output` 节也始终显示 `Not recorded`——尽管服务端已经通过 `POST /api/agent/web-shell/v1/tool-details/get`（`provider.toolDetails`）提供了有界、多租户鉴权的按需工具详情接口。

此外，聊天工具卡片既有的 `managedToolDetailsLoader` 因聊天卡片使用 `${turnId}:${itemId}` 作为 `callId` 而始终按最后一个 `:` 截断前缀。服务端已经把记录的错误折叠进 `WebShellToolDetails.output`，同时把同一文本复制到 `error` 字段，因此加载器按 `output ?? error` 读取，既让记录的错误只渲染一次，也在 `output` 缺失时保留回退。

## 目标与非目标

目标：

- 在 `ManagedTrajectoryView` 与 `TrajectoryDetail` 中直接复用现有的 `POST /api/agent/web-shell/v1/tool-details/get` 接口与 `ToolDetailsContext` / `useToolDetails` 缓存链路，做到零 UI 复制、零 daemon 运行时导入。
- 仅在用户于 `TrajectoryDetail` 中打开已落定的 Managed 工具行时按需加载入参、输出、结构化 Shell 结果、失败错误与 Unified Diff，并按 `(provider, sessionId, clientId)` 缓存结果，重复查看同一行不发多余请求。
- 加载期间展示诚实的加载态（`Loading…`），加载后准确呈现服务端提示（`input_too_large`、`result_unavailable`、`media_omitted`），不误闪 `Not recorded`，也不在空节上显示无效复制按钮。
- 直接按持久化 `itemId` 加载时保留 ID 中可能出现的冒号；当保活中的 Managed Trajectory 标签页切到后台（`active=false`）时自动中止在途详情请求。
- 对 Daemon 模式、缺少持久化 `itemId` 的行以及仍在运行中（`pending` / `in_progress`）的工具保持零行为变化。

非目标：

- 不在轨迹列表分页时为所有工具行预拉详情（避免单页扇出 N 次请求）。
- 不尝试在列表层用未拉取的入参解锁 P4 重复读取（`read`）或重复失败（`failure`）洞察（这需要服务端提供有界的列表摘要，后续单独推进）。
- 不改动服务端 API 或 OpenAPI 契约。

## 设计方案

### 1. 复用并补全 `managedToolDetailsLoader`（`managed-tool-details.ts`）

- 新增可选第 5 参数 `options?: { stripTurnPrefix?: boolean }`（默认 `true` 以保持聊天卡片兼容）；已持有原始持久化 `itemId` 的调用方传入 `{ stripTurnPrefix: false }`，避免误截断含 `:` 的 item id。
- 以 `detail.output ?? detail.error` 作为遗留文本 `rawOutput`（存在 `detail.shellResult` 时优先保留；`detail.truncated` 为真时追加截断提示）。由于服务端已把记录的错误折叠进 `output` 并把同一文本复制到 `error`，优先读取 `output` 可以让聊天卡片和轨迹详情都只渲染一次错误；`??` 回退则保留 `output` 缺失时的兜底（并保留已记录的空字符串）。

### 2. 由 `ManagedTrajectoryView` 提供 `ToolDetailsContext`

- 当 `provider.toolDetails` 存在时，按 `(provider, sessionId, clientId, truncatedLabel)` 记忆化 `managedToolDetailsLoader(..., { stripTurnPrefix: false })`。
- 使用 `<ToolDetailsContext.Provider value={active ? toolDetailsLoader : undefined}>` 包裹 `<TrajectoryPanel>`：
  - 当 `active` 变为 `false`（保活标签页隐藏）时，`useToolDetails` 通过 `AbortController` 自动中止在途请求。
  - 当 `active` 切回 `true` 时，恢复同一个记忆化 loader 实例，已加载的条目直接命中 `WeakMap` 缓存，之前被中止的请求自动重试。
  - 由 `ManagedTrajectoryView` 直接按 `(provider, sessionId, clientId)` 提供上下文，无需改动右栏或页面 props 透传，统一 Web Shell、独立本地模式（`qwen serve --managed`）与嵌入式 `ManagedAgentWebShell` 全部自动生效且零跨会话串扰。

### 3. `TrajectoryDetail` 按需加载与诚实状态展示

- 仅对非 turn、非 execution 的 `tool` 行提取持久化 `toolItemId`：`row.block.segmentId?.trim() || row.block.sourceRecordIds?.find((id) => id.trim().length > 0)?.trim()`。缺少持久化 item id 的行绝不拿 `toolCallId` 去查 `tool-details/get`。
- 调用 `useToolDetails(toolLookup, Boolean(toolItemId))`，其中 `toolLookup` 由 `daemonToolBlockToToolCall(row.block, false)` 替换 `callId: toolItemId` 得到。`useToolDetails` 会自动跳过运行态工具（`pending`、`in_progress`、`running`、`confirming`、`background`）、跳过已有 `rawInput` 与 `rawOutput` 的块，对成功结果做内存缓存，并在无缓存时返回模块级稳定的空 `notes` 数组，保持消费方 memo 依赖稳定。
- 将加载到的 `args` 与 `rawOutput` 无破坏合并到 `effectiveRow.block`（仅填补 `undefined` 字段），随后走既有的 `rowContent` -> `toolCallContent` 管线，使 `Path`/`Pattern` 摘要、`Command`/`Input`/`Output`/`Other`/`Raw JSON` 分节及 `edit` 的 Unified Diff 与 Daemon 会话完全一致。
- 刷新记录窗口（例如保活标签页重新激活触发的刷新）时，只要刷新后的窗口仍包含已选记录的 key，就保留打开的详情选中态并原地渲染刷新后的记录；刷新后该 key 消失时，选中态标记为过期提示；切换到其他窗口时仍按既有逻辑清空选中态。

- 将 `{ loading, notes }` 传入 `rowContent`，在 `sectionBody` 中诚实呈现：
  - 无输出且 `loading` 为真时渲染 `role="status"` 的加载提示，不先闪 `Not recorded`。
  - `input_too_large` 时渲染 `Input` 节并展示参数过大提示，不显示 Copy 按钮。
  - `result_unavailable` 时在空 `Output` 节替换 `Not recorded`（若 `edit` 已由参数生成 Diff，则将不可用提示附在 Diff 下方）。
  - `media_omitted` 时无论文本输出是否为空，均在 `Output` 节下方展示媒体已省略提示。

## 约束与风险

- **零 daemon 边界**：`ToolDetailsContext` 与 `managedToolDetailsLoader` 本就在 `managed-host` 闭包内；通过 `client/chat-core/boundary.test.ts` 与 `npm run build:managed-host` 验证。
- **文档导出体积预算**：`TrajectoryDetail` 与 `ManagedTrajectoryView` 不进入文档导出入口；通过 `npm run build --workspace=@qwen-code/web-templates` 验证。
- **失败兜底**：若 `tool-details/get` 请求失败（如 404/500/网络异常），`useToolDetails` 退出加载态且不缓存失败，详情回退展示 `Not recorded`，再次切回该行时自动重试。

## 验证计划与验收标准

- 单元测试（`managed-tool-details.test.ts`、`TrajectoryDetail.tool-details.test.tsx`、`ToolDetailsContext.test.tsx`）：覆盖 `stripTurnPrefix: false`、服务端折叠后的纯 error 与部分输出+error 载荷只渲染一次错误、`output` 缺失时的 error 回退、空 `notes` 引用稳定、加载态与填充后的 `Path`/Input/Output/Raw JSON、`edit` Unified Diff + 提示、结构化 `shellResult` 的 Command/Output/Other、`input_too_large`/`result_unavailable`/`media_omitted` 且空节无 Copy 按钮、失败/取消工具加载、`sourceRecordIds` 回退、跳过运行中/无 itemId/已有载荷的行，以及请求失败兜底。
- 集成测试（`ManagedTrajectoryView.tool-details.test.tsx`）：覆盖打开工具行才懒加载、含冒号 `itemId` 不截断、重开同一行命中缓存零请求、`active: false` 中止在途请求并在 `active: true` 使用全新窗口对象恢复、以及 `provider.toolDetails` 缺失时干净降级。
- 构建、静态与真实浏览器验证：`web-shell` typecheck/build/`build:managed-host`、`web-templates` 文档导出预算、Oxlint/ESLint/Prettier、`ts-file-size-ratchet.mjs`、`boundary.test.ts`，以及无头 Chromium 跑生产 `packages/web-shell/dist` 对接本地 HTTP+SSE 服务（实现 `/api/agent/web-shell/v1/tool-details/get`）的端到端验收。
