# 精简 MCP 工具调用摘要行

[English](web-shell-compact-mcp-tool-summary.md) | [简体中文](web-shell-compact-mcp-tool-summary.zh-CN.md)

状态：已在 `packages/web-shell` 实现（纯前端先行阶段，Aone #90662162）

## 问题与现状

在 Web Shell 对话流中，MCP 工具调用未命中 `TOOL_DISPLAY_NAMES` 时会直接回退显示原始协议名（如 `mcp__browser__new_page`、`mcp__browser__evaluate_script`）。同时 core 的 `DiscoveredMCPTool` 会把 `title` 拼成 `${serverToolName} (${serverName} MCP Server): ${jsonArgs}`，两者叠加后单行标题会重复工具名、附带 MCP 服务名后缀，并直接暴露 `timeout`、完整搜索 URL 与多行 JavaScript 等原始 JSON 参数。

此外，折叠态 `ToolGroup` 摘要行未呈现 MCP 工具失败状态，展开箭头默认隐藏（`opacity: 0`），且 `mcp__browser__*` 工具统一显示通用终端图标。

## 目标

- 折叠态 MCP 工具调用行保持简短、弱于助手正文，在实时任务与历史任务中保持一致且易于扫读。
- 严禁通过正则抓取 JavaScript 源码、HTML、Markdown 或自由文本输出猜测业务意图。
- 在展开的 `ToolExpandedCard` 中保留原始工具名、现有脱敏后的参数与执行结果。
- 在宽屏和打开右栏后的窄栏中，状态标识与展开箭头始终可见且无横向滚动。

## 范围边界

**本次包含：**

- 结构化 MCP 摘要解析（`P1` 显式字段、`P2` 确定性浏览器动作映射、`P3` 通用 MCP 兜底）。
- 折叠态 MCP 摘要行的失败状态图标与错误色提示。
- 可交互的工具摘要行与工具子行默认显示弱化的展开箭头。
- 为 `mcp__browser__*` 和 `mcp__chrome-devtools__*` 工具行渲染浏览器地球图标。
- 将 MCP 取消标记从 CLI 经 Serve 的 ACP 事件发送器和 SDK 规范化逻辑传递到 Web Shell。
- 在展开详情卡中去掉重复的自动生成 `(server MCP Server): {...}` 字符串。

**本次不包含：**

- 修改 core 工具执行、MCP schema 定义或脱敏规则。
- 修改 `McpApp` 的自动展开 / `display: none` 保持机制或宿主远端浏览器接管卡片。
- 修改 `getToolDescription`、`getEmptyMcpToolTitleDescription`、`TOOL_DISPLAY_NAMES`、`ToolHeaderKind` 或内置 `Shell` 工具的折叠态失败摘要行为。
- 修改思考块的展开箭头行为。

## 设计方案（借鉴 Codex 的结构化信源优先级）

`formatMcpToolSummary` 不在前端解析自由文本或脚本内容，仅按以下严格优先级从持久化结构化字段推导摘要：

1. **P1 — 显式语义字段**：读取 `args.title` 或 `args.description`（经控制字符转义并压缩为单行）。失败与取消态会在外层补齐本地化状态文案。这与 Codex 对 REPL / 电脑操作工具使用 `arguments.title` 的约定一致，未来 MCP schema 补充 `title` 后可自动生效。
2. **P2 — 确定性浏览器 MCP 动作（`mcp__browser__*` 和 `mcp__chrome-devtools__*`）**：
   - 打开/导航类（`new_page`、`navigate_page`、`open_page`、`goto`）：仅在 `rawOutput` 为对象时优先读取结构化 `pageTitle` 或 `title`（绝不从文本正则提取），否则通过 `new URL(args.url).hostname` 提取域名（仅接受 `http:`/`https:` 并去掉前导 `www.`），仍无法解析时降级为通用页面文案。
   - 脚本执行类（`evaluate_script`、`execute_script`、`run_script`）：固定展示通用脚本动作，绝不读取 `args.function`。
   - 其他常见浏览器动作（`click`、`fill`、`take_screenshot`、`take_snapshot`、`wait_for`、`close_page`、`list_pages`、`select_page`）：按阶段（`running`、`completed`、`failed`、`cancelled`）返回简洁动作短语。
3. **P3 — 通用 MCP 兜底**：其余 `mcp__<server>__<tool>` 调用在 `title` 为空或属于自动生成格式（`mcp__...`、JSON 参数串或 `tool (server MCP Server): ...`）时，渲染为 `正在调用/已调用/调用 ... 失败/已取消调用 <server>.<tool>`（若 `MCP Server` 标题存在，则优先从中还原未截断的服务名与工具名）。具有语义的自然语言 `tool.title`（如 `Inspect check runs`）及 `mcp__generated-ui__generated_ui_show` 返回 `null`，保留现有渲染路径。

## 交互、状态与响应式表现

- **避免重复前缀**：`formatToolGroupSummary`、`SingleToolSummary` 与 `formatSingleToolSummary` 直接使用 `formatMcpToolSummary.text`，避免出现「正在执行 正在打开 ...」这类重复动词。
- **四态反馈**：执行中保留流光动效；成功态保持弱化静止；失败态在折叠态 `ToolGroup` 按钮与展开态 `ToolLine` 上同时显示 `StatusIcon`（`iconError`）和错误色文案；取消态展示弱化取消文案。
- **展开详情保真**：点击展开任意 MCP 工具行后，`ToolExpandedCard` 的 `title` 保留原始工具名（如 `mcp__browser__evaluate_script`），正文由 `GenericToolDetails` 展示脱敏后的 `Arguments` 与 `Result`，且不再在 `expandedCardDetail` 中重复显示自动生成的 `(browser MCP Server): {...}` 原始标题。
- **长摘要子行保护**：MCP 摘要行禁用 `descExpandable`，防止页面标题超过 60 字符时在展开 `ToolLine` 后被从标题行移除。
- **取消信号**：实时执行和历史回放都通过 ACP 结果的 `_meta.wasCancelled` 标记 MCP 取消。回放读取持久化的 `toolCallResult.status`。SDK 将它还原为取消状态，不依赖提示取消事件的顺序，也不根据工具输出猜测。缺少此标记的旧版事件仍可能显示为失败。
- **摘要上限**：显式标签和结构化页面标题最多显示 120 个字符，展开后保留完整的脱敏详情。
- **窄栏与常显箭头**：`.groupWrap` 和 `.chatSummary` 均限制宽度，只有 `.chatSummary` 设置 `overflow: hidden;`，`.chatSummaryInline .lineArg` 设置 `flex: 0 1 auto;`，`.chatChevronRight` 与 `.lineChevronRight` 默认 `opacity: 0.55`（hover / focus / 展开态升至 `1`），短摘要紧邻箭头、长摘要单行省略且状态与展开入口始终可见。

## 约束与风险

- **兼容性约束**：现有测试锁定了 `getToolDescription`、`TOOL_DISPLAY_NAMES` 与 core 的一致性、`Shell` 折叠态失败摘要以及 `McpApp` iframe 状态保持。本次以新增纯函数为主，仅在 `singleMcpSummary?.phase === 'failed'` 时显示折叠态失败标识，控制改动边界。
- **结构化标题覆盖率**：在 browser MCP 服务端尚未输出 `args.title` 或结构化 `rawOutput.pageTitle` 前，`new_page` 展示域名（如 `so.m.jd.com`），以换取实时与历史任务的一致性和可预测性。

## 验证计划与验收标准

1. 连续调用带长查询串与 `timeout` 的 `new_page` 以及多行 JS 的 `evaluate_script` 时，中英文下执行中、成功、失败与取消态均显示简短单行摘要，不重复工具名、不含 MCP 服务名后缀、原始 JSON、查询串或脚本正文。
2. 点击摘要或箭头可查看原有工具名、脱敏参数与结果，且不重复显示自动生成的 `(browser MCP Server): {...}` 标题行；再次点击可收起恢复短摘要。
3. 宽屏和窄栏下过长摘要单行省略，状态与展开入口始终可见，无横向滚动；实时与历史任务共用同一纯函数推导。
4. `McpApp`、工具执行、脱敏与非 MCP 工具行为保持不变。

## 验证项

- `packages/web-shell/client/i18n.tool-summary.test.ts`（全部 `toolSummary.*` 键的中英文对齐）
- `packages/web-shell/client/components/messages/toolFormatting.mcp-summary.test.ts`
- `packages/web-shell/client/components/messages/ToolGroup.mcp-summary.test.tsx`
- `packages/sdk-typescript/test/daemon-ui-transcript.test.ts`
- `packages/web-shell/client/components/messages/toolFormatting.drift.test.ts`
- `packages/web-shell/client/components/messages/ToolGroup.test.tsx`
- `packages/web-shell/client/components/messages/ToolApproval.test.tsx`
- `packages/web-shell/client/components/artifacts/TurnCallsPanel.test.tsx`
- `npm run build && npm run typecheck && npm run lint`
