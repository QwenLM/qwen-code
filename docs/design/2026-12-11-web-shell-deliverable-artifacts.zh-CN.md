# Web Shell 轮次归属交付产物与宿主扩展契约设计

[English](2026-12-11-web-shell-deliverable-artifacts.md) | [简体中文](2026-12-11-web-shell-deliverable-artifacts.zh-CN.md)

## 状态

作为 [#19819](https://github.com/QwenLM/qwen-code/issues/19819) 的 Slice 3（跟踪单 [#19918](https://github.com/QwenLM/qwen-code/issues/19918)）在 `packages/web-shell` 中提出并实现，面向 `dev/managed-agent`（在 [#19889](https://github.com/QwenLM/qwen-code/pull/19889) 之后），同时对 `qwen serve`（`main` 及 [#19872](https://github.com/QwenLM/qwen-code/pull/19872)）保持严格增量与向后兼容。

已通过 [#20336](https://github.com/QwenLM/qwen-code/pull/20336) 合入 `main` 的仅为与后端无关的切片——产物契约、`getArtifactsByTurn` 的轮次归属优先级、可选的 `artifactsProvider` 与纯数据宿主钩子及其测试。下文描述的 Managed Agent 各切片（`managed-deliverables-adapter.ts`、`use-managed-deliverables.ts`、`ManagedDeliverablePanel`、`/deliverables/*` 接口以及 `artifact.*` 事件投影）仍在 `dev/managed-agent` 上，不在 `main` 上。

## 问题背景

当前 `packages/web-shell` 在 `qwen serve`、`ManagedAgentWebShell` 与嵌入式宿主之间存在三个断层：

1. **轮次归属依赖间接推断**：`getArtifactsByTurn` 目前仅通过 `toolCallId` 和 `record_artifact` 参数推断产物所属轮次。同一产物在后续轮次被编辑时会覆盖单个 `toolCallId`（导致前一轮卡片丢失），而由 Hook 或接口写入、无 `toolCallId` 的产物无法归属到对应轮次。
2. **Managed Agent 缺少交付产物渲染链路**：`ManagedSessionsPage` 当前只接入了工具原始 stdout/stderr 输出捕获（`provider.toolResults` 与 `ManagedArtifactLibraryPage`），尚未对接 `/api/agent/web-shell/v1/deliverables/*` 接口、`artifact.created` / `artifact.updated` / `artifact.removed` 事件以及 `TurnOutputs` 与交付产物详情展示。
3. **数据源耦合 daemon 且扩展回调绑定 JSX**：`useSessionArtifacts` 写死了 daemon 的 `actions.loadArtifacts()`；现有宿主定制钩子（`artifact.renderActions`、`artifact.renderImage`）返回 JSX（`ReactNode`），在跨 React 主版本的嵌入式/模块联邦宿主中不安全。此外，无二进制载荷产物（`storage: 'managed'`、`canReadContent: false`）与 `contentStatus: 'oversized' | 'unavailable'` 产物缺少优雅降级。

## 目标

- 在未传入新字段或自定义 provider 时，**100% 保持现有 `qwen serve` / daemon 的实现与行为不变**。
- 优先使用服务端权威的 `turnAttributions[]` 与 `turnId` 对齐各轮消息的 `promptId`，仅在缺失时回退到既有的 `toolCallId` / `record_artifact` 推断逻辑。
- 通过可选注入的 `WebShellArtifactsProvider` 解耦 `useSessionArtifacts`，使嵌入式宿主与 Managed Agent 均可复用原生 `TurnOutputs` 与面板。
- 在现有钩子旁增补纯数据宿主扩展回调（`artifact.resolveMeta`、`artifact.onClick`）及可探测能力标志 `WEB_SHELL_CAPABILITIES.supportsSessionArtifacts`。
- 将 Managed Agent 交付产物接口（`/api/agent/web-shell/v1/deliverables/query` 与 `/v1/agents/sessions/{sessionId}/deliverables/{deliverableId}/content`）及 `artifact.*` SSE 事件接入 `ManagedAgentWebShell` 与 `ManagedSessionsPage`，与既有 stdout/stderr 工具输出捕获完全隔离。

## 非目标

- 不改动 `packages/core`、`packages/acp-bridge`、`packages/cli` 或 `packages/sdk-typescript` 中的 daemon 实现。
- 不改变既有 `ManagedToolResultPanel`、`ManagedArtifactLibraryPage` 或 `/artifacts` 原始 stdout/stderr 捕获语义。
- 不在 `packages/web-shell` 内硬编码业务实体类型、产品路由规则或跨会话反向血缘查询。

## 方案设计

### 1. 向前兼容的产物契约（`session-artifact-contract.ts`）

在 `packages/web-shell` 中定义结构超集 `WebShellSessionArtifact extends DaemonSessionArtifact`，声明与 `#19872`（`qwen serve`）和 `#19889`（Managed Agent）一致的可选字段：

- `sessionId?: string`
- `turnId?: string`
- `revision?: number`
- `turnAttributions?: readonly WebShellArtifactTurnAttribution[]`
- `contentStatus?: 'none' | 'available' | 'oversized' | 'unavailable'`
- `canReadContent?: boolean`
- `role?: 'deliverable' | 'reference'`

由于新增字段均为可选，既有 `DaemonSessionArtifact` 可无缝赋值，零破坏性变更。

### 2. 权威轮次归属与旧逻辑兜底（`turnOutputSelectors.ts`）

`getArtifactsByTurn(messages, artifacts, workspaceCwd)` 在遍历消息时建立各轮权威 `promptId` 到 UI 轮次键（`user` / `user_shell` 的 `message.id`）的映射：

1. **优先 `turnAttributions[]`**：非空时，将每条非 `removed` 归属记录的 `entry.turnId` 映射到对应 UI 轮次键。跨轮次编辑时各历史轮次均保留卡片，无 `toolCallId` 的 Hook/API 产物也可准确归属。
2. **其次 `turnId`**：当 `turnAttributions` 缺失或为空且存在 `artifact.turnId` 时直接按 `turnId` 映射。
3. **兜底旧逻辑**：仅当 `turnAttributions` 与 `turnId` 均不存在时，回退到既有 `record_artifact` 参数匹配与 `toolCallId` 反查，保证未合入 `#19872` 的老 daemon 行为完全不变。

在 Managed Agent 消息投影（`managed-session-messages.ts`）中，`accepted` 事件将 `promptId: event.turnId` 写入投影出的用户消息，使 Managed 轮次直接复用同一套 `promptId` 映射。

### 3. 可注入的 `WebShellArtifactsProvider`（`useSessionArtifacts.ts`）

`WebShellArtifactsProvider` 提供：

- `listArtifacts({ sessionId, turnId?, turnIds?, signal? })` → `Promise<{ artifacts: readonly WebShellSessionArtifact[]; truncated?: boolean }>`（`turnId` 与 `turnIds` 为面向宿主 provider 的公开可选过滤参数，供按轮次查询使用；当前内建 Hook 按会话维度查询）。`truncated` 为可选字段，当前仅由 `use-managed-deliverables.ts` / `ManagedDeliverablePanel` 消费以展示列表截断提示（宿主若从不设置该字段，被截断的列表也会被当作完整列表呈现）；`useSessionArtifacts` 当前会忽略 `truncated`，`ArtifactsListPanel` 暂不渲染截断提示。
- 可选 `readArtifactContent?(artifact, { sessionId?, signal? })`
- 可选 `subscribe?(sessionId, onChange)`

未提供 `artifactsProvider` 时（默认 daemon 模式），`useSessionArtifacts()` 执行完全不变的既有 daemon 路径（`actions.loadArtifacts()`、`restoredSnapshot`、`artifactsVersion`、`artifactCountHint`、`ownerGuard`）。提供自定义 provider 时（通过 `WebShellProps.artifactsProvider`、`WebShellCustomization.artifactsProvider` 或显式 hook 参数），沿用同样的有界会话缓存和请求代际防乱序机制。

### 4. 跨 React 版本安全的纯数据宿主契约与优雅降级（`customization.tsx`、`TurnOutputs.tsx`、`ArtifactPanel.tsx`）

`WebShellArtifactCustomization` 增补纯数据回调（安全跨越 React 18 / 19 边界）：

- `resolveMeta?: (artifact, context) => { title?: string; badge?: string; subtitle?: string; iconKey?: string; clickable?: boolean } | null | undefined`（`iconKey` 在 `ArtifactIcon` 中优先映射内置图标键，未命中时回退至默认 MIME/扩展名推断）
- `onClick?: (artifact, context) => boolean | void` —— 返回 `true` 表示宿主已接管跳转/预览；返回 `false` 或 `undefined` 则回退至 WebShell 内置处理。

优雅降级规则：

- `storage: 'managed'`（无二进制内容）、`canReadContent === false` 或 `contentStatus === 'none' | 'oversized' | 'unavailable'` 时隐藏下载按钮并展示清晰状态说明，避免发起无效的内容拉取。
- Managed 交付产物外链严格校验为 `http:` / `https:`（`isHttpArtifactUrl`），打开新窗口统一携带 `noopener,noreferrer`；既有 daemon 的 `getArtifactExternalUrl` 行为（含 `mailto:`）保持不变。
- 从 `@qwen-code/web-shell` 导出 `WEB_SHELL_CAPABILITIES = { supportsSessionArtifacts: true }` 能力标志。

### 5. Managed Agent 交付产物接入（`components/managed/`）

- **客户端与 Provider**：在 `JavaManagedAgentClient` 新增 `queryDeliverables` 与 `fetchDeliverableContent`（`GET /v1/agents/sessions/{sessionId}/deliverables/{deliverableId}/content?revision=<n>`，单次 GET 按 `revision` 锁定版本，不强制依赖宿主代理透出 `ETag`/`If-Match`）；在 `ManagedAgentProvider` 新增可选 `deliverables?: ManagedDeliverablesProvider`，与 `toolResults` 完全隔离。
- **SSE 事件**：`java-managed-agent-event-projector.ts` 将 `artifact.created`、`artifact.updated`、`artifact.removed` 映射为 `'artifact_changed'`；`managed-session-messages.ts` 跳过 `'artifact_changed'`，避免切分流式回答气泡；`use-managed-session.ts` 维护递增的 `deliverablesVersion` 计数器并在事件/重同步时触发刷新。
- **适配层与 Hook**：`managed-deliverables-adapter.ts` 将 snake_case 的 `PublicDeliverableArtifact` 映射为 camelCase 的 `WebShellSessionArtifact`，映射可选的 `metadata.role`（`'reference' | 'deliverable'`）、做 `http:`/`https:` URL 校验，并将分页限制在 10 页 × 50 条以内（若 `hasMore` 仍为 `true` 则向上透出 `truncated: true`）；`use-managed-deliverables.ts` 负责拉取、随 `deliverablesVersion` 刷新、对老服务端 404/405/501 静默降级及流式下载。
- **UI 接线**：`ManagedAgentWebShell` 将可选的 `filterArtifact`、`artifact`、`artifactsProvider`、`onRightPanelOpen` 透传给 `WebShellCustomizationProvider`；`ManagedSessionsPage` 向 `<ChatSurface transcriptProps={...} />` 传入 `turnArtifacts`、`onTurnOutputOpen` 与 `onDownloadArtifact`，在 `home`（`ChatContextHeader`）与独立头部均提供交付产物入口，并通过 `ManagedDeliverablePanel` 提供列表/详情查看（`truncated` 为真时展示截断提示，并支持按需内联预览——在拉取前按 `sizeBytes` 且在运行期按 `blob.size` 双重限制为 256 KiB），不触碰 `ManagedToolResultPanel` 与 `ManagedArtifactLibraryPage`。

## 设计决策与权衡

- **增量结构类型而非修改 SDK**：在 `packages/web-shell` 扩展 `DaemonSessionArtifact`，不改动 `packages/sdk-typescript` 与 daemon 代码，同时与 `#19872` 字段完全对齐。
- **`provider.deliverables` 与 `provider.toolResults` 分离**：防止工具原始 stdout/stderr 溢出日志与面向用户的交付产物混杂。
- **纯数据回调与既有 JSX 钩子并存**：保持对 `#12586`（`renderActions`、`filterArtifact`、`onRightPanelOpen`）的向后兼容，同时支持跨 React 主版本宿主。

## 约束与风险

- **服务端兼容性**：未升级 `#19889` 的老 Managed Agent 服务端访问 `/deliverables/query` 会返回 404/405/501，`use-managed-deliverables.ts` 需将其降级为空列表而非弹出报错横幅。
- **Daemon 零回归**：不修改 daemon 连接、追赶（catch-up）、`restoredSnapshot`、`artifactsVersion` 与旧 `toolCallId` 推断逻辑。
- **外链安全**：Managed 交付产物 URL 在渲染与打开前均通过 `URL` 解析严格限制为 `http:` 与 `https:`。

## 验证计划

在 `packages/web-shell` 执行定向单测与类型检查：

1. `session-artifact-contract.test.tsx` 与 `turnOutputSelectors.test.ts`：覆盖跨轮 `turnAttributions[]`、无 `toolCallId` 的 `turnId` 归属、`removed` 处理、`getDeliverableDetailFields` 及旧 `toolCallId` 兜底不变。
2. `useSessionArtifacts.test.tsx` 与 `session-artifact-contract.test.tsx`：覆盖默认 daemon 路径不变，以及自定义 `artifactsProvider` 加载、订阅刷新、缓存与错误隔离。
3. `TurnOutputs.dom.test.tsx`、`ArtifactsListPanel.test.tsx` 与 `session-artifact-contract.test.tsx`：覆盖 `resolveMeta`、`onClick` 拦截与回退、`clickable: false`、非字节产物降级及既有 daemon 行为不变。
4. `managed-deliverables.test.tsx`：覆盖 OpenAPI 字段映射、`http/https` 校验、`artifact.*` 事件投影不切分气泡、`accepted` 写入 `promptId`、分页截断提示、256 KiB 运行期内联预览上限以及 `ManagedDeliverablePanel` 渲染/国际化/下载/降级。
5. `packages/web-shell` TypeScript 类型检查（`npm run typecheck`）。

## 验收标准

- 既有 daemon 的 `useSessionArtifacts`、`turnOutputSelectors` 与 `TurnOutputs` 单测全部通过且无行为变化。
- 带 `turnAttributions[]` 的多轮产物在每个归属轮次均展示卡片，包括无正文纯工具调用轮次。
- 嵌入式宿主可通过 `artifactsProvider`、`artifact.resolveMeta` 与 `artifact.onClick` 完成接入，无需跨 React 版本传递 JSX。
- `ManagedAgentWebShell` / `ManagedSessionsPage` 在 `TurnOutputs` 和 `ManagedDeliverablePanel` 中渲染交付产物、响应 `artifact.*` 事件刷新，且 `ManagedToolResultPanel` / `ManagedArtifactLibraryPage` 完全不受影响。
