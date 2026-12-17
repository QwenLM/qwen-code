# Web Shell Watch and Fix 对话显示优化（S3）：连续无变化自动巡检跨轮次折叠

[English](web-shell-watch-fix-check-collapse.md) | [简体中文](web-shell-watch-fix-check-collapse.zh-CN.md)

状态：已实现（切片 S3）。静态导出保留 S1–S3 对应的原始记录。

日期：2026-12-17

## 问题陈述

长时运行的 `/autofix-pr` 看守会在会话内定期触发自动巡检轮次。当 PR 处于安静期（例如多轮定时触发期间 CI 仍在排队或运行中）时，每一次自动巡检都会在 Web Shell 对话里新增完整的一轮——包含自动触发用户行、工具调用/轮次折叠行以及可选的助手回复。持续数十分钟后，重复的无变化巡检会把真正重要的 PR 变化、修复轮次、用户主动发言和需人工介入提示淹没在执行日志中。

Web Shell 既有的后台轮次折叠（`background_round_collapse`）无法覆盖该场景，已核实原因有二：

1. `background_round_collapse` 仅在单个轮次内部折叠 `background_notification_turn_started` 片段，而每次定时 `/autofix-pr` 巡检都会开启独立的顶层 `user` 轮次（`source: 'cron' | 'loop'`）。
2. `autofix_pr` 同时承担写入操作（`prepare`、`push`、`reply`、`rerun`、`round-finish`、`sync --discard`、`stop` 等），因此被明确排除在通用只读后台轮次工具白名单之外。

## 已核实的端到端数据源

在设计展示层折叠之前，已在源码与本机真实会话记录中逐段核实触发、工具结果、持久化与回放链路：

1. **自动触发标识（实时与回放）：**
   - `packages/cli/src/commands/autofix-pr/schedule.ts` 与 `packages/cli/src/serve/routes/pr-link-lifecycle.ts` 生成的定时任务提示词格式为 `Run /autofix-pr tick <owner>/<repo>#<pr>...`。经 `packages/core/src/services/cron-gate.ts`（`buildGatedFirePrompt`）包装后，首行仍完整保留该 tick 提示词，其后附 `\n\nGate output. ...`。
   - 实时投递（`packages/cli/src/acp-integration/session/Session.ts`）发出 `_meta.source = 'cron'`（或 `'loop'`）；cron 触发的持久化记录落盘为 `type: 'user', subtype: 'cron'`（`chatRecordingService` 会把持久化 supertype 归一化为 `cron`）。
   - 回放（`packages/acp-bridge/src/transcript-replay.ts`）会重新发出 `_meta.source = 'cron'`；`packages/web-shell/client/adapters/transcriptToMessages.ts` 将其保留在 `DaemonUserMessage.source` 中，`isAutomaticTriggerSource` 接受 `cron` 与 `loop` 两种来源。
2. **结构化工具结果（实时与回放）：**
   - `packages/core/src/tools/autofix-pr.ts` 直接把辅助命令的标准输出 JSON 同时作为 `llmContent` 与 `returnDisplay` 返回。
   - 实时 ACP（`tool-call-emitter.ts`）将其写入 `rawOutput: resultDisplay`；持久化保存在 `toolCallResult.resultDisplay`；回放（`transcript-replay.ts`）原样回放为 `rawOutput: resultDisplay`，`transcriptToMessages.ts` 保留 `tool.rawOutput`（并对延迟调用包装 `tool_call` 中的 `autofix_pr` 进行解包）。
   - 主巡检命令 `round-begin`（`packages/cli/src/commands/autofix-pr/round.ts`）输出结构化 `RoundBeginOutcome` JSON，包含 `action`、`pr`、`repo`、`host`、`headSha`、`synced`、`moved`、`autoDiscarded`、`dropped`、`unpushed`、`abandonedFix`、`proactiveAuditDue`、`baseBehind`、`lagging`、`truncated`、`eventsOmitted`、`eventCount`、`eventTypes`、`events`、`ciLogs`、`ciNoiseHints`、`preparedHere` 与 `autoCompressRecommended`。
   - 独立回退命令 `snapshot`（`packages/cli/src/commands/autofix-pr/snapshot.ts`）输出 `SnapshotSummary`（`action`、`url`、`headSha`、`lagging`、`baseBehind`、`truncated`、`events`、`eventTypes`），前置可选 `sync`（`packages/cli/src/commands/autofix-pr/sync.ts`：`synced`、`moved`、`dropped`、`discardedChanges`、`unpushed`、`abandonedFix`、`timedOut`）。
3. **`MessageList.tsx` 中折叠前真源的要求：**
   - `applyTurnCollapse` 先于 `applyBackgroundRoundCollapse` 运行，会把已完成轮次的中间步骤（含 `tool_group`）替换为不保留工具参数与 `rawOutput` 的 `turn_collapse` 摘要项。
   - 因此，S3 必须以折叠前的 `displayItems` 作为判定真源，并将满足条件的轮次严格映射回 `applyTurnCollapse` 之后的连续切片。

## 目标

- 将**同一 PR** 连续已完成且经结构化结果确认为无变化的自动巡检轮次合并为一行紧凑计数，展示 PR 编号、无变化巡检次数与可选时间跨度。
- 支持通过点击或键盘（`Enter`/`Space`）原地展开查看全部原始轮次，并可再次折叠收起。
- 当定位/滚动到被折叠轮次内的消息、工具调用或持久化记录，或加载更早历史可能吞掉视口锚点时，自动展开对应分组（以及内部被折起的轮次）。
- 完整支持五种 Web Shell 语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），包含正确的复数形态且 `zh-TW` 不含简体专用字。
- 严格限定在展示层：不修改持久化记录、模型上下文或工具渲染器；集成改动中 `UserMessage` / `ToolGroup` 的 transcript 导出模式门控属于兄弟 S1/S2 摘要，不属于 S3 折叠逻辑。

## 范围边界与明确不做

- **范围内：** `MessageList.tsx` 最小化接入、专属 Watch and Fix 巡检折叠判定模块、专属单行折叠组件、专属五语 i18n 模块及目录接线、双语设计文档、定向单测/DOM/五语测试；集成 S1/S2/S3 所需的 transcript 导出模式门控与 stub。
- **明确不做：**
  - 不向 `UserMessage.tsx`、`ToolGroup.tsx` 或其他工具渲染器加入 S3 折叠逻辑（S1/S2 摘要及各自的 transcript 门控属兄弟切片）。
  - 不新增常驻看守卡片或多行统计块。
  - 不修改后端路由、工具 schema、JSONL 持久化或模型上下文。
  - 不操作本机常驻 daemon；集成 PR #21015 的全仓验证与联合 E2E 不在本切片逻辑内。

## 方案设计

### 1. 失败关闭的轮次判定（`watch-fix-check-collapse.ts`）

折叠前 `displayItems` 中的某个轮次 `[turnStartIdx, turnEndIdx)` **仅当以下全部不变量同时成立时**，才被判定为已完成的无变化自动 Watch and Fix 巡检：

1. **已完成且未被分页截断的轮次：**
   - 当 `isResponding === true` 时，`displayItems` 的最后一轮绝不参与折叠。
   - 位于 `excludedTurnIds` 中的轮次（分页边界轮次、跨页拆分后保持展开的轮次、或被 `hideFirstUserMessage` 隐藏的首条用户消息）绝不参与折叠。
2. **已核实的自动 Watch and Fix 触发：**
   - 轮次首条必须是 `user` 消息，且 `isAutomaticTriggerSource(message.source)` 为真（`'cron' | 'loop'`）。
   - 不包含 `images`、`files`、`sentFrom` 或 `agentMessage` 元数据。
   - 首条非空行匹配 `^\s*(?:Run\s+)?\/autofix-pr\s+tick(?:\s|$)/i`，且不含 `--audit`。
3. **轮次内仅允许安全的消息角色：**
   - 轮次体内所有条目必须是角色为 `thinking`、`tool_group` 或 `assistant` 的 `message`。
   - 只要出现任意 `parallel_agents`、`turn_outputs`、`background_round_collapse`、`system`（报错、通知、取消、轮中注入、压缩提示、后台通知等）、`plan`、`user_shell`、`btw` 或 `insight_*`，立即判定不合格。
   - 任何 `thinking`、`assistant`（以及紧凑模式 `tool_group.thoughts`）不得处于流式状态（`isStreaming === true`），不得归属子代理（`parentToolCallId`），不得携带 `reportedArtifacts`、`agentMessage`、`branchRecordId` 或 `source === 'slash_command'`。
   - 只有结构化结果能证明无变化。第一次已校验检查之前的助手过程说明随轮次折叠；第一次检查之后的每条非空助手回复（包括多次检查之间与最终回复）都必须匹配已识别的简短 CI 等待或无变化回执，否则整轮保留展示。
4. **严格的工具白名单与终态校验：**
   - 轮次内所有工具调用必须满足：`status === 'completed'`、`wasCancelled !== true`、非待审批调用（`pendingApprovalCallId`）、`backgroundResultPending !== true`、`executionMode !== 'background'`、无 `parentToolCallId`、无 `subTools`、无 `subContent`。受管 `tool.toolResult` 只有在 `execution_status === 'success'`、捕获状态不为 `partial`/`unavailable` 且配送状态为 `committed` 时才能折叠；任何原本会在行内显示的告警徽标都会使轮次不合格。
   - 对延迟调用包装 `tool_call`（目标为 `autofix_pr`）按与 `transcriptToMessages.ts` 一致的 `{ name, arguments }` 契约解包。
   - 仅允许以下工具调用：
     - `autofix_pr` 且 `command: 'round-begin'`（且 `discard !== true`）
     - `autofix_pr` 且 `command: 'snapshot'`
     - `autofix_pr` 且 `command: 'sync'`（且 `discard !== true`，仅允许与经核实的 `round-begin` 或 `snapshot` 同轮出现）
     - 严格检索 `autofix_pr` 的 `tool_search`（单独出现绝不足以判定无变化）
   - 出现任何其他工具或 `autofix_pr` 命令（`prepare`、`schedule`、`push`、`reply`、`rerun`、`round-finish`、`fix-start`、`ci-log`、`stop`、`status`、`run_shell_command`、`read_file`、`write_file`、`edit`、`agent`、`cron_*` 等），立即判定不合格。
5. **经核实的结构化无变化载荷：**
   - 轮次内至少存在一次 `round-begin` 或 `snapshot` 调用返回了合法的结构化 JSON 对象（优先取 `tool.rawOutput`，仅在 `rawOutput === undefined` 时允许从单段文本内容块解析严格 JSON）。缺失、被截断或非 JSON 输出一律失败关闭。
   - `round-begin` 必须同时满足：
     - `action === 'wait'`，无 `refused`、无 `reason`、无 `syncAction`
     - `synced === true`、`moved === false`、`autoDiscarded !== true`、无正数 `dropped`/`unpushed`、无 `abandonedFix`、`resyncAttempts <= 1`
     - `proactiveAuditDue !== true`、`lagging !== true`、`baseBehind !== true`、`preparedHere !== false`、`autoCompressRecommended?.recommended !== true`
     - `truncated` 为空、`eventsOmitted` 为 0、`ciLogs` 为空、`ciNoiseHints` 为空
     - `eventCount` 为非负整数、`events.length === eventCount`，且 `eventTypes` 与 `events` 中的每一项类型均严格为 `'ci_pending'`（明确拒绝 `untrusted_comment`、`head_moved_externally`、`ci_failed`、`review_thread`、`review`、`issue_comment`、`conflict`、`merged`、`closed`、`abandoned_fix` 以及任何未知未来事件类型）
     - 从 `host`、`repo`（`owner/repo`）、正整数 `pr` 与非空 `headSha` 提取规范 PR 标识，并与工具参数 `args.pr` 及触发文本中的 PR 目标交叉一致。
   - 独立 `snapshot` 须满足同等严格的 `action === 'wait'` 校验（`truncated: []`、`lagging !== true`、`baseBehind !== true`、非空 `headSha`、`eventTypes` 仅允许 `'ci_pending'` 或在 `events === 0` 时为空、从 `url` 解析规范 PR 标识并与 `args.pr`/触发文本交叉一致）。
   - 独立 `sync` 须满足 `synced === true`、`moved === false`、无 `action`/`reason`/`abandonedFix`、`dropped`/`unpushed` 为 0、`discardedChanges !== true`、`timedOut !== true`，且 PR 编号一致。

### 2. 跨轮次合并与展示（`MessageList.tsx` + `WatchFixCheckCollapseRow.tsx`）

- `applyWatchFixCheckCollapse` 以折叠前 `displayItems` 的判定结果为准，按轮次首条 `user` 消息 ID 映射到 `applyBackgroundRoundCollapse` 之后的 `items` 切片，再次校验每个切片内仅含该轮 `user` 行与非实时 `turn_collapse`/`thinking`/`tool_group`/`assistant`，且相邻合格轮次在 `items` 中严格连续无夹杂任何其他行。
- 仅当**同一规范 PR 标识（`host/repo#pr`）且相同 `headSha`** 的连续合格轮次达到 **2 轮及以上**时，才合并为一条 `watch_fix_check_collapse` 展示项；单轮巡检保持原样不折叠。
- `WatchFixCheckCollapseRow` 复用 `TurnCollapseRow.module.css` 的 `.backgroundRoundRow` 样式（桌面单行紧凑、移动端粗指针保持 44px 触摸热区），显示折叠箭头、本地化文案（如 `PR #20820 · 连续 7 次巡检无变化`）及可选时间跨度。
- 展开时保留展开态切换行并在其后原样渲染全部原始轮次。展开/折叠覆写按组内全部轮次 ID 记录，因此在尾部追加新巡检或头部加载更早历史时都能保持用户的展开状态，并在切换会话或 `/clear` 时清空。
- 当 `collapseCompletedTurns` 为 `false`（含静态 HTML 导出模式）或处于批量消息删除模式（`deletion.active`）时，自动关闭巡检折叠。
- `scrollToMessage` 与延迟滚动重试会在同一次更新中展开外层巡检折叠组及目标所在的内层 `turn_collapse`；更早历史锚点保护经 `expandForAnchor` 展开外层分组，再由既有 turn 锚点流程在下一轮布局展开内层折叠。

## 设计决策与权衡

- **依赖 `autofix_pr` 结构化 JSON 而非模型回复文本或工具成功态：** 工具调用成功同样出现在 `action: 'fix'`、`action: 'stop'`、`moved: true` 或 `untrusted_comment` 轮次；而模型回复文本不可靠且安静等待轮次允许无回复文本。只信真实结构化字段可彻底杜绝误吞。
- **`action: 'wait'` 中仅放行 `'ci_pending'` 事件：** 真实会话记录证明，等待 CI 期间的连续无变化轮次携带 `eventTypes: ["ci_pending"]`（空闲时为 `[]`）。其余任何事件类型（如 `untrusted_comment`、`head_moved_externally`）都代表外部变动，必须保留可见。
- **将判定逻辑、单行组件与五语文案抽离至专属新模块：** `MessageList.tsx`（>7300 行）与主 i18n 目录受仓库超大生产文件棘轮约束（净增 ≤ +30 行）。抽离新模块既满足棘轮约束，也让判定契约可独立单测。
- **零 daemon 运行时依赖：** `MessageList.tsx` 同时服务 managed-host 与 transcript 构建产物，新模块保持纯数据与 UI，不引入任何 daemon 耦合依赖。

## 约束与风险

- **超大文件体积棘轮：** `MessageList.tsx` 与既有超大 i18n 目录文件的净增行数必须严格 ≤ +30 行。
- **托管模式 `safeToolProjection` / 截断输出：** 当 `rawOutput` 缺失或被截断为非 JSON 预览时，一律失败关闭、保持原始轮次展示，不做猜测。
- **早期 shell 回退路径：** 早期通过 `run_shell_command` 执行 `autofix-pr` 的历史会话刻意不折叠，因为通用 shell 文本输出并非可靠的看守结构化契约。

## 验证计划

1. 单元测试（`watch-fix-check-collapse.test.ts`）：
   - 正向场景：真实 `round-begin` `action: 'wait'` 连续轮次（空事件、`ci_pending`、静默无回复、工具前过程叙述加简短最终回执、延迟 `tool_call` 包装、`tool_search` + `round-begin`、独立 `sync` + `snapshot`）。
   - 严格反向场景：用户主动发言、非看守定时任务、gate 失败提示、`--audit` 触发、缺失/截断/非法 `rawOutput`、`action: 'fix' | 'stop' | 'resync' | 'budget' | 'blocked' | 'skip'`、`moved: true`、`autoDiscarded: true`、`dropped > 0`、`unpushed > 0`、`abandonedFix`、`proactiveAuditDue`、`lagging`、`baseBehind`、`preparedHere: false`、`autoCompressRecommended.recommended: true`、`truncated`、`eventsOmitted`、`ciLogs`、`untrusted_comment`/`head_moved_externally`、不同 PR 编号/仓库/主机/`headSha`、中间夹杂用户/系统/报错/plan/btw/`turn_outputs`/`parallel_agents`、出现额外工具（`run_shell_command`、`edit`、`autofix_pr push`）、待审批工具、失败/取消/进行中工具、流式/响应中尾轮、分页排除轮次、单次巡检（`count = 1`）以及删除模式关闭折叠。
2. 组件与 `MessageList` DOM 测试（`MessageList.watch-fix-check-collapse.dom.test.tsx`）：
   - 连续已完成无变化巡检合并为一行（同时覆盖内层 `applyTurnCollapse` 已折叠 `tool_group` 与静默轮次未折叠两种形态）。
   - 点击与键盘展开全部原始轮次，以及再次折叠。
   - 保留用户消息、异常、写入轮次与进行中轮次不被吞并。
   - `scrollToMessage` 自动同时展开外层巡检折叠组与内层 `turn_collapse`。
   - 删除模式禁用折叠、切换会话重置展开状态，以及从会话阅读 folds 恢复已展开分组。
3. 五语目录一致性测试（`watch-fix-check-messages.test.tsx`）：
   - `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 键集合完全一致、复数规则正确（英/俄/阿）、全部非英文目录均已完成本地化，且 `zh-TW` 不含 `SIMPLIFIED_ONLY_GLYPHS`。
4. 仓库静态检查：
   - 对 diff 运行 `node scripts/ts-file-size-ratchet.mjs`
   - `packages/web-shell` 类型检查、lint、格式化及定向 vitest 测试。

## 验收标准

- 同一 PR 连续（≥ 2 次）已完成且经结构化结果确认为无变化的自动巡检合并为一行计数，按需可展开查看全部原始轮次。
- 绝不吞并用户消息、非看守消息、写入或非白名单工具、异常/系统提示、待审批请求或未完成/流式轮次。
- 五种语言渲染准确，且 `zh-TW` 无简体专用字。
- S3 折叠逻辑不改变 `UserMessage`、`ToolGroup` 及其他工具渲染器；集成改动中这些文件只承载 S1/S2 的 transcript 导出门控。
- 定向单测/DOM/五语测试、`ts-file-size-ratchet`、类型检查与 lint 全部通过。
