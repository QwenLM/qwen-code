# Web Shell 上下文检查器 — 上下文组成（P1）

[English](context-inspector-composition.md) | [简体中文](context-inspector-composition.zh-CN.md)

## 问题

右侧上下文面板（`ContextUsagePanel`）目前仅展示总容量、自动压缩余量与分类估算汇总，用户无法在面板内进一步核查当前活跃上下文窗口的组成细节：

1. 系统提示词如何分层组织（缓存前缀顺序、当前输出风格、指令文件层），同时不泄露宿主内部指令。
2. 哪些启动上下文（环境快照、Git 快照、日期提醒、MCP / 延迟工具前导槽位）进入了当前会话。
3. 当前活跃历史是否已经发生压缩，以及替代早期对话的压缩摘要具体包含哪些用户可见信息。
4. 活跃对话中每一轮的消息上下文占用如何分布（用户输入、助手回复、工具调用与返回、媒体附件），以及在所有用户可见组成内容中进行即时检索。

## 三层 Stack 分工边界（P0 / P1 / P2）

本设计对应三层 Context Inspector Stack 的 **P1** 层：

- **P0（上游，P1 不触碰）**：`ContextUsageMessage.tsx`、Skills / 工具 / 记忆逐项预览、通用预览界面与通用后端预览通道。
- **P1（本设计）**：新增独立、按需加载的 `ContextComposition` 组件与后端只读采集模块，仅在 `ContextUsagePanel.tsx` 尾部少量挂载，使用独立 i18n 前缀（`contextComposition.*`）。
- **P2（下游，P1 不触碰）**：实际发送请求投影（actual request projection）与相邻请求 diff。

## 设计

### 安全、隐私与诚实性约束

1. **白名单式用户可见披露**：后端仅返回经宿主明确允许且来源可核实的用户可见文本：
   - 环境启动快照（日期、CLI 版本、操作系统、Shell、工作区目录结构），剥离 `<system-reminder>` 外壳。
   - 工作区 Git 启动快照中的围栏 `git:` 行，剥离内部提示引导语。
   - 独立日期提醒中的日期事实文本。
   - 当前活跃压缩摘要正文：强制经 `stripAnalysisBlock` 剥离 `<analysis>` 推理草稿、经 `stripCompactionTranscriptHint` 剥离转录路径提示、剥离内部续写尾注（`RESUME_TRAILER`）与合成提醒标签。
   - 活跃轮次中的有界用户输入与助手可见文本摘要（严格排除 `part.thought === true`、`thoughtSignature` 与 `redacted_thinking`）。
2. **内部指令默认闭门（Fail-Closed）**：
   - 内置核心系统提示词正文、发行商身份覆盖（`QWEN_SYSTEM_IDENTITY_MD`）、`QWEN_SYSTEM_MD`、多模态媒体引导、运行期/追加系统指令（`liveAppendSystemPrompt` / `appendSystemPrompt`）、自动记忆提示模板、MCP 服务器指令正文、延迟工具引导文案，以及任何未识别的前导 `<system-reminder>` 块一律设为 `visibility: 'metadata_only'`，仅展示非敏感元信息与估算 token 数。
   - 轮次消息中的 `<system-reminder>`、`<qwen:...>`、`<task-notification>`、`<plan-mode-active>`、`<background-tasks>` 与 `<analysis>` 块在提取预览前全部剥离。
   - P1 不导出原始工具调用参数或工具返回正文；轮次仅报告工具调用次数、去重工具名、分类估算 token 与微压缩标记。
3. **密钥脱敏**：所有用户可见字符串在返回前均经 `redactCompositionSecrets` 脱敏（复用 core 的 `redactUrlCredentials`，并覆盖 Bearer / Authorization 头、常见云与模型 API Key、GitHub/Slack Token、PEM 私钥块及通用 `token`/`secret`/`api_key`/`password` 赋值），同时计数写入 `redactionStats.secretsRedactedCount`。
4. **跨会话与跨工作区隔离**：
   - 路由 `GET /session/:id/context-composition` 归属为 **live-session-owner 作用域**，HTTP 侧走 `withOwnerReadSession`，ACP-HTTP 侧走 `requireOwned`，与 `GET /session/:id/context-usage` 保持一致；未知、未受信任、歧义、启动中、排空中或已移除的工作区一律按声明语义失败，绝不回退到主运行时。
   - 采集器仅读取目标会话自身的 `Config` 与活跃 `LlmChat`，绝不回退读取进程全局单例 `uiTelemetryService`，避免多会话共享 ACP 子进程时的跨会话数据串漏。
5. **来源与准确度标注（不以累计消耗冒充上下文）**：
   - 每个区块与轮次均显式标注 `accuracy`：`actual`（活跃会话最近单次请求由服务商报告的 prompt tokens）、`estimated`（本地 `estimateContextTextTokens` 启发式估算）、`compressed`（已压缩摘要或微压缩清理内容）或 `unavailable`（会话尚未初始化或宿主未提供组成读取器）。
   - 绝不使用会话累计计费消耗冒充当前上下文占用。
6. **不用模型、不轮询、不持久化原始请求**：
   - 采集全程为内存只读操作：不触发模型调用、不设轮询定时器、不向磁盘持久化原始请求或缓存副本。
   - 将 `SERVE_STATUS_EXT_METHODS.sessionContextComposition` 登记至 `HYDRATING_ACP_EXT_METHODS`：仅当用户主动展开检查器时透明唤醒已休眠会话；面板折叠时零请求、零唤醒。

### 后端架构

- **类型契约**：`packages/acp-bridge/src/context-composition-types.ts`（经 `@qwen-code/acp-bridge/status` 导出）与 `packages/sdk-typescript/src/daemon/context-composition-types.ts`（经 `@qwen-code/sdk/daemon` 与 `@qwen-code/web-shell/daemon-react-sdk` 导出）。
- **独立采集模块**：`packages/cli/src/acp-integration/session/context-composition.ts` 实现 `redactCompositionSecrets` 与 `collectContextComposition(config)`。
- **ACP 扩展方法**：新增 `SERVE_STATUS_EXT_METHODS.sessionContextComposition`（`qwen/status/session/context_composition`），在 `acpAgent.ts` 中少量委托分发，并经 `AcpSessionBridge.getSessionContextComposition` 暴露。
- **HTTP 与 ACP-HTTP 路由**：
  - 新增独立路由模块 `packages/cli/src/serve/routes/session-context-composition.ts`，经 `withOwnerReadSession` 注册 `GET /session/:id/context-composition`，并登记到 `legacySessionTelemetryRoutes`。
  - 在 `acpRouteTable.ts` 与 `acp-http/dispatch.ts` 中映射 `GET /session/:id/context-composition` → `_qwen/session/context_composition`（带 `requireOwned` 校验）。
- **响应体积边界**：
  - 启动上下文与压缩摘要预览分别设字符上限（`6,000` / `8,000`）；每轮用户/助手预览各限 `600` 字符；轮次列表最多保留最近 `100` 轮并显式返回 `truncated` 与 `omittedEarlierTurns`。

### 前端架构（`ContextComposition`）

- **尾部挂载与按需加载**：
  - 在 `ContextUsagePanel.tsx` 尾部挂载，默认折叠（“上下文组成”），打开上下文面板时不发额外请求。
  - 用户主动展开时通过可选的中性 `compositionSource` 或 `sessionActions.getContextComposition({ silent: true })` 按需拉取一次，支持 StrictMode 在途去重以及卸载/切换会话时中止取消。
  - 面板手动刷新或压缩完成后递增 `refreshRevision`：仅在已展开时重新读取；折叠态仅标记缓存过期，待下次展开再读取。
- **中性视图契约与内容检索**：
  - `context-composition-view.ts` 定义与后端无关的 `ContextCompositionSource` / `ContextCompositionReading` 契约，以及纯客户端检索函数 `searchContextComposition`，统一搜索系统提示公开层元信息、启动上下文、压缩摘要、以及每轮用户/助手摘要与工具名。
  - 命中高亮通过 React 节点（`<mark>`）安全渲染，禁止使用 `dangerouslySetInnerHTML`。
- **信息密度、无障碍与触控**：
  - 内部拆为四个可折叠分区：系统提示词、启动上下文、压缩摘要、活跃轮次。
  - 具备语义化区域与搜索框标签（`role="search"`）、`aria-expanded` / `aria-controls`、`aria-live="polite"` 匹配数播报与 `:focus-visible` 焦点轮廓。
  - 桌面端保持紧凑行高（`28-32px`）；`@media (pointer: coarse)` 触控端保障 `>= 44px` 交互热区，且在 `390px` 手机视口下无横向溢出。
- **五语言与导出渲染器零增量**：
  - 独立文案文件 `context-composition-messages.ts` 完整覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 五种语言，统一使用独占前缀 `contextComposition.*`；在 `vite.lib.config.ts` 的 `transcript` 模式下别名映射至空壳 `.transcript-stub.ts`，保证导出渲染器体积增量为 `0` 字节。

## 验证与验收标准

1. 单元测试覆盖：
   - 密钥脱敏（URL 凭据、Bearer/Authorization、API Key、私钥块、通用敏感键值）。
   - 严防泄露：内置系统提示词正文、`liveAppendSystemPrompt`、`part.thought === true`、`<analysis>` 草稿、`<system-reminder>` / `<qwen:*>` / `<task-notification>` 标签以及进程全局 `uiTelemetryService` 数值均不得出现在输出中。
   - 未压缩、已压缩（含恢复附件与保留尾部）以及微压缩工具结果的准确归类与标注。
   - 路由所有权隔离（`withOwnerReadSession`）、ACP-HTTP 分发、SDK 客户端与遥测路由清单一致性。
   - 前端按需加载（折叠 0 请求、展开 1 请求、无轮询）、内容检索与高亮、准确度与脱敏徽标、Managed/不可用降级、键盘无障碍与五语言一致性。
2. 静态与构建门禁全部通过且不放宽任何阈值：`npm run build`、`npm run typecheck`、`npm run bundle`、`npm run lint`、TS 文件体积棘轮与导出渲染器体积门。
3. 真实隔离 daemon + 本地桩模型 + Playwright WebKit 在桌面（`1440×960`）、iPad（`820×1180`）、iPhone（`390×844`）三端完成改前/改后实拍与交互验证（展开组成、查看压缩摘要、按轮次查看、内容搜索、无横向溢出、触控热区 `>= 44px`）。
