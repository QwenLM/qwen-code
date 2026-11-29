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

- **分段边界**：每条顶层 `source === 'background_notification_turn_started'` 系统消息（排除 `kind === 'peer'` 及带 `fromSession` 的跨会话回复）开启一个后台唤醒分段，延续到下一个唤醒标记、`turn_outputs`、`turn_collapse` 或轮次末尾。
- **可折叠条件**：分段仅在满足以下全部条件时才允许参与折叠：
  - 通知状态不是 `'failed'`。
  - 分段内全部条目均为普通消息，角色限于 `thinking | assistant | tool_group | system`（系统消息仅限 `background_notification_turn_started | background_task_completed | hook_statistics` 且 `variant !== 'error'`）。
  - 不包含正在流式输出的 assistant/thinking 消息。
  - 不包含待审批、运行中、失败或文件修改类工具（`kind` 为 `edit | delete | move` 或编辑/写文件工具名），且分段内工具调用总数不超过 12 次。
  - 包含实质代码改动、错误、并行子代理或大规模工具调用的分段会自动打断折叠，保持可见。
- **折叠策略**（阈值 `MIN_FOLDED_BACKGROUND_ROUNDS = 3`）：
  - **轮次末尾的连续段**：长度 `>= 3` 时，将前面 `N - 1` 轮已完成唤醒折叠为一条 `background_round_collapse` 汇总行，**始终保留最新 1 轮展开**。
  - **轮次中段（后接实质工作）的连续段**：长度 `>= 3` 时，将整段 `N` 轮折叠为一条汇总行，紧邻其后的实质工作保持展开。
- **稳定的展开键与跳转定位**：
  - `groupId` 使用 `${turnId}:${firstMarkerId}`，锚定该连续段的首个标记，新轮次到达时已手动展开的组不会跳回折叠。
  - `scrollToMessage` 及其延迟滚动 effect 会在目标 `messageId` 或 `callId` 位于已折叠的 `background_round_collapse` 内时自动展开该组并滚动高亮。

### 2. 后台 Shell 任务身份透传与历史会话关联

- **Core**：
  - `truncateNotificationLabel` 在剥离控制字符前将 `[\r\n]+` 转换为单个空格，避免多行命令粘连。
  - `ShellTask` / `ShellTaskRegistration` / `ShellNotificationMeta` 保留可选 `description`（为空时回退到 `command`）与 `toolUseId`。
  - `ShellTool` 的直接后台启动与前台提升后台两条路径均传入 `this.params.description` 和 `this.callId`。
  - `writeStatusFile` 在 0o600 sidecar 中持久化 `description`（与 `command` 不同时）和 `toolUseId`。
- **CLI 与 Bridge/SDK**：
  - `Session` 为 monitor 与 shell 通知填充 `label`，为 shell 通知填充 `toolUseId`，并在构造 `BackgroundNotificationTurn` 时回退到 `structured.description ?? structured.commandLabel`。
  - `serializeShellTask` 使用 `entry.description || entry.command` 作为 `label`，并附带可选 `toolUseId`。
- **Web Shell（同时兼容已录制的旧会话）**：
  - `transcriptToMessages` 按 `backgroundShellTaskId`（同时支持单行 `returnDisplay` 与多行 `Background shell started.\nid: bg_...` 形态）索引启动后台 shell 的工具块，让升级前已录制的旧会话也能恢复可读 `label`、`toolUseId` 及运行耗时 `durationMs`。
  - `SystemMessage` 标题回退链为 `turn.label ?? backgroundTask.description ?? backgroundTask.commandLabel ?? turn.kind ?? content`，并在行内显示紧凑的时间元信息（耗时和/或真实时间戳的 `HH:MM`）。
  - `shellTaskPanelTitle(command, description?)`、`TasksStatusMessage.rowLabel` 与 `ShellTaskDetail` 头部均优先显示可读 `description`。

### 3. 超 32 条已淘汰 Shell 的磁盘只读详情回退

- **Core**：在 `backgroundShellRegistry.ts` 导出 `readEvictedShellTaskFromDisk(outputDir, shellId)`，严格校验 `shellId`（`/^[A-Za-z0-9_-]+$/`）与目录包含关系，使用 `openSyncNoFollow` 且限制 64 KiB 上限，且仅接受终态 sidecar（`completed | failed | cancelled`），避免对残留 `running` 文件展示停止按钮或误探复用 PID。
- **CLI / Bridge / SDK**：
  - 为 `ServeSessionTaskRuntimeStatus`（及 `DaemonSessionTaskRuntimeStatus`）增加可选 `task?: ServeSessionShellTaskStatus`。
  - `AcpAgent.buildSessionTaskRuntimeStatus`（`GET /session/:id/tasks/:taskId/runtime`，live-session-owner 作用域）在 `shellRegistry.get(taskId)` 未命中时，于 `config.storage.getProjectTempDir()/background-shells/<sessionId>` 内回查磁盘 sidecar，返回重建后的 `task` 以及输出尾部 `runtime`（不探测 PID 内存）。
- **Web Shell**：`hydratePendingArtifactPanelTab` 在 `sessionTasks()` 未找到对应 shell 任务时，调用 `sessionTaskRuntime(sessionId, taskId)` 并用返回的 `runtimeStatus.task` 渲染右侧 `ShellTaskDetail` 面板。

## 验收标准

1. 同一轮次内连续出现 3 轮及以上常规后台唤醒时，前面的已完成轮次自动折叠为一条可切换的汇总行，末尾最新 1 轮以及包含失败或实质代码改动的轮次保持可见。
2. 手动展开后台轮次组后，后续新轮次到达不会重置其展开状态；点击「来源」跳转可自动展开包含目标的折叠组。
3. 新旧会话的后台 shell 完成横条均显示可读描述、紧凑时间信息与可用的「来源」按钮；右侧详情 Tab 与头部标题优先显示描述而非 `"sleep"`。
4. 超过 32 条内存上限被淘汰的已完成后台 shell 点击「查看详情」仍可从本会话磁盘 sidecar 加载元数据与输出尾部，且不新增路由、不扩大 `/tasks` 返回体积。
