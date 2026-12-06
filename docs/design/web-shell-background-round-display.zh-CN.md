# Web Shell 后台唤醒轮次折叠与后台 Shell 任务身份优化

语言: [English](./web-shell-background-round-display.md) | **中文**

## 背景与动机

在长时监视场景（例如等待 CI 或自动 PR 评审，连续执行 20+ 轮 `sleep` + 状态检查）中，后台 shell 每次完成都会在同一个用户轮次内触发一次自动唤醒（`backgroundTurn`）。此前 Web Shell 在该场景下存在两类明显痛点：

1. **活跃/展开轮次内的连续重复轮询无法折叠**：`applyTurnCollapse` 只按整条用户消息折叠，且当末尾仍有运行中的后台 shell 时强制保持整个轮次展开。连续二十多轮监视会平铺上百行重复元素，把前面真正有价值的修改淹没在数屏之上。
2. **后台 shell 任务身份缺失，且超过 32 条后历史详情失效**：
   - `BackgroundShellRegistry` 丢弃了 `run_shell_command` 的人类可读 `description`，也未保存 `toolUseId`。
   - `Session` 在构造 shell 通知时未填 `BackgroundNotificationTurn.label` 与 `toolUseId`（monitor 亦未填 `label`），且 `truncateNotificationLabel` 直接删除换行而不补空格，导致多行命令词连粘连。
   - `SystemMessage` 退化显示为裸字面量 `"shell"`，隐藏了「来源」定位按钮且无时间信息；`shellTaskPanelTitle` 只取首个可执行名，导致所有监视详情 Tab 都叫 `"sleep"`。
   - 当已完成 shell 超过 `MAX_RETAINED_TERMINAL_SHELLS`（32 条）被内存淘汰后，点击早期卡片的「查看详情」会因 `/session/:id/tasks` 查无此项而报错，尽管磁盘 `.status` 与 `.output` sidecar 文件仍然存在。

## 设计方案

### 1. 连续后台唤醒轮次自动折叠（Web Shell `MessageList`）

在 `applyTurnCollapse`（及 `pinActiveParallelAgentsToTurnEnd`）之后新增纯函数步骤 `applyBackgroundRoundCollapse`，仅作用于当前展开轮次中的可见消息：

- **分段边界**：每条顶层 `source === 'background_notification_turn_started'` 系统消息均会截断前一个分段（确保 `kind === 'peer'` 与带 `fromSession` 的跨会话回复不会被前一段吞并）；仅非 `peer`、非 `fromSession` 标记开启可折叠分段，延续到下一个 `background_notification_turn_started` 标记、`recap` 行、`turn_outputs`、`turn_collapse` 或轮次末尾。
- **可折叠条件**：分段仅在满足以下全部条件时才允许参与折叠：
  - 通知状态不是 `'failed'` 或 `'cancelled'`。
  - 分段内全部条目均为普通消息，角色限于 `thinking | assistant | tool_group | system`（系统消息仅限 `background_notification_turn_started | background_task_completed | hook_statistics`、`variant !== 'error'`，且在嵌套 `data.backgroundTask` 与平铺 `data` 两种形态下均不得为 `failed`/`cancelled`、`peer` 或 `fromSession`）。
  - 不包含正在流式输出的 assistant/thinking 消息，且不包含工作区智能体回复（`isAgentReply`）。
  - 不包含待审批、运行中、失败、交互卡片（`isCompletedAskUserQuestion` 或 `getMcpAppDisplay`）、文件编辑/写入类工具名或变更类型（`edit | delete | move | switch_mode`）。仅纯只读类型（`read | search | fetch`）按 `kind` 无条件放行；`execute`、`think`、`'other'`（含 MCP 工具及 `transcript-replay` 回放的全部工具）以及缺省 `kind` 均落入内置只读/轮询/shell 名称白名单，对含写入副作用的 `execute`/`think` 工具（如 `image_gen`、`autofix_pr`）、MCP 写工具和未知工具一律 fail-closed；分段内工具调用总数不超过 12 次。
  - 包含实质代码改动、MCP 写入、错误、交互卡片、智能体回复、并行子代理或大规模工具调用的分段会自动打断折叠，保持可见。
- **折叠策略**（阈值 `MIN_FOLDED_BACKGROUND_ROUNDS = 3`）：
  - **轮次末尾的连续段**（其后仅跟可选的 `turn_outputs` 和/或 `recap` 行）：长度 `>= 3` 时，将前面 `N - 1` 轮已完成唤醒折叠为一条 `background_round_collapse` 汇总行，**始终保留最新 1 轮展开**。
  - **轮次中段（后接实质工作）的连续段**：长度 `>= 3` 时，将整段 `N` 轮折叠为一条汇总行，紧邻其后的实质工作保持展开。
- **稳定的展开键与跳转定位**：
  - `groupId` 锚定在连续段首个标记（`firstMarkerId`），且覆盖查找同时检查段内全部成员标记（`markerIds`），无论是末尾追加新轮次、前导片段上方补入用户消息，还是分页加载把同一连续段的更早轮次拼到前方，已手动展开的组都会保持展开；虚拟滚动历史锚点跳过非 `msg:` 行以与非虚拟路径保持一致，且当分页扩容导致锚点 `msg:` 行被新折叠进后台轮次组时，锚点消失恢复会自动展开该组（不覆写用户显式折叠）。
  - `scrollToMessage` 及其延迟滚动 effect 会在目标 `messageId` 或 `callId` 位于已折叠的 `background_round_collapse` 内时自动展开该组并滚动高亮。

### 2. 后台 Shell 任务身份透传与历史会话关联

- **Core**：
  - `truncateNotificationLabel` 在剥离控制字符前将 `[\r\n]+` 转换为单个空格，避免多行命令粘连。
  - `ShellTask` 与 `ShellTaskRegistration` 保留可选 `description`（为空时回退到 `command`）与 `toolUseId`；`ShellNotificationMeta` 携带 `toolUseId`，通知展示标签在 `emitNotification` 中通过 `truncateNotificationLabel(entry.description || entry.command)` 派生。
  - `ShellTool` 的直接后台启动与前台提升后台两条路径均传入 `this.params.description` 和 `this.callId`。
  - `writeStatusFile` 在 0o600 sidecar 中持久化 `command`（上限 32 KiB）、`description`（与 `command` 不同时，上限 4 KiB）和 `toolUseId`，确保合法大命令始终处于读取侧 64 KiB 上限内。
- **CLI 与 Bridge/SDK**：
  - `Session` 为 monitor 与 shell 通知填充 `label`，为 shell 通知填充 `toolUseId`，并通过单一辅助函数为 `BackgroundNotificationTurn` 与 `background_notification_response` 派生规范化标签。
  - `serializeShellTask` 使用 `entry.description || entry.command` 作为 `label`，并附带可选 `toolUseId`。
- **Web Shell（同时兼容已录制的旧会话）**：
  - `transcriptToMessages` 按 `backgroundShellTaskId`（同时支持单行 `returnDisplay` 与多行 `Background shell started.\nid: bg_...` 形态，并通过 `getToolArgs` 解包桥接的 `tool_call` 帧）索引启动后台 shell 的工具块，让升级前已录制的旧会话也能恢复可读 `label`、`toolUseId` 及运行耗时 `durationMs`。
  - `SystemMessage` 标题回退链为 `turn.label ?? backgroundTask.description ?? backgroundTask.commandLabel ?? turn.kind ?? content`，并在行内显示紧凑的时间元信息（耗时和/或按界面语言格式化的时刻，非当天时间戳附带日期）。
  - `shellTaskPanelTitle(command, description?)`（按 Unicode 码点截断避免孤立代理项）、`TasksStatusMessage.rowLabel`、`TasksStatusMessage.detailTitle` 与 `ShellTaskDetail` 头部均优先显示可读 `description`；`taskExplainFacts` 对 shell 的 `Label` 与 `Description`/`Command` 去重。

### 3. 超 32 条已淘汰 Shell 的磁盘只读详情回退

- **Core**：在 `backgroundShellRegistry.ts` 导出 `readEvictedShellTaskFromDisk(outputDir, shellId)`，严格校验 `shellId`（`/^[A-Za-z0-9_-]+$/`）与目录包含关系，先以 `lstatSync(statusPath).isFile()` 预检再用 `openSyncNoFollow(statusPath, { nonBlocking: true })`（`O_NONBLOCK | O_NOFOLLOW`）打开并做开后 `fstatSync(fd).isFile()` 与 64 KiB 上限校验（同时防止软链逃逸与恶意 FIFO 阻塞常驻进程），且仅接受终态 sidecar（`completed | failed | cancelled`），避免对残留 `running` 文件展示停止按钮或误探复用 PID；`readBackgroundShellOutputTail` 同样以 `{ nonBlocking: true }` 打开。
- **CLI / Bridge / SDK**：
  - 为 `ServeSessionTaskRuntimeStatus`（及 `DaemonSessionTaskRuntimeStatus`）增加可选 `task?: ServeSessionShellTaskStatus`。
  - `AcpAgent.buildSessionTaskRuntimeStatus`（`GET /session/:id/tasks/:taskId/runtime`，live-session-owner 作用域）在 `shellRegistry.get(taskId)` 未命中时，于 `config.storage.getProjectTempDir()/background-shells/<sessionId>` 内回查磁盘 sidecar，返回重建后的 `task` 以及输出尾部 `runtime`（不探测 PID 内存）。
- **Web Shell**：当前会话与跨会话的持久化标签页恢复路径均将未在实时快照命中的 shell 标签页交给 `hydratePendingArtifactPanelTab`，由其调用 `sessionTaskRuntime(sessionId, taskId)` 并在 `runtimeStatus.task?.kind === 'shell'` 且匹配 `tab.taskId` 时渲染右侧 `ShellTaskDetail` 面板。

## 验收标准

1. 同一轮次内连续出现 3 轮及以上常规后台唤醒时，前面的已完成轮次自动折叠为一条可切换的汇总行，末尾最新 1 轮以及包含失败或实质代码改动的轮次保持可见。
2. 手动展开后台轮次组后，后续新轮次到达不会重置其展开状态；点击「来源」跳转可自动展开包含目标的折叠组。
3. 新旧会话的后台 shell 完成横条均显示可读描述、紧凑时间信息与可用的「来源」按钮；右侧详情 Tab 与头部标题优先显示描述而非 `"sleep"`。
4. 超过 32 条内存上限被淘汰的已完成后台 shell 点击「查看详情」仍可从本会话磁盘 sidecar 加载元数据与输出尾部，且不新增路由、不扩大 `/tasks` 返回体积。
