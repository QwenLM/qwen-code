# 上下文检查器内容预览（P0：通用预览传输、Skill、工具与自动记忆）

[English](context-inspector-previews.md)

## 概述

Web Shell 右侧上下文面板（[`context-panel-overview.zh-CN.md`](context-panel-overview.zh-CN.md)）已回答了各类目**占用了多少**上下文窗口。用户在排查会话时的下一步追问是**具体占用了什么**：哪些 Skill 已经把正文加载进会话、哪些只列出了描述，内置与 MCP 工具向模型声明了什么定义与 Schema，以及当前会话可见哪些自动记忆公开条目。

本设计定义构建在 PR #20694（`4c2106ee38`）之上的三层堆叠式上下文检查器中的 **P0 层**：

- **P0（本文档）：** 通用会话级只读预览传输、Skill 分组（已加载 / 仅描述分组数量与折叠）及 Skill 预览（描述 / 已加载正文快照 / 允许的当前源）、内置与 MCP 工具定义预览（描述、参数表、原始 JSON Schema）、自动记忆公开条目预览，以及带明确证据来源标识的统一只读检查器界面。
- **P1（后续堆叠 PR，本文范围外）：** 复用 P0 的预览传输与检查器界面，补充系统提示词 / 启动上下文 / 指令段预览。
- **P2（后续堆叠 PR，本文范围外）：** 复用 P0/P1，补充轮次 / 请求历史上下文预览。

## 目标

1. **渐进披露、零基线噪音：** 打开上下文面板仍只拉取名称与 token 统计；预览正文仅在用户点击可检查条目时**按需读取**。
2. **明确证据来源：** 每个预览区块都显式标注内容来源（`loaded_snapshot`、`description_only`、`current_source`、`declared_schema`、`injected_catalog`、`current_memory_entry`、`unavailable`）。后端绝不把磁盘当前版冒充为会话中已加载的正文。
3. **Skill 分组与折叠：** 将 Skill 分为**已加载**与**仅描述**两组并展示各自数量，支持折叠，避免上百个未加载 Skill 淹没真正加载的正文。
4. **严格授权与安全边界：** 所有预览请求严格按活跃会话所有权与工作区信任态鉴权，仅接受后端白名单标识（绝不接受客户端任意文件路径），返回前执行秘密扫描过滤、剔除受保护内部指令，并严格隔离在当前会话与工作区之内。
5. **不调模型、不轮询、不胀快照与导出：** 预览不触发任何模型请求、不新增轮询、不进入模型上下文，也不把正文写入 `/context` 转录快照或导出 HTML（保持导出渲染器体积门不放宽）。
6. **面向 P1/P2 的清晰扩展点：** 暴露稳定的协议、SDK、收集器与前端界面接口，后续档无需重复建设传输通道或弹窗框架。

## 非目标

- 系统段、启动上下文拆解或轮次 / 请求历史检查（由 P1 / P2 负责）。
- 在预览界面编辑 Skill、工具 Schema 或记忆文件（严格只读）。
- 为未声明 `session_context_preview` 能力的宿主或旧 daemon 推断/伪造预览数据（包括暂无等价路由的 Managed 宿主）。

## 架构设计

### 1. 通用预览传输与能力契约（P0 / P1 / P2 共享）

- **能力标识：** 在 `SERVE_CAPABILITY_REGISTRY`（`packages/sdk-typescript/src/daemon/capabilities.ts`）注册 `session_context_preview: { since: 'v1' }`；在 `CAPABILITY_PARITY`（`packages/cli/src/serve/capability-parity.ts`）中登记为暂无 Managed 等价路由（legacy-only）。
- **HTTP 路由（`live-session-owner` 作用域）：**
  - `GET /session/:id/context-preview`
  - 在 `packages/cli/src/serve/routes/session.ts` 通过 `withOwnerReadSession('GET /session/:id/context-preview', ...)` 挂载。
  - 对于未知、不受信任、歧义、启动中、排空中或已移除的工作区/会话状态，严格遵循 `resolveOwnerSessionRuntime` 的 fail-closed 语义，绝不回退到主运行时。
  - 将解析出的工作区信任状态（`trusted: runtime.trusted`）显式传递给 ACP Bridge 与 Agent。
  - 查询参数（严格白名单，绝不接收文件路径）：
    - `kind`：必填枚举（`skill` | `builtin_tool` | `mcp_tool` | `auto_memory`）。
    - `name`：`skill` / `builtin_tool` / `mcp_tool` 必填的非空标识符（不超过 256 字符）。
    - `scope`：`auto_memory` 下钻单条公开记忆时可选的枚举（`user` | `project` | `team`）。
    - `entry`：`auto_memory` 与 `scope` 配对使用的白名单相对条目标识（不超过 256 字符）。
- **ACP-HTTP / WebSocket 路由：** `_qwen/session/context_preview`，在 `packages/sdk-typescript/src/daemon/acpRouteTable.ts` 与 `GET /session/:id/context-preview` 一一映射，并在 `packages/cli/src/serve/acp-http/dispatch.ts` 作为只读方法分发（强制 `requireOwned` 并传递 `this.isWorkspaceTrusted()`）。
- **内部 ACP 扩展方法：** `SERVE_STATUS_EXT_METHODS.sessionContextPreview = 'qwen/status/session/context_preview'`（`packages/acp-bridge/src/status.ts`），加入 `HYDRATING_ACP_EXT_METHODS`（`packages/cli/src/acp-integration/session/idle-session-hibernation.ts`），确保检查已休眠会话时透明唤醒真实会话状态，不返回陈旧空数据。
- **遥测路由归一：** 在 `packages/cli/src/serve/server/telemetry.ts` 注册 `GET /session/:id/context-preview`。

### 2. 后端收集器与安全边界

实现在独立模块 `packages/cli/src/acp-integration/context-preview-collector.ts`，由 `acpAgent.ts` 仅针对目标会话的 `Config` 调用。

#### Skill（`kind: 'skill'`）

- **已加载正文（`loadedBody`）：** **严格且仅**从当前会话的 `SkillTool.getLoadedSkillContentNames()`（及会话历史中对应的已注入内容）获取，证据来源固定为 `loaded_snapshot`。若该 Skill 未在本会话加载，则省略 `loadedBody`，绝不拿磁盘文件替代。
- **描述（`description`）：** 取自当前会话向模型列出的 Skill 列表或 `SkillManager` 中的描述与 `whenToUse` 元信息，证据来源为 `description_only`。
- **允许的当前源（`currentSource`）：**
  - 仅允许读取由 `SkillManager` 合法发现的 `project`、`user` 及已启用 `extension` 级 Skill（`bundled` 内置 Skill 返回 `allowed: false, reason: 'protected_instruction'`；无 Skill 文件的模型可调用命令返回 `reason: 'command_source_unavailable'`）。
  - `project` 级 Skill 还要求 `trusted === true`；未受信任工作区返回 `allowed: false, reason: 'untrusted_workspace'`。
  - 读盘前通过 `realpath` 校验文件位于允许的 Skill 根目录内（工作区、`~/.qwen/skills` 或对应已安装扩展目录），使用不跟随符号链接的 `openNoFollow` 读取、限制上限 128 KiB，并执行 `scanForSecrets` 扫描；命中秘密则屏蔽正文（`allowed: false, reason: 'secret_redacted'`）。
  - 返回安全逻辑路径 `displayPath`（项目相对路径、`~/.qwen/skills/...` 或 `<extension>/...`），不泄露宿主机任意绝对路径。
  - 当已加载正文与允许的当前源同时存在时进行比对并设置 `differsFromCurrentSource` / `differsFromLoaded`，明确提示磁盘内容是否已偏离会话快照。
- **已加载正文秘密过滤：** `loadedBody` 同样经过 `scanForSecrets` 检查，命中秘密时予以屏蔽而不原样回显。

#### 内置与 MCP 工具（`kind: 'builtin_tool' | 'mcp_tool'`）

- 在当前会话 `config.getToolRegistry()` 中按精确注册名查找，并严格依据 `tool instanceof DiscoveredMCPTool` 隔离内置工具与 MCP 工具，禁止跨类查询。
- 被禁用或对模型隐藏的工具不予暴露。
- 提取实际向模型声明的定义：`description`、由 `parametersJsonSchema ?? parameters` 解析的结构化 `parameters` 参数表，以及格式化后的 `rawSchema`（上限 128 KiB）。不读取、不返回工具实现源码。
- MCP 工具附带来自 `DiscoveredMCPTool` 身份的 `serverName` 与 `serverToolName`。
- 证据来源为 `declared_schema`。

#### 自动记忆公开条目（`kind: 'auto_memory'`）

- **排除受保护指令：** `config.getAutoMemoryPrompt()` **绝不**包含在任何预览负载中；每个自动记忆响应都携带 `protectedInstructionsOmitted: true`。
- **公开目录列表（未传 `scope`/`entry`）：**
  - 仅解析属于当前会话 `config.getProjectRoot()` 的受信任记忆根目录（`project`、受信任时的 `team`，以及当前会话启用的 `user`）。
  - 使用 `listTrustedMemoryMarkdownFiles` 与 `readMemoryTopicFile`（基于 `openNoFollow` 与根目录包含校验）枚举 Markdown 主题条目。
  - 解析公开 frontmatter 元数据（`name`、`description`、`type`、`category`），对照当前会话 `config.getAutoMemoryContext()` 标注 `inInjectedCatalog`，并对元数据与内容运行 `scanForSecrets`。命中秘密的条目被屏蔽并计入 `redactedCount`，绝不泄露秘密原文。
  - 如实报告会话的 `recallMode`（`legacy` | `structured` | `disabled` | `unknown`）及 `catalogEvidence`（命中会话注入目录时为 `injected_catalog`，仅存在磁盘受信任公开条目如 structured recall 时为 `current_memory_entry`，否则为 `unavailable`）。
- **单条公开条目下钻（`scope` + `entry`）：**
  - 要求 `entry` 精确命中该作用域根下白名单枚举出的 `relativePath` 集合（绝不将用户输入直接拼接成文件路径）。
  - 未受信任工作区（`trusted === false`）拒绝读取 `team` 条目（`untrusted_workspace`）。
  - 通过 `openNoFollow` 读取、限制上限 128 KiB，经 `scanForSecrets` 检查（命中则屏蔽），返回 `evidence: 'current_memory_entry'`。

### 3. Web Shell 前端界面与渐进披露

- **Skill 分组折叠（`ContextUsageInspectorDetails.tsx`，由 `ContextUsageMessage.tsx` 委托）：**
  - 将 `skills` 分为**已加载**（`loaded === true`）与**仅描述**（`loaded === false`）两组并显示数量。
  - 对于未提供 `loaded` 布尔值的宿主（如 Managed 会话未知加载态），保持平铺展示，绝不误归为「仅描述」。
  - 存在已加载 Skill 时，「已加载」默认展开、「仅描述」默认折叠；仅有「仅描述」Skill 时也支持分组折叠（超过 5 项默认折叠，保持高信息密度）。
  - 在 `@media (pointer: coarse)` 触屏环境下保证展开与条目按钮热区高度不低于 44 px。
- **按需检查触发（`ContextUsageMessage.tsx` / `SessionAnalyticsTabPanel.tsx` / `ContextUsagePanel.tsx`）：**
  - `ContextUsagePanel.tsx` 保持零 daemon 值导入以遵守 `managed-host` 边界；由 `SessionAnalyticsTabPanel.tsx` 检查 daemon 连接上的 `session_context_preview` 能力并下传 `canInspectContextPreview`。
  - 新增可选属性 `onInspectTarget?: (target: ContextInspectorTarget) => void`。
  - 仅在传入该回调时（实时 `ContextUsagePanel` 检测到后端支持 `session_context_preview` 或显式传入 `inspectorReader`），Skill 行、内置工具行、MCP 工具行（传入原始完整注册工具名而非缩短展示名）以及自动记忆行（仅当 `breakdown.instructionFiles !== undefined` 时，绝不在语义不明的旧负载里盲目推断）渲染为可点击只读按钮。
  - 转录区静态 `/context` 卡片与导出 HTML 不传 `onInspectTarget`，且 `ContextUsageInspectorDetails.tsx` 在 `--mode transcript` 构建中被替换为 `ContextUsageInspectorDetails.transcript-stub.tsx`，确保不把正文或检查器代码带入快照或导出包。
- **统一只读检查器对话框（`ContextInspectorPreviewDialog.tsx`）：**
  - 复用 Web Shell 既有 `DialogShell`（`size="lg"`、`allowFullscreen`，通过 `useWebShellPortalRoot()` 挂载）。
  - 展示标题、显式证据来源徽章、读取时间及结构化内容（Skill 按已加载正文 / 描述 / 当前源分区展示并在内容偏离时告警；工具展示描述、响应式参数表与可折叠原始 JSON Schema；自动记忆按作用域展示公开条目并支持按需单条读取，同时显式提示已排除受保护系统指令）。
  - 会话隔离：切换 `sessionId` 时立即关闭预览、中止进行中请求并清空会话级缓存，防止跨会话串数据。
- **五语言国际化与导出渲染器体积门：**
  - 完整覆盖五种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。
  - 检查器对话框专用文案集中在 `packages/web-shell/client/components/artifacts/context-inspector-messages.ts`，并配套空的 `context-inspector-messages.transcript-stub.ts` 在 `packages/web-shell/vite.lib.config.ts`（`TRANSCRIPT_STUBS`）中注册，对导出渲染器贡献 **0 字节**。

## 暴露给后续堆叠 PR（P1 与 P2）的接口

1. **协议与传输层：**
   - `SERVE_STATUS_EXT_METHODS.sessionContextPreview`（`packages/acp-bridge/src/status.ts`）
   - `GET /session/:id/context-preview` 与 `_qwen/session/context_preview`
   - `SERVE_CAPABILITY_REGISTRY.session_context_preview`（`packages/sdk-typescript/src/daemon/capabilities.ts`）
   - `ServeSessionContextPreviewRequest` / `ServeSessionContextPreviewStatus`（`packages/acp-bridge/src/context-preview.ts`）
   - `DaemonSessionContextPreviewRequest` / `DaemonSessionContextPreviewStatus`（`packages/sdk-typescript/src/daemon/context-preview-types.ts`）
   - `DaemonClient.sessionContextPreview` 与 `DaemonSessionClient.contextPreview`
   - `DaemonSessionActions.getContextPreview`（`packages/web-shell/client/daemon/session/types.ts`）
2. **后端收集器：**
   - `packages/cli/src/acp-integration/context-preview-collector.ts` 中的 `collectSessionContextPreview` 与共享脱敏/截断/白名单读盘辅助函数 —— P1/P2 只需扩展请求联合类型与分派分支，无需改动传输链路。
3. **前端检查器：**
   - `packages/web-shell/client/components/artifacts/contextInspectorTypes.ts` 中的 `ContextInspectorTarget` 与 `ContextInspectorReader`
   - `ContextUsageMessage` 的 `onInspectTarget?: (target: ContextInspectorTarget) => void`
   - `ContextUsagePanel` 的 `inspectorReader?: ContextInspectorReader`
   - `packages/web-shell/client/components/artifacts/ContextInspectorPreviewDialog.tsx` —— P1/P2 只需扩展目标联合类型并在同一统一只读对话框中增加对应渲染器。

## 验证与验收标准

- 覆盖 `packages/acp-bridge`、`packages/sdk-typescript`、`packages/cli`、`packages/web-shell` 的包内聚焦单测：
  - 白名单校验、任意路径拒绝、未受信任工作区拦截、秘密扫描屏蔽、受保护指令排除，以及 Skill 已加载快照与磁盘当前源的严格分离。
  - 能力注册表、parity 矩阵、ACP 路由表、HTTP 分发、休眠唤醒与遥测归一。
  - Skill 已加载/仅描述分组与折叠、按需点击读取（打开面板不预拉、无轮询）、切换会话清空缓存、不支持宿主不推断、五语言一致性与空 transcript stub。
- 完整通过 `npm run build`、`npm run typecheck`、`npm run bundle`、`npm run lint`、TS 体积棘轮及 `packages/web-templates` 导出渲染器体积门，且不放宽任何门槛。
- 使用隔离 HOME 的真实 `qwen serve` + 本地桩模型与 Playwright WebKit，在 Desktop（1440×960）、iPad（820×1180）、iPhone（390×844）三端实测并留存前后对照截图与可复用验证脚本。
