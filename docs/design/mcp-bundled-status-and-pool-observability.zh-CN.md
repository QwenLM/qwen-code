# 内置 MCP 状态准确性与池化可观测性

[English](mcp-bundled-status-and-pool-observability.md) | [简体中文](mcp-bundled-status-and-pool-observability.zh-CN.md)

状态：已实现（2026-12-22）

## 问题陈述

在真实 `qwen serve` 上验证内置 `generated-ui` MCP 服务器时，发现运行时行为与状态/错误接口之间存在五处偏差：

1. **内置来源归类错误**：在 `buildWorkspaceMcpStatus` 中，内置 `generated-ui` 既无 `extensionName`、也不在 runtime/top-tier 表中且无 `scope`，因此落入兜底分支 `'user_settings'`。会话快照（`GET /session/:id/resources`）将其报告为 `configOrigin: 'user_settings'`、`source: 'user'`、`removable: true`，而它实际上是由 `experimental.generatedUi` 控制的内置能力。
2. **管理器连接计数漏计池化连接**：`McpClientManager.getMcpClientAccounting()` 仅遍历 `this.clients`，跳过 `this.pooledConnections`。在池模式下，即使会话已持有存活的池化 MCP 传输，`GET /session/:id/resources` 的 `clientCount`（以及管理器的 `subprocessCount`）仍恒报 `0`。
3. **懒启动态与池共享态双盲**：
   - 内置 `generated-ui` 采用懒启动（`registerLazyBundledGeneratedUi`），并在未拉起子进程前刻意报告 `mcpStatus: 'connected'`，避免现有面板将健康的内置服务染红。但调用方无法区分「仅静态注册、0 子进程待命」与「底层传输已拉起、子进程存活」。
   - `GET /workspace/mcp` 基于 bootstrap `Config.getMcpServers()` 构建列表，而 bootstrap Config 刻意设置了 `disableBundledGeneratedUi: true`，导致即使多个会话正共享池中的 `generated-ui` 子进程，`McpTransportPool.getSnapshot().byName['generated-ui']` 仍被静默丢弃。
   - `packages/sdk-typescript/src/daemon/types.ts` 中的 `DaemonWorkspaceMcpServerStatus` 漏同步了 `entryCount` 与 `entrySummary`，与 `packages/acp-bridge/src/status.ts` 漂移。
4. **ACP shard 边界未文档化**：`McpTransportPool` 归属单个 `QwenAgent`（单个 ACP 子进程 shard），而非跨工作区所有 shard 全局共享。在多 shard 场景下，同一工作区最多每个活跃 shard 各持有一个 `generated-ui` 子进程。
5. **接口与注释细节卫生**：
   - `packages/cli/src/acp-integration/acpAgent.ts` 的注释提及了并不存在的 `--no-mcp-pool` CLI 旗标，实际唯一开关为环境变量 `QWEN_SERVE_NO_MCP_POOL=1`。
   - `POST /session/:id/mcp-app/tools/call` 在遇到重复调用、资源不可用或调用 model-only 工具（如 `generated_ui_show`）时抛出裸 `Error`，经桥接变成 HTTP `500 Internal error` 并污染 daemon 5xx 错误日志。

## 目标

- 在 `acp-bridge`、`sdk-typescript`、CLI 状态投影与 Web Shell 中准确归类内置 `generated-ui`（`configOrigin: 'bundled'`、`removable: false`、省略 `source`）。
- 在 `McpClientManager.getMcpClientAccounting()` 中计入存活的 `this.pooledConnections`，同时不改动 `reservedSlots` 与预算执行语义。
- 以加性字段 `transportState?: 'live' | 'standby'` 清晰区分存活传输与懒待命静态声明，同时保持 `mcpStatus: 'connected'` 向后兼容。
- 在 `GET /workspace/mcp` 上透出当前存在于 `McpTransportPool` 中但不在 bootstrap 配置里的活跃服务器（典型即已拉起或处于 drain 期的 `generated-ui`），携带 `entryCount`、`entrySummary` 与 `transportState`。
- 在编译期锁定 `ServeWorkspaceMcpServerStatus` 与 `DaemonWorkspaceMcpServerStatus` 的字段同步。
- 将 `POST /session/:id/mcp-app/tools/call` 的前置条件拒绝映射为明确 `code` 的 4xx（`409` / `404` / `403`）。
- 在 `docs/developers/daemon/05-mcp-transport-pool.md` 中明确记录 per-ACP-shard 的池作用域边界。

## 非目标

- 不做跨多个 ACP shard 进程的 MCP 池化。懒启动叠加 5 分钟空闲回收已将常驻子进程成本压至极低，跨进程 IPC 的复杂度远高于收益。
- 不在 `GET /session/:id/resources` 中塞入 `entryCount` / `entrySummary`。既有会话隔离单测已显式锁定会话快照不包含工作区级池聚合明细。
- 不在空工作区的 `GET /workspace/mcp` 中常驻列出未拉起的 `generated-ui`，避免破坏空工作区断言并保持与 bootstrap `disableBundledGeneratedUi: true` 一致。

## 方案设计

### 1. 协议契约（`acp-bridge` 与 `sdk-typescript`）

以加性方式扩展 `ServeWorkspaceMcpServerStatus`（`packages/acp-bridge/src/status.ts`）与 `DaemonWorkspaceMcpServerStatus`（`packages/sdk-typescript/src/daemon/types.ts`）：

- `configOrigin` 新增 `'bundled'`。
- 新增 `ServeMcpTransportState` / `DaemonMcpTransportState = 'live' | 'standby'`，并在服务器状态单元格增加可选字段 `transportState?`。
- 在 `DaemonWorkspaceMcpServerStatus` 补齐 `entryCount?` 与 `entrySummary?`。
- 在 `packages/sdk-typescript/src/daemon/types-sync.ts` 增加编译期断言 `mcpServerStatusWireTypesInSync` 锁住双方字段一致。

### 2. Core 计数与传输态（`packages/core`）

- **`McpClientManager.getMcpClientAccounting()`**（`packages/core/src/tools/mcp-client-manager.ts`）：同时遍历 `this.pooledConnections` 与 `this.clients`（按服务器名去重），将 `CONNECTED` 连接计入 `total`、`byTransport` 与 `subprocessCount`。保持 `reservedSlots` 与 `refusedServerNames` 不变，不影响 `enforce` 模式预算闸。
- **`McpClientManager.getMcpDirectClientCount()`**（`packages/core/src/tools/mcp-client-manager.ts`）：仅统计 `this.clients` 中未被已存活池化条目计入的直连客户端，供工作区级计数与共享池快照相加且不重复计数。
- **`McpClientManager.getServerTransportState(serverName)`**：当 `pooledConnections` 或 `clients` 中存在 `CONNECTED` 客户端时返回 `'live'`；当 `BUNDLED_GENERATED_UI_SERVER` 尚无存活客户端但 `bundledLazyRegistered && !bundledLastSpawnFailed` 时返回 `'standby'`；其余返回 `undefined`。
- **`McpPoolSnapshot.byName[name]`**（`packages/core/src/tools/mcp-transport-pool.ts`）：`transport?: McpTransportKind` 改为按存活（`CONNECTED`）条目聚合、类型混合时返回 `'unknown'`，结果与条目插入顺序无关；同时增加 `bundledGeneratedUi?: boolean`，仅当该名下全部条目均携带内置来源标记时为 `true`。`McpTransportPool.acquire(..., { bundledGeneratedUi: true })` 仅由内置 `generated-ui` 管理器路径传入，会话注入的同名普通服务不会设置该标记。

### 3. CLI 状态投影（`packages/cli`）

将纯投影逻辑抽至 `packages/cli/src/acp-integration/mcp-status-projection.ts`（确保 `acpAgent.ts` 净行增 ≤ 0，满足文件行数棘轮）：

- **`classifyMcpServerOrigin`**：依次判断 `extensionName`、`config.isBundledGeneratedUiServer?.(name)`（返回 `configOrigin: 'bundled'`、省略 `source`、`removable: false`），再进入 transient / scoped / user / system 归类。
- **`resolveMcpTransportState`**：当 `rawStatus === CONNECTED` 时，命中池条目返回 `'live'`，否则委托 `manager.getServerTransportState(name)`（对未实现该方法的旧测试 mock 回落 `'live'`）；非连接态时省略。
- **`projectPoolOnlyMcpServers`**：仅在 `scope === 'workspace'` 下，将 `poolByName` 中不在 `config.getMcpServers()` 内的活跃条目（如 `generated-ui`）补投影到返回列表；仅当 `poolRow.bundledGeneratedUi === true` 时标为 `configOrigin: 'bundled'`（会话注入的同名普通服务投影为 `'runtime'`），并携带 `removable: false`、`entryCount`、`entrySummary` 与 `transportState`。
- **未启用预算控制器时的工作区 `clientCount`**：使用共享池快照 `total` 叠加 `manager.getMcpDirectClientCount()`，使多会话共享的池条目只计 1 次、池排空后归零，同时保留工作区 Config 管理器绕过池的直连计数。
- **Bridge 详情预取**：`cacheWorkspaceMcpDetails` 跳过 `configOrigin === 'bundled'` 的仅诊断行，因其不在工作区 Config 中，详情查询只会缓存 `MCP server not configured` 错误。
- 修正 `acpAgent.ts` 中过时的 `--no-mcp-pool` 注释，改指 `QWEN_SERVE_NO_MCP_POOL=1`。

### 4. MCP App 工具调用错误码映射（`packages/cli`）

- 将 `assertUniqueMcpAppCall` 与 `resolveMcpAppCallTool` 抽至 `packages/cli/src/acp-integration/session/mcp-app-call-guard.ts`（确保 `Session.ts` 净行增 ≤ 0）。
- 前置拦截抛出 `RequestError.invalidParams({ errorKind }, message)`：
  - `mcp_app_call_duplicate` → HTTP `409`
  - `mcp_app_resource_unavailable` → HTTP `404`
  - `mcp_app_tool_unavailable` → HTTP `403`
- 在 `packages/cli/src/serve/server/error-response.ts` 显式映射上述三个 `errorKind`，改走 `recordExpectedBridgeError`，不再产出 `500` 与 5xx 错误日志。

### 5. Web Shell 展示（`packages/web-shell`）

- `McpManagerPage.tsx`：`isManagedServerVisible` 本就只放行 `extension`、`workspace_settings` 与 `user_settings`，因此 `configOrigin: 'bundled'` 自动不出现在可编辑/可删除的 MCP 管理页中。
- `mcp-status-row-filter.ts`（供 `useAtMentionSources.ts`、`workspaceOverviewModel.ts` 与 `ScheduledTasksDialog.tsx` 共用）：当 `configOrigin === 'bundled'`，或当 `configOrigin === 'runtime'`、无展示用 `config`、存在 `entryCount` 且无 `resourceCount` 时，视为仅池诊断行。启用的已配置行总是带 `resourceCount`（包括 `0`），因此 `tcp` 字段未被投影到展示 `config` 的已配置 runtime WebSocket 服务仍可见。
- `useAtMentionSources.ts`：`@` MCP 资源选择器跳过 disabled 行与仅池诊断行，避免为不在工作区 Config 中的服务展示点开为空的资源目录；展示 `config` 被剥离的已配置扩展服务与 runtime 服务仍然可选。
- `workspaceOverviewModel.ts`：`summarizeMcp` 从 configured/connected/failed/disabled 计数中排除仅池诊断行，使侧栏摘要在 bundled/runtime 仅池诊断类别上与 MCP 管理页一致（`project_mcp_json`/`system_settings` 等既有来源类别差异保持不变），并且不会因内置或会话注入池化进程启动、回收而波动。
- `ScheduledTasksDialog.tsx`：定时任务对话框的 MCP 引用选择器复用同一共享过滤，因此也不会把仅池诊断行作为 `@mcp:` 引用提供。
- `McpStatusMessage.tsx`：
  - `configOrigin === 'bundled'` 展示 `t('mcp.source.bundled')`。
  - `mcpStatus === 'connected'` 且 `transportState === 'standby'` 展示 `t('mcp.status.standby')`。
  - 对 `configOrigin === 'bundled'` 隐藏 OAuth 操作（`authenticate`、`clear-auth`），保留 `enable`/`disable`（与后端 `disabledMcpServers` 能力一致）。
- 在 Web Shell 全部五套语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）同步补充 `mcp.source.bundled` 与 `mcp.status.standby`。

## 设计决策与理由

- **采用两态枚举 `transportState: 'live' | 'standby'` 而非条件布尔 `standby?: true`**：若存活时省略布尔字段，消费方将无法区分「新 daemon 确认已拉起」与「旧 daemon 不支持该字段」。新 daemon 对所有已连接行均明确发出 `'live'` 或 `'standby'`，与旧 daemon 的 `undefined` 严格三分。
- **对 `'bundled'` 省略 `source` 而非扩展 `source` 联合类型**：`source` 是可选的历史兼容字段（`'user' | 'project' | 'extension'`），省略它既保证旧版 SDK 兼容，又避免将内置服务误标为 `'user'`。
- **仅在池中存在实际条目时向 `GET /workspace/mcp` 补投影**：既保持空工作区 `servers: []` 不变，又保留会话快照与工作区池明细的隔离契约。

## 约束与风险

- **TS 文件行数棘轮**：`acpAgent.ts` 与 `Session.ts` 均超过 5,000 行红线，必须保持净增 ≤ 0；通过抽取独立 helper 满足该约束。
- **旧 daemon / 旧客户端兼容性**：所有协议字段均为加性变更。旧客户端会忽略 `transportState` 与 `'bundled'`；Web Shell 在缺失 `transportState` 时自然回落原有文案。
- **多 shard 工作区边界**：`GET /workspace/mcp` 反映当前服务的单个 ACP shard 内的池状态，该边界已在 `docs/developers/daemon/05-mcp-transport-pool.md` 中写明。

## 验证计划

1. **Core 单测**：验证池模式下 `getMcpClientAccounting()` 计入池化连接（含懒启动 `generated-ui` 的 `0 → 1 → 0` 变化）且不触碰 `reservedSlots`，验证 `getServerTransportState()` 按 `'standby' → 'live' → 'standby'` 切换。
2. **SDK 编译期同步**：顺 `core → acp-bridge → sdk-typescript` 链路构建并确认 `types-sync.ts` 编译通过。
3. **CLI 单测**：覆盖 `mcp-status-projection.ts`、`acp-agent-runtime-mcp.test.ts`、`acp-agent-session-source.test.ts`、`mcp-app-call-guard.ts` 与 `error-response.test.ts`（409/404/403 映射）。
4. **Web Shell 单测**：覆盖 `McpStatusMessage`（`'bundled'` 来源、`'standby'` 状态、隐藏 OAuth、保留启用/禁用）、`McpManagerPage`（过滤 `'bundled'`）以及 `i18n.test.ts` 多语言一致性。
5. **真实隔离 `qwen serve` 验证**：基于构建产物 `packages/cli/dist/index.js` 起临时 daemon，验证 `GET /session/:id/resources` 返回 `configOrigin: 'bundled'`、`removable: false`、`transportState: 'standby'`、`clientCount: 0`，以及 `POST /session/:id/mcp-app/tools/call` 调 `generated_ui_show` 返回 HTTP `403` + `code: 'mcp_app_tool_unavailable'`。

## 验收标准

- `GET /session/:id/resources` 对内置 `generated-ui` 返回 `configOrigin: 'bundled'`、`removable: false`、省略 `source`、`transportState: 'standby'`（待命）/ `'live'`（已拉起），且池模式下 `clientCount` 准确反映存活连接数。
- `GET /workspace/mcp` 在池中存在 `generated-ui` 条目时透出该行（含 `entryCount`、`entrySummary`、`configOrigin: 'bundled'`、`transportState: 'live'`），无条目时空工作区仍返回空列表。
- `POST /session/:id/mcp-app/tools/call` 对重复调用、资源不可用与非 app 可见工具返回 `409` / `404` / `403`。
- `npm run build`、`npm run typecheck`、`scripts/tests/ts-file-size-ratchet.test.js` 与全部目标单测通过。
