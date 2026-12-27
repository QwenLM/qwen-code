# Web Shell Watch and Fix 对话优化 S2：`autofix_pr` 专属紧凑工具摘要

[English](2026-12-17-web-shell-autofix-pr-tool-summary.md) | [简体中文](2026-12-17-web-shell-autofix-pr-tool-summary.zh-CN.md)

状态：已实现（2026-12-17），已在 PR #21015 中与 S1、S3 集成。

本文档覆盖 Web Shell Watch and Fix 对话呈现优化的 **切片 2**：为消息流中的
`autofix_pr` 工具调用提供专属紧凑摘要。实现基于
`packages/web-shell/client/components/messages/` 现有工具渲染链路，严格限定在工具展示层。

## 1. 背景与问题

Watch and Fix 循环期间，每一轮在 Web Shell 中表现为一串 `autofix_pr` 工具调用
（`prepare`、`schedule`、`round-begin`、`round-finish`、`status`、`push`、`sync`、
`reply`、`ci-log`、`rerun`、`cleanup`、`fix-end`、`unattended`、`attended`）。目前这些调用沿用通用工具外观：

- 标题描述来自调用标题或 `args.command`，因此一轮调用会重复展示机器式参数，例如
  `autofix-pr prepare 20820 --repo QwenLM/qwen-code --host github.com --auto-workspace --watch --autonomous`，
  而不是直接说明动作和 PR。
- 折叠结果摘要取自 `rawOutput` 第一行；对 helper 命令来说这是一整行很长的 JSON
  （`{"worktreePath":"/…","branch":"…",…}`），常在键中间被截断，无法说明本轮实际决定或做了什么。
- 独立失败调用的拒绝原因可能被原始第一行掩盖，不够醒目。

正常的 Watch and Fix 应当安静、可扫读：显示真实动作、PR 以及有记录载荷依据的结果，同时让参数和原始输出默认收起、按需展开。错误、等待中的审批与未知形状必须保持可见，不能被紧凑呈现吞掉。

## 2. 已核实的 ACP 与历史载荷

解析器按实时 ACP 与历史 transcript 两种形状编写，并在源码与实际本地会话记录中核对过。

### 实时 ACP 帧

- 工具调用创建（`packages/cli/src/acp-integration/session/emitters/tool-call-emitter.ts`）
  发送 `_meta.toolName = "autofix_pr"`，标题为
  `"AutofixPr: autofix-pr <command> …"`，`rawInput` 即工具参数对象（例如
  `{ "command": "round-begin", "pr": 20820, "task": "c2716426818c" }`）。
- 工具结果更新把 helper 输出同时作为文本 content block 和字符串 `rawOutput` 发送。对 helper 命令，该字符串是一段紧凑 JSON
  （`prepare`、`schedule`、`round-begin`、`round-finish`、`status`、`push`、`sync`、`reply`、`ci-log`、`rerun`、`cleanup`、`fix-end`）。对工具原生命令 `unattended` 与 `attended`，它是 core 工具输出的纯英文消息。失败时是拒绝或错误文本，例如：
  `autofix-pr round-finish refused: {"refused":"failed","next":"needs_human","message":"…"}`
  其后跟着 stderr/堆栈行。
- Web Shell 把工具状态映射为 `pending` / `in_progress` / `completed` / `failed`（另有 `wasCancelled`）。

### 历史 transcript 块

- 持久化会话记录把模型侧 `functionCall` 存成带嵌套 `arguments` 的 `tool_call`；daemon transcript 适配器（`daemonToolBlockToToolCall` / `getToolArgs`）在 Web Shell 看到工具调用前将其解包为 `toolName: "autofix_pr"` 与直接参数对象。
- 较大的 `resultDisplay` 在原始会话文件中可能以 `$qwenDisplayEnvelope` 压缩形式保存；transcript 校验会在消费者读取块之前还原，因此浏览器收到的 `rawOutput` 是 JSON 字符串（或拒绝文本）。渲染器仍把未还原的信封或其他非字符串对象保守视为未知。
- 历史 `round-begin` 与 `round-finish` 记录携带与实时帧相同的 JSON 字段名（例如 `action: "fix"`、`eventCount: 13`、`phase: "done"`、`pushed`、`replied`、`reply`、`sync`、`push`）。

## 3. 目标与非目标

### 目标

1. 为已识别的 `autofix_pr` 命令显示专属紧凑摘要：真实动作标签加 PR 号，并跟随仅来源于记录参数与载荷字段的结果。
2. 参数和原始输出默认收起，通过现有行/组展开与 `GenericToolDetails` 载荷卡片按需展开。
3. 失败、取消/失败输出、破坏性丢弃与等待中的审批保持可见：即使规范化工具状态为 `completed`，transcript 的 `wasCancelled` 标记也始终显示为取消；工具完成前绝不声称动作已完成，也不改动审批 UI 路径。
4. 对未知命令、缺失参数、畸形 JSON、未知枚举值或非字符串输出对象保守回退到现有通用工具呈现。
5. 所有新增用户可见文案放在独立五语模块（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）中，不修改共享 i18n 目录。

### 非目标

- S2 本身不修改后端路由/工具、`MessageList` 或共享 i18n 目录文件（`i18n*.ts`）；在集成的 PR #21015 中，`MessageList` 与目录文件由兄弟切片 S3 修改，`UserMessage` 由兄弟切片 S1 修改。
- 不新增常驻看守卡片、跨轮合并（S3）、事件摘要（S4）或需介入突出（S5）；这些属于独立切片。
- 不按当前 PR 状态反向改写历史工具调用，不隐藏真实写操作、失败、审批请求，不改变模型上下文或存储。
- 由集成的 PR #21015 运行全仓构建、类型检查、lint、打包与联合 E2E；运行中的常驻 daemon 不重启。

## 4. 方案

### 4.1 纯视图模型：`autofix-pr-tool.ts`

`packages/web-shell/client/components/messages/autofix-pr-tool.ts` 导出：

- `AUTOFIX_PR_TOOL_COMMANDS`：15 个已识别命令名（带漂移测试，对照
  `packages/core/src/tools/autofix-pr.ts` 中的 `AUTOFIX_PR_COMMANDS`）。
- `getAutofixPrToolView(tool)`：对已识别的 `autofix_pr` 调用返回 `{ command, pr, result }`；否则返回 `undefined`，让调用走现有通用路径。

`pr` 只来自正整数 `args.pr`。`result` 是判别联合；已知命令的输出不符合预期形状时为 `null`（标题仍显示动作 + PR，结果回退到现有通用摘要）。

### 4.2 结果映射（只用有依据字段）

| 命令                        | 使用的有依据字段                                                                                                                                                                                                                                                                                   | 紧凑结果示例                                                                                    |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `prepare`                   | `resumed`、`tookOver`、`resolvedWorkspaceMode`（`worktree` / `in_place`）、`autonomous`                                                                                                                                                                                                            | `resumed · worktree · autonomous`                                                               |
| `schedule`                  | `every`、`reply === false`                                                                                                                                                                                                                                                                         | `every 2 min`、`every 2 min · replies off`                                                      |
| `round-begin`、`snapshot`   | `action`（`fix` / `wait` / `stop` / `resync` / `blocked` / `budget` / `skip`）、`eventCount`、数值型 `events` 或 `events.length`、`reason`（`blocked`/`budget`/`skip`）、`autoDiscarded`、`dropped`、`unpushed`、`abandonedFix`、`moved`、`resyncAttempts`、`syncAction`、`timedOut`               | `needs fix · 13 events`、`waiting · 1 event`                                                    |
| `round-finish`              | `phase`（`done` / `sync` / `push` / `discard` / `reply_failed` / `budget`）、`pushed`、`adopted`、`sha`、`replied`、`reason`、`replyError.{refused,message}`、嵌套 `sync.discardedChanges`、嵌套 `sync.dropped`、`reachedMaxPushes`、`resolveRetryError`、嵌套 `sync.abandonedFix`/`sync.timedOut` | `pushed 685bd95 · replied`、`stopped at push: …`、`reply refused (failed): …`                   |
| `push`                      | `pushed`、`action`（`resync` / `stop` / `budget`）、`sha`、`reason`                                                                                                                                                                                                                                | `pushed 685bd95`、`needs resync`、`nothing to push`                                             |
| `sync`                      | `synced`、`moved`、`unpushed`、`dropped`、`action`（`merge`）、`reason`、`discardedChanges`、`abandonedFix`、`timedOut`                                                                                                                                                                            | `synced · head moved · 47 unpushed`、`needs merge: …`、`synced · discarded uncommitted changes` |
| `reply`                     | `posted.length`、`skipped`、`resolvedThreads.length`、`resolveSkipped.length`                                                                                                                                                                                                                      | `posted 1 reply · resolved 2 threads`                                                           |
| `ci-log`                    | `jobs.length`                                                                                                                                                                                                                                                                                      | `2 jobs`                                                                                        |
| `rerun`                     | `rerun`、`deferred`、`checks.length`、`action`（`resync`）、`reason`                                                                                                                                                                                                                               | `rerun requested (2 checks)`、`rerun deferred`、`not rerun: …`                                  |
| `cleanup`                   | `removed`                                                                                                                                                                                                                                                                                          | `removed`、`kept`                                                                               |
| `fix-end`                   | `agent.status`（`completed` / `failed` / `cancelled`）、`lostSnapshot`                                                                                                                                                                                                                             | `fix claimed · completed`、`snapshot lost`                                                      |
| `status`                    | `watches.length`、匹配 PR 的看守状态（`needsHuman`、`ended`、`stopped: merged/closed`、`fix.fresh`、`watch`、`unreadable`）                                                                                                                                                                        | `needs human: 2`、`watching`、`PR merged`、`no watch`                                           |
| `unattended` / `attended`   | core 原生成功消息的精确前缀                                                                                                                                                                                                                                                                        | `unattended fixes allowed`、`already allowed`、`fixes require approval`                         |
| 已取消（`wasCancelled`）    | transcript 取消标记（即使规范化工具状态为 `completed`），以及已知的取消拒绝消息也会归一化为 `cancelled`                                                                                                                                                                                            | `cancelled`                                                                                     |
| 失败（`status === failed`） | 编码拒绝行 `{refused, message}` 或首条非空错误行                                                                                                                                                                                                                                                   | `refused (failed): Command failed: gh pr view …`                                                |

摘要中 SHA 缩短为前 7 位；较长细节/消息压成单行并裁剪到 120 字符。结构化规则：`status.failed` 结果始终渲染为错误摘要；`pending` 或 `in_progress` 调用返回 `result: null`，不编造动作结果。

### 4.3 独立五语文案模块

`packages/web-shell/client/components/messages/autofix-pr-tool-messages.ts`
定义 `AUTOFIX_PR_TOOL_MESSAGES: Record<WebShellLanguage, AutofixPrToolCopy>`，覆盖
`en`、`zh-CN`、`zh-TW`、`ru`、`ar`，并导出
`formatAutofixPrToolView(view, language)`。它不修改任何共享 i18n 目录或翻译目录文件。模块按同一接口做类型约束，缺少 key 会编译失败；测试验证五语结构一致以及 `zh-TW` 输出不含简体专用字形。

### 4.4 `ToolGroup.tsx` 渲染接入

S2 本身唯一修改的既有文件是 `packages/web-shell/client/components/messages/ToolGroup.tsx`（集成的 PR #21015 中其他既有文件来自兄弟切片 S1/S3）：

- `ToolLine` 按当前语言调用 `getAutofixPrToolView` 与 `formatAutofixPrToolView`。对已识别调用，把通用标题描述替换为 `action PR #n · result`，用有依据结果作为折叠输出行，并用紧凑摘要作为展开卡片详情。
- `getSingleToolSummaryInfo` 与 `formatSingleToolSummary` 使用同一紧凑摘要（并接受可选 `WebShellLanguage`，非 UI 调用默认 `en`），用于独立调用的标题。已完成的多工具组标题保持聚合计数，展开后在每一行显示紧凑摘要。
- 原始参数和原始输出仍由现有展开卡片内的 `GenericToolDetails` 载荷区承载；默认不展开。多工具组中，行摘要保持紧凑，展开行后才渲染原始细节。
- 错误在紧凑摘要中保持可见（`refused (failed): …` 或原始首行回退），完整拒绝/堆栈仍可展开。
- 审批路径未改动：`ToolGroup` 继续走 `hasApprovalTool` 直接渲染行的路径，由 `MessageList` 负责审批弹窗。等待期间紧凑标题只显示动作 + PR，不显示伪造的完成结果。

### 4.5 保守回退规则

- 未知 `command`、缺失 `command` 或缺少对象参数：`getAutofixPrToolView` 返回
  `undefined`，原样使用通用描述/结果路径。
- 已知命令但 JSON 畸形、缺少必填字段、`action`/`phase` 未知或输出不是字符串对象（包括未还原的显示信封）：标题仍显示已识别动作 + PR，结果回退到现有通用结果摘要（紧凑原始首行）并可展开原始载荷。
- 失败且无任何可读文本时仍显示本地化的 `failed` 摘要。

## 5. 设计决策与理由

1. **只从实际记录字段解析。** 载荷形状取自在
   `packages/cli/src/commands/autofix-pr/` 与 core 工具中的真实实现，而不是从展示文本猜测。helper 的通用英文消息不做解析，唯一例外是 core 自己拥有的工具原生 `unattended` / `attended` 精确消息前缀。
2. **摘要在行/组摘要层处理，不进工具后端。** 改动留在客户端工具渲染路径，模型上下文、存储 transcript、ACP 帧与后端路由均不变。
3. **折叠与展开共用一条紧凑摘要。** Watch and Fix 的轮次在 transcript 中多为独立单工具组；组摘要按钮只显示 `SingleToolSummary` 文本。把动作/PR 标题与有依据结果合并在该摘要里，可以让折叠态有信息量，又无需新增自定义 CSS 或组件。
4. **用独立本地文案模块而非改共享目录。** 本切片与共享五语目录解耦，同时满足五语要求，也与 Web Shell 现有本地消息模块模式一致。
5. **错误要显眼，未知要保守。** 失败调用产生明确错误摘要；未知/不完整输出只抑制派生解释，绝不隐藏原始载荷。

## 6. 约束与风险

- Web Shell 客户端不能为工具命令表导入 `@qwen-code/qwen-code-core` 运行时；单测通过读取 core 源码守住命令表漂移。
- `zh-TW` 文案必须避免简体专用字形；文案测试使用仓库的
  `SIMPLIFIED_ONLY_GLYPHS` 字表。
- 独立静态 transcript 导出通过 `ToolGroup.tsx` 的 transcript 模式门控跳过 S2 摘要，以守住导出包体积预算；S2 本身无需 transcript stub 或改 Vite 入口。
- 由于紧凑标题现在包含裁剪后的结果，很长的失败消息在标题中有意截断；完整内容仍保留在展开的原始载荷区。
- `formatToolGroupSummary` 与 `formatSingleToolSummary` 接受末尾可选 `language` 参数（默认 `en`），使独立行与活动子代理组摘要使用本地化的 autofix 文案而不破坏既有调用；已完成的多工具组仍只聚合计数。

## 7. 验证计划

本切片已运行的定向检查：

- `packages/web-shell/client/components/messages/autofix-pr-tool.test.ts`：
  实时 ACP 与历史 `rawOutput` 形状、全部已识别命令、status 看守状态、拒绝解析、运行/等待态行为、对照 core `AUTOFIX_PR_COMMANDS` 的漂移守卫，以及保守回退。
- `packages/web-shell/client/components/messages/autofix-pr-tool-messages.test.ts`：
  五语结构一致、动作标签翻译、静态字符串与格式化样例的 zh-TW 字形检查、SHA 缩短、裁剪及关键本地化示例。
- `packages/web-shell/client/components/messages/autofix-pr-tool.ui.test.tsx`：
  jsdom ToolGroup 渲染——独立紧凑摘要不含原始参数、展开后可见原始参数/输出、多工具行摘要与原始细节展开、失败摘要与展开后的完整拒绝文本、审批等待行可见且不提前显示完成结果、通过独立文案的中文本地化、未知输入通用回退。
- 回归：既有 `ToolGroup.test.tsx`、`LiveCommandSummary.test.tsx`、
  `ShellHistory.test.tsx`、`toolFormatting.test.ts` 套件。
- 格式化、ESLint、Oxlint 与包级 `tsc --noEmit`（仅剩两条无关的基线 daemon-status 夹具 TS2307 错误）。

在 PR #21015 集成改动上运行全仓构建、类型检查、lint 与联合 Chromium E2E。

## 8. 验收标准

1. 已识别的 `autofix_pr` 调用显示紧凑的动作 + PR 标题和由记录参数/载荷推导的有依据结果。
2. 参数与原始输出默认收起，可通过现有展开交互查看。
3. 失败调用在紧凑摘要中显示拒绝/错误；完整原始错误可展开；等待中的审批仍经现有审批路径渲染，不显示伪造的完成结果。
4. 未知命令、畸形载荷、未知枚举值与非字符串输出保守回退，且不隐藏原始细节。
5. S2 的所有新文案在独立模块中提供 `en`、`zh-CN`、`zh-TW`、`ru`、`ar`；S2 本身不修改后端或共享翻译文件，集成 PR #21015 中的 `UserMessage`、`MessageList` 与目录文件仅由兄弟切片 S1/S3 修改。
6. 上述定向测试与检查通过，并纳入 PR #21015 的集成验证。

## 9. 待决问题 / 后续

- S3（连续无变化巡检跨轮折叠）、S4（事件摘要）与 S5（需人工接入/介入突出）仍是独立切片，可复用同一视图模型/文案模式。
- 若未来新增 `autofix_pr` 命令，core 命令表漂移测试会失败，直到视图模型与五语文案一并扩展。
