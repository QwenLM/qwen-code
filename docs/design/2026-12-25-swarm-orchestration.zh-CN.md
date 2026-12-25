# Swarm：基于共享消息板的多会话编排（Phase 1–3）

[English](2026-12-25-swarm-orchestration.md) | [简体中文](2026-12-25-swarm-orchestration.zh-CN.md)

- **状态：** 分为四个有依赖关系的 PR 交付，由 `experimental.swarm` 控制，默认关闭。
- **日期：** 2026-12-25
- **关联跟踪：** Epic #22251 · Phase 1 #22378 · Phase 2 #22379 · Phase 3 #22380
- **特性开关：** `experimental.swarm`（默认 `false`）

## 1. 问题陈述

Qwen Code 目前提供了一次性子 Agent（`AgentHeadless`）、任务板型 `Agent Team`（`experimental.agentTeam`）以及主聊天流内联的跨 CLI `@mention` 协作（`experimental.agentCollaboration`）。但三者都还没有提供一种轻量、Core 原生的方式：把当前会话直接变为 Coordinator，按需动态拉起持久化平级 Worker 会话，在主聊天流之外通过单一有序的公共消息板推进协作，并在空闲时以零 token 消耗休眠、收到 `@mention` 后双向精准唤醒空闲 Worker 与 Coordinator 根会话。

面对探索性强、跨模块或需要快速并行收敛的工程任务（例如并行代码调研、跨包并行修复、或实现者与验证者直接交接），用户希望直接输入 `/swarm <goal>`，由 Coordinator 拆分边界并发布清晰 brief，让成员在单调递增编号（`#1..#head`）的可审计公共板上直接 `@verifier` 等平级交接，并能随时查看或冷重启恢复单个 Worker 的完整对话。

## 2. 与现有多智能体能力的定位边界

Swarm 本质上是**平级多智能体编排（Multi-Agent）**，而非一次性父子委派的子 Agent（`AgentHeadless`）。为避免重复造轮子或造成能力碎片化，`experimental.swarm` 与现有两套实验性能力保持清晰、不重叠的边界：

| 能力面                                                                                                                | 运行范围                | 核心交互形态                                               | 协作机制                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `experimental.agentCollaboration`（[会话多智能体协作设计](2026-10-05-session-multi-agent.zh-CN.md)，#13467 / #13583） | 仅 Daemon / Web Shell   | 在主聊天流中**内联** `@agent` / `@squad` 回复              | 面向预注册的本地/远程异构 CLI（Qwen、Claude、Codex）与 Squad；明确将独立消息板和工作项状态机列为非目标                      |
| `experimental.agentTeam`（`packages/core/src/agents/team/`，面板见 #22225）                                           | Core（CLI + Web Shell） | 显式 `team_create` + `SwarmTask` 任务表                    | 任务所有权与 `blockedBy` 依赖 + 点对点且已读会压缩清理的 `inboxes/*.json`；无有序公共消息账本和零 token `@mention` 唤醒引擎 |
| `experimental.swarm`（本设计，#22251 / #22378）                                                                       | Core（CLI + Web Shell） | `/swarm <goal>` 自动协调 + 独立于主聊天的 CLI/Web 专属看板 | 动态临时持久化平级会话 + 追加写 `#seq` 共享消息板（`board.jsonl`）+ 非阻塞 `swarm_wait` 与双向 `@mention` 唤醒引擎          |

### 复用的仓库基础设施

Phase 1 刻意不另起一套平行的 Agent 执行器或守护进程框架：

- **持久化多轮 Worker 执行与复活：** 复用 `AgentInteractive`（`packages/core/src/agents/runtime/agent-interactive.ts`，原本也是 `Agent Team` 与 `Arena` 共用的多轮 `AsyncMessageQueue<string>` 底座，空闲时零 token 消耗），并接入持久化转录本与复活机制（`packages/core/src/agents/agent-transcript.ts` + `packages/core/src/agents/background-agent-resume.ts` 模式），使 Worker 冷重启后可带完整历史复活并对外暴露可查看的会话记录；同时复用 `forkedAgent.ts` 支持可选的会话分叉（`fork`）。
- **根会话（Coordinator）自动唤醒通道：** 复用 Qwen Code 现有的 `BackgroundNotification` 唤醒队列（`packages/core/src/agents/background-notification-queue.ts`，CLI TUI 与 ACP `Session.enqueueBackgroundNotification` 双端已接入），在板上出现 `@coordinator` 时趁主会话空闲自动开启新一轮汇总，绝不阻塞用户输入。
- **工作区隔离：** 复用现有 Git worktree 能力（`packages/core/src/agents/worktree-pin.ts` 及 `enter-worktree` / `exit-worktree` 原语）实现 `share` / `branch` 隔离工作区。
- **工具审批桥接：** 独立 CLI TUI 复用队长审批模式（`packages/core/src/agents/team/leaderPermissionBridge.ts`），headless / ACP 守护进程走按会话隔离的权限通道（对齐 `TEAMMATE_APPROVAL_REQUEST`）。
- **入口策略：** 复用内置 skill 机制（`packages/core/src/skills/bundled/`，沿用 `coordinate` 的 `disable-model-invocation: true` 显式调用模式）。
- **守护进程只读接口与 SDK 约定：** 复用 #22225 已确立的 `live-session-owner`（`withOwnerReadSession`）路由归属模式、ACP `qwen/status/session/*` 扩展协议以及磁盘持久化降级路径（`packages/serve/src/routes/session-team.ts`）。

## 3. 范围边界

### 本期包含（Phase 1–3 — #22378 / #22379 / #22380）

- 在 CLI 设置 schema 与 `Config` 中新增特性开关 `experimental.swarm`（`swarmEnabled`，默认 `false`），与 `experimental.agentTeam`、`experimental.agentCollaboration` 相互独立。
- 新增内置 `/swarm` Coordinator 策略 skill（`packages/core/src/skills/bundled/swarm/SKILL.md`）、会话激活钩子、会话中途工具声明热刷新，以及 `/resume` 时自动重挂磁盘活跃 Swarm。
- 核心 Swarm 运行时（`packages/core/src/agents/swarm/`）：会话级持久化存储（`board.jsonl`、`members.json`、`plan.json`）、单 Worker 持久化转录本与冷重启复活、`SwarmWakeEngine`（覆盖 Worker 与 Coordinator 根会话双端唤醒，外加内置零 LLM 停滞看门狗）、`SwarmManager` 以及 `AgentInteractive.switchModel()`。
- 5 个原生 Swarm 工具：`swarm`、`post_message`、`read_board`、`swarm_wait`（Coordinator 与 Worker 共用），外加仅 Coordinator 可见的 `swarm_plan` 工具用于结构化更新 `plan.json` —— 仅在 `experimental.swarm` 开启且当前会话激活 Swarm 时暴露。
- 覆盖 CLI TUI 与 ACP / headless 双模式的按会话隔离 Worker 工具审批转发。
- 跨 ACP（`qwen/status/session/swarm`）、Daemon（`GET /session/:id/swarm`）、SSE 变更失效通知及 TypeScript SDK（`DaemonClient.sessionSwarm` / `DaemonSessionClient.swarm`）的只读快照与增量同步接口。
- CLI `/swarm board` 三栏 TUI 读取本地会话，支持查看 Worker 会话记录和发送私信。Web Shell 面板（`Open Swarm`、`Overview`、`Board`、`Members` 和独立的 `Live / Reconnecting` 指示器）使用 §4.7 的只读快照接口。选择成员时，若有可用会话则打开该会话，否则按作者筛选消息板。这两个界面均属于 Phase 2（#22379）。
- Web Shell `Graph` 页签（`Hive` 主题蜂巢图、`Mentions` 定向互动图）与 `#1..#k` 时间轴 `Replay` —— Phase 3（#22380），由 `waitingOn` 与板帖前缀推导。

### 暂不包含

- 跨主机远程异构 Worker（跨机 Claude/Codex 协作继续由 `experimental.agentCollaboration` 承载）。
- 由 Swarm 运行时自动合并 Git 分支或推送远端。

## 4. 方案架构

```text
用户：/swarm <goal>
  │  激活内置 /swarm skill，向 ToolRegistry 注册工具并刷新活跃 LlmChat 工具声明
  ▼
Coordinator（CLI / ACP 根会话）◀──── 受保护 BackgroundNotification 唤醒 ────────┐
  ├── swarm(add/status/models/model/kill/title) ──▶ SwarmManager                 │
  │       ├── 拉起持久化 AgentInteractive Worker（转录本 + worktree）             │
  │       ├── 将 TOOL_WAITING_APPROVAL 转发至 TUI 或所属 ACP 会话                 │
  │       └── 发布初始 @worker brief ──────────┐                                  │
  ├── swarm_plan / post_message /             │                                  │
  │   read_board / swarm_wait ────────────────▼────────────────────────────▶ SwarmStore
  │                                  （board.jsonl、members.json、plan.json、 （单 Worker
  │                                   Worker 转录本）                          持久化转录本）
  │                                                   │ 板帖追加 / 停滞看门狗
  │                                                   ▼
  │                                             SwarmWakeEngine ─────────────────┘
  │                                                   │ 存在未读 @mention 且 seq > lastNudgedSeq
  │                                                   ▼
  │                                  Worker AgentInteractive.enqueueMessage()
  │                                  （若处于 stopped 则从持久化转录本带记忆复活）
  │
  └── 只读观测链路（绝不修改 lastReadSeq）：
        Web Shell / CLI ──▶ GET /session/:id/swarm?swarmId&sinceSeq&etag
                              ├── 实时：ACP qwen/status/session/swarm
                              └── 降级：SwarmStore.readSnapshot(sessionId, query)
```

### 4.1 特性开关、动态工具注册与激活机制

- 在 `packages/cli/src/config/settingsSchema.ts` 新增 `experimental.swarm`（`boolean`，默认 `false`），在 `packages/core/src/config/config.ts` 新增 `swarmEnabled`。`agentTeamEnabled`、`agentCollaborationEnabled` 与 `swarmEnabled` 互不隐含。
- 新增 `packages/core/src/skills/bundled/swarm/SKILL.md`，声明 `disable-model-invocation: true` 与 `argument-hint: '<goal>'`。
- **会话中途动态注册与工具表刷新：** 仅靠 bundled skill 激活只会注入提示词，不会自动修改 `ToolRegistry` 或刷新活跃 `LlmChat` 工具声明（`refreshSkills` 不会触发 `setTools()`）。因此 `/swarm` 采用**独立斜杠命令处理器（CLI `swarmCommand` 与 ACP 斜杠分发）+ 内置 `swarm` skill** 的组合方式：在输入 `/swarm <goal>`（或 `/resume` 恢复磁盘 `~/.qwen/swarms/<sessionId>/` 下存在活跃 Swarm 的会话）时、模型回合开始前，先执行 `SwarmActivation.activate(config, sessionId)`：
  1. 在 Coordinator 的 `ToolRegistry` 中注册 `swarm`、`swarm_plan`、`post_message`、`read_board`、`swarm_wait`；
  2. 立即调用 `GeminiClient.setTools()`（若在 `qwen serve` 下运行，同步刷新 ACP 会话工具表），确保当轮/下一轮模型调用立即看到新工具，无需重启会话。
- Worker 仅注册 4 个核心工具（`swarm`、`post_message`、`read_board`、`swarm_wait`）；`swarm_plan` 仅注册在 Coordinator 会话上。
- `experimental.swarm: false` 或未激活 Swarm 的普通会话零工具 schema 开销，也不会被模型意外触发建群。
- Coordinator skill 明确三条约束：
  1. brief 必须写清负责文件/模块、不可触碰边界和可核验的完成标准；
  2. 将 Worker 的自报完成视为已提交（`submitted` / `in_review`），未经独立核验不得记为已验证通过（`verified` / `done`）；
  3. 只在关键里程碑（初始拆分、提测交接、最终收口）调用 `swarm_plan`，避免每发一条普通帖子就多烧一次工具调用；`kill` 独立工作区成员前先集成或显式放弃改动。

### 4.2 会话级持久化存储 Schema

所有持久化文件存放在 `~/.qwen/swarms/<sessionId>/<swarmId>/` 下（目录权限 `0o700`，文件权限 `0o600`，JSON 文件通过临时文件原子重命名写入，变更路径通过进程内互斥锁 + 跨进程文件锁串行化）：

1. **`board.jsonl`（追加写有序消息账本）：**
   每行是一条带严格单调递增（从 1 开始）`seq` 的 JSON 记录：

   ```ts
   export interface SwarmBoardMessage {
     seq: number;
     agent: string; // 规范成员名或 "coordinator"
     text: string;
     mentions: string[]; // 从 @name 解析并校验过的规范目标名
     all: boolean; // 使用 @all 时为 true
     refs: number[]; // 从正文解析并校验过的 #seq 引用
     kind?: 'brief' | 'post' | 'system';
     requestId?: string; // 重试幂等去重键
     ts: number; // 毫秒时间戳
   }
   ```
   - 发帖时优先检查 `requestId`，确保重试幂等、不会产生重复 `seq`。
   - Swarm 存续期间 `board.jsonl` 不做压缩裁剪，确保 Phase 2 `Board <head>` 和 Phase 3 `#1..#k` `Replay` 拥有稳定的序号基准。

2. **`members.json`（名册、持久化 Worker 句柄与双游标）：**

   ```ts
   export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';
   export type SwarmWorkspaceMode = 'inherit' | 'share' | 'branch';

   export interface SwarmMemberRecord {
     name: string; // 小写 [a-z0-9][a-z0-9-_]{0,23}；保留名：all、coordinator、coordinator-*
     role: 'coordinator' | 'worker' | 'verifier' | 'monitor';
     addedBy: string;
     agentId: string; // 用于复活与可观测查看的稳定运行时及转录本标识
     conversationId?: string; // 可跳转会话/转录本句柄（供 CLI 与 Web Shell 使用）
     transcriptPath?: string; // 位于 swarm/transcripts/<name>.jsonl 的持久化转录本
     model?: string;
     workspaceMode: SwarmWorkspaceMode;
     workspacePath: string;
     worktreeBranch?: string;
     state: SwarmMemberState;
     activity?: string; // 当前工具/步骤实时动作描述；快照时动态注入
     awaitingApproval?: boolean; // 存在待审批工具调用时为 true；期间暂停停滞看门狗
     waitingOn?: string[]; // 可选，当前正在等待的成员名列表（供 Phase 3 Hive 等待箭头使用）
     postsCount: number;
     lastPostSeq: number;
     lastReadSeq: number; // 由 read_board 与 swarm_wait 消费帖子时推进
     lastNudgedSeq: number; // 仅由 SwarmWakeEngine 投递唤醒时推进
     waitSince?: number; // 由 swarm_wait 记录
     waitMentionsOnly?: boolean; // 默认为 true
     createdAt: number;
     killedAt?: number;
   }

   export interface SwarmRosterFile {
     schemaVersion: 1;
     swarmId: string;
     sessionId: string;
     title: string;
     createdAt: number;
     updatedAt: number;
     head: number;
     members: Record<string, SwarmMemberRecord>;
   }
   ```

3. **`transcripts/<memberName>.jsonl`（单 Worker 持久化对话转录本）：**
   - 每个 Worker 按 `agent-transcript.ts` 格式持久化自身对话轮次，既支撑 Phase 2 UI 查看完整成员对话，也支撑冷重启后沿用 `background-agent-resume.ts` 复活模式带历史记忆恢复 `stopped` 成员。

4. **`plan.json`（Overview 工作流投影 —— 非阻塞调度器）：**

   ```ts
   export type SwarmSubmissionState =
     | 'not_submitted'
     | 'submitted'
     | 'rejected';
   export type SwarmVerificationState =
     | 'unverified'
     | 'pending'
     | 'in_progress'
     | 'passed'
     | 'failed';

   export interface SwarmWorkItem {
     id: string;
     title: string;
     description?: string;
     owners: string[];
     status: 'queued' | 'running' | 'blocked' | 'done' | 'stopped';
     submissionState?: SwarmSubmissionState;
     verificationState?: SwarmVerificationState;
     blockedReason?: string;
     updatedAt: number;
   }

   export interface SwarmThreadGroup {
     id: string;
     title: string;
     description?: string;
     workItemIds: string[];
   }

   export interface SwarmPlanFile {
     schemaVersion: 1;
     goal: string;
     goalSummary?: string;
     threads: SwarmThreadGroup[];
     workItems: Record<string, SwarmWorkItem>;
     updatedAt: number;
   }
   ```
   - 工作项按 `id` 去重统计；未被任何 `thread` 引用的工作项在 Phase 2 `Overview` 中自动归入 `Other`。
   - `submissionState` 与 `verificationState` 独立存储，避免 Worker 提交成果时被直接当成验收通过。
   - 若 Coordinator 尚未调用 `swarm_plan`，只读快照仍正常返回 `members` 与 `posts`（`plan: null`），Phase 2 UI 据名册与 brief 帖平滑降级展示，不出现白屏。

### 4.3 原生 Swarm 工具契约

1. **`swarm`**（成员生命周期工具 —— Coordinator 拥有完整权限；Worker 可调用 `status`、`models`、`add` 添加自己的帮手、对自身或帮手调用 `model`，且只能 `kill` 自己添加的帮手）：
   - `action: 'add'`：`{ name, brief, n?, tasks?, model?, fork?, workspace?: 'inherit' | 'share' | 'branch' }`
     - 支持单个具名成员（`name + brief`）、`n` 个同质副本（`<name>-1..n`）、或按 `tasks` 分片的编号组（`<name>-1..k`，共用 `brief` + 各自 slice）。
     - 校验命名规范、保留名、活跃成员上限（默认 `8`，不含 Coordinator）及工作区前提条件后再创建会话。
     - 将公开 `@<worker>` brief 追加写入 `board.jsonl`，在 `members.json` 落盘成员记录（含 `agentId` 与 `transcriptPath`），并启动对应 `AgentInteractive` 执行循环。
   - `action: 'status'`：返回名册状态（`working`/`waiting`/`stopped`/`killed`）、`awaitingApproval`、模型、未读数及当前 `head`。
   - `action: 'models'`：列出可选模型（`all?: boolean`）。
   - `action: 'model'`：`{ name?: string, model: string }` —— 对处于 `waiting` 或 `stopped` 的成员（或 `<base>-*` 分组、或 `all` 受管成员）调用 `AgentInteractive.switchModel(model)` 原地切换模型（提取现有 `LlmChat` 历史并用新模型重建对话），持久化更新 `members.json`，通知成员已切换并续跑未完成工作。
   - `action: 'kill'`：`{ name: string }` —— 永久终止成员（`state = 'killed'`）、中止其 `AgentInteractive` 并清理独立 `share`/`branch` worktree；拒绝终止 `coordinator`。
   - `action: 'title'`：`{ title: string }`（仅 Coordinator）—— 设置 Swarm 标题。

2. **`swarm_plan`**（仅 Coordinator 可见 —— 让 `swarm` 专注成员生命周期，同时为 `plan.json` 提供强类型原子更新接口，且不增加 Worker 的 schema token 开销）：
   - 入参：`{ goal?: string, goalSummary?: string, threads?: SwarmThreadGroup[], upsertWorkItems?: SwarmWorkItem[], removeWorkItemIds?: string[] }`
   - 经校验后以原子写盘方式对 `plan.json` 执行局部 upsert，强制保持 `submissionState` 与 `verificationState` 独立，递增 Swarm `revision` 并触发 `swarm_updated` 事件。
   - 返回：`{ updatedAt, totalWorkItems, doneWorkItems, threadsCount }`。

3. **`post_message`**：
   - 入参：`{ text: string, request_id?: string }`
   - 校验 `@mentions` 是否命中有效名册成员（对未知或已 `killed` 目标返回明确警告）以及 `#seq` 引用是否在 `1..head` 范围内。
   - 追加写入 `board.jsonl`，推进 `head` 与发送者 `postsCount`/`lastPostSeq`，在定向交接时更新 `waitingOn` 提示，发出板事件并调用 `SwarmWakeEngine.flush()`。
   - 返回：`{ seq, head, mentions, warnings? }`。

4. **`read_board`**：
   - 入参：`{ since?: number, seqs?: number[], limit?: number }`
   - 读取匹配的板帖，且**仅**单调推进调用方自身的 `lastReadSeq`（`MarkSeen`）。
   - 返回：`{ head, lastReadSeq, unread, messages }`。

5. **`swarm_wait`**：
   - 入参：`{ since?: number, mentions_only?: boolean, waiting_on?: string[] }`
   - **严格非阻塞：** 绝不在工具执行体内 `await` 阻塞（确保 Coordinator 能立刻把控制权交还给用户输入框，既不卡死用户插话也不会触发工具超时）。
   - 记录等待意图（`waitSince`、`waitMentionsOnly` 及可选 `waitingOn`），并立即检查是否已存在 `seq > effectiveSince` 的合格新帖；若有则立即返回这些未读帖让模型当轮继续处理，否则返回延迟挂起确认，等待回合自然结束。返回即视为已读：`lastReadSeq` 推进到本次返回的最大 `seq`，唤醒引擎的 `max(lastReadSeq, lastNudgedSeq)` 下界因此不会把成员已消费的帖子重复唤醒。与 `read_board` 不同，这一推进也会覆盖被 `mentions_only` 过滤掉的帖子——成员本就声明不需要被它们唤醒，且这些帖子仍可通过显式 `seqs` 读取。

### 4.4 双向唤醒引擎、安全挂起与停滞看门狗

`SwarmWakeEngine` 将消息持久化与 Worker / Coordinator 双向回合调度彻底解耦：

1. **安全挂起（`Park` / `DeferPark` / `CheckStop`）与自然空闲兼容：**
   - 调用 `swarm_wait` 仅记录本回合挂起意图，不中途冻结步骤；回合结束时若同一步骤存在兄弟工具调用失败，或回合结束前已有新的合格未读帖到达，则取消挂起（`DeferPark`），让成员立即处理错误或新消息。
   - 即使未退役的 Worker 忘了显式调用 `swarm_wait` 就结束了回合，也默认结算为 `state = 'waiting'`（零 token 消耗，`waitMentionsOnly` 默认 `true`），保证不会因为漏调 `swarm_wait` 而失联。
   - Coordinator 结束回合后输入框正常释放给用户，用户随时可以追问或调整方向，后台 Swarm 照常推进。
2. **双向事件驱动唤醒：** 每次 `board.jsonl` 追加成功后：
   - **唤醒 Worker：** 对除发送者外的每个未退役 Worker 判定是否命中条件（`@member`、`@all`，或 `waitMentionsOnly === false`）。仅当 `seq > member.lastNudgedSeq`、且 `seq > member.lastReadSeq`、且处于 `waiting` 或 `stopped` 时触发唤醒：若为 `stopped` 则先从持久化转录本复活，再切回 `working` 并向其 `AgentInteractive` 队列投递精简内部唤醒信号（不把板帖重复写回 `board.jsonl`）；只有投递成功后才推进 `lastNudgedSeq = seq`，因此唤醒被拒时该提及仍可重试，而不会被永久跳过。
   - **唤醒 Coordinator（根会话）：** 当 Worker 提及 `@coordinator`（或 `@all`，或 Coordinator 设了 `waitMentionsOnly === false`）时，推进 Coordinator 的 `lastNudgedSeq = seq`，并向所属 CLI TUI 或 ACP `Session.enqueueBackgroundNotification()` 投递一条**受保护、可合并的 `BackgroundNotification`**（`kind: 'peer'`、`persisted: true`，受保护不被 `MAX_BACKGROUND_NOTIFICATION_QUEUE = 20` 挤出）。Coordinator 忙碌期间到达的多条板帖合并为一条携带最新 `head` 的唤醒项，待当前回合空闲后自动拉起新一轮汇总。
3. **内置零 LLM 停滞看门狗：** 不强制依赖常驻定时烧 token 的 `monitor` Worker；由 `SwarmWakeEngine` 在 Swarm 活跃期间维护轻量进程内定时器：当所有活跃非 Coordinator 成员均空闲、无待审批请求（`awaitingApproval` 全为 `false`）、且超过可配置阈值（如 90 秒）无新板帖而仍有未完成工作项时，向 Coordinator 发一次停滞提醒唤醒（每次停滞周期仅触发一次，绝不刷屏）。若需要定制巡检逻辑，仍允许按需显式添加 `monitor` 角色。

### 4.5 工作区隔离、原地切模型与持久化复活

- **工作区模式：**
  - `inherit`（默认）：共享主会话工作目录，适用于只读调研、评审与验证成员。
  - `share`：创建共享父仓库对象库的独立 Git worktree，避免多个写入者互相覆盖改动。
  - `branch`：在独立分支上创建隔离 worktree。
  - 非 Git 仓库下请求 `share`/`branch` 时明确报错并给出提示，绝不静默降级为 `inherit`。
  - `kill` 会永久终止成员并清理其独立 worktree；运行时绝不在未经 Coordinator/用户显式集成的情况下自动合并分支或强推远端。
- **原地无损切模型（`AgentInteractive.switchModel()`）：** 在 `AgentInteractive` / `AgentCore` 新增 `switchModel(newModel: string)`，仅允许在 `waiting` 或 `stopped` 态调用（忙碌态直接返回明确错误）。内部提取当前 `LlmChat` 历史、用 `newModel` 重建保留历史的 `LlmChat`、写回 `members.json`，并在有待办工作时投递模型已切换通知。
- **冷重启复活：** 进程重启或 `/resume` 时，原未退役成员按 `members.json` 载入为 `stopped`。下次收到合格 `@mention` 唤醒时，`SwarmManager` 沿用 `background-agent-resume.ts` 校验规则从 `transcripts/<name>.jsonl` 复活 `AgentInteractive` 并保留原对话上下文；若转录本缺失或损坏，明确发出可见告警降级，绝不静默假装恢复成功。

### 4.6 Worker 工具审批路由

执行文件写入或 Shell 命令的 Worker 绝不能静默卡死，也不能绕过用户权限控制：

- **独立 CLI TUI：** 将 Worker 的 `TOOL_WAITING_APPROVAL` 事件转发至主会话确认队列（兼容 `leaderPermissionBridge.ts`），带成员名称与颜色徽标展示。
- **Headless / ACP（`qwen serve`）：** 绝不在并发多会话的守护进程里共用进程级 `leaderPermissionBridge` 单例；改为发出会话隔离的 `SWARM_APPROVAL_REQUEST` 事件，直接接入所属 ACP `Session` 自身的权限通道渲染并回传审批结果。
- 任一 Worker 处于 `awaitingApproval: true` 期间，停滞看门狗自动暂停，且 `swarm(action: 'status')` 明确呈现待审批状态。

### 4.7 只读快照与增量同步接口

作为 Web Shell 面板与 CLI `/swarm board` 的统一数据契约：

- **ACP 扩展方法：** `qwen/status/session/swarm`（`SERVE_STATUS_EXT_METHODS.sessionSwarm`）直接读取所属 ACP 会话内存中的 `SwarmManager` 与 `SwarmStore`（包含实时 `activity`、`awaitingApproval` 与 `state`，避免每次工具调用都写盘）。
- **守护进程路由：** `GET /session/:id/swarm?swarmId=<id>&sinceSeq=<n>&etag=<tag>`
  - **路由归属分类：** `live-session-owner`（`withOwnerReadSession`）。对未知、未信任、排空中或跨工作区的会话严格 fail-closed，绝不回退到主工作区运行时。
  - 优先调用 `runtime.bridge.getSessionSwarmStatus(sessionId, query)`；当 ACP 子进程暂不可用或旧版子进程未实现该扩展方法时，降级读取磁盘上的 `SwarmStore.readSnapshot(sessionId, query)`。
  - **严格只读不变式：** 无论是 ACP 实时查询还是磁盘降级，都绝不修改任何成员的 `lastReadSeq`、`lastNudgedSeq` 或 `waitSince`。
  - 支持增量同步：`etag` 命中时返回 `{ unchanged: true, etag, head }`；否则返回 `{ unchanged: false, etag, revision, swarm, members, plan, head, posts, incremental: boolean }`（当 `sinceSeq` 合法且 `rosterKey` 一致时只增量返回 `seq > sinceSeq` 的新帖，首次加载或名册变化时返回完整快照）。
- **SSE 通知：** 板帖追加、成员状态/审批变更或计划更新时，复用现有会话 SSE 通道发送轻量 `swarm_updated` 事件（含 `{ swarmId, head, revision }`），前端按需拉取增量，不另建 WebSocket。
- **SDK：** 在 `packages/sdk-typescript` 中新增 `DaemonClient.sessionSwarm(sessionId, query, clientId)` 与 `DaemonSessionClient.swarm(query)` 及对应类型定义。

## 5. 关键设计决策与理由

1. **在 `experimental.swarm` 下作为 Core 原生多智能体能力独立演进，不强塞进 `agentTeam` 或 `agentCollaboration`：** 同时保证独立 CLI 与 Web Shell 行为一致，又不破坏 `agentCollaboration` 的主聊内联多 CLI 定位和 `agentTeam` 的任务表语义。
2. **基于 `AgentInteractive` + 根会话 `BackgroundNotification` 实现双向唤醒：** Worker 通过自身 `AsyncMessageQueue` 唤醒，Coordinator 通过现有 CLI/ACP 后台通知队列自动唤醒，且不卡死用户输入框。
3. **从首日即落盘 Worker 持久化转录本：** 规避纯内存 Worker 一重启就丢上下文、Web Shell 面板/CLI 无法打开真实成员对话的隐患。
4. **分离 `lastReadSeq` 与 `lastNudgedSeq` 双游标：** “帖子落盘”“唤醒已发出”“模型实际读到”是三件事。双游标既能防止重复唤醒风暴，也能确保延迟送达的未读提及不会被跳过。
5. **不在 `plan.json` 中把提交等同于验收通过：** 保持 `submissionState` 与 `verificationState` 独立，与多智能体独立验收原则及 #22225 的数据语义保持一致。
6. **将仅 Coordinator 可见的 `swarm_plan` 与 `swarm` 拆开：** 让 `swarm` 严格聚焦成员生命周期（`add`、`status`、`models`、`model`、`kill`、`title`）、保持扁平参数精简，避免把计划 schema token 注入 Worker 上下文，并为 `plan.json` 提供强类型局部 upsert 能力，替代易出错的直接文件编辑。
7. **内置零 LLM 停滞看门狗 + 非阻塞 `swarm_wait`：** 既避免工具阻塞超时和卡死用户终端，又在不白烧定时 LLM token 的前提下及时发现整队停滞。
8. **只读快照接口与 `read_board` 彻底分离：** 防止 UI 轮询或用户查看看板时误推进成员已读游标或静默消费未读 `@mention`。

## 6. 约束、故障模式与风险

- **同一步骤工具报错与 `swarm_wait` 竞态：** 通过回合结束时的 `DeferPark` / `CheckStop` 守卫解决，确保同步骤存在失败工具时成员保持活跃处理错误，不误入空闲。
- **后台通知队列溢出：** 面向 Coordinator 的 Swarm 唤醒按 swarm 合并（携带最新 `head`）并标记受保护，防止高频 monitor/shell 通知在 `MAX_BACKGROUND_NOTIFICATION_QUEUE = 20` 限制下挤掉 `@coordinator` 唤醒。
- **板帖追加与名册游标写盘非单一事务：** `board.jsonl` 追加与 `members.json` 游标保存为两次独立写入。启动或重载时由 `SwarmStore` 用 `board.jsonl` 最后一条有效 JSON 记录对齐 `roster.head`，并安全修复半截尾行。
- **冷重启后的活跃工作恢复：** `board.jsonl`、`members.json`、`plan.json` 与 `transcripts/<name>.jsonl` 持久化在磁盘；历史未退役成员重载标记为 `stopped`，下次被合格 `@mention` 或 Coordinator 操作唤醒时从持久化转录本带记忆复活，不在启动时盲目全量拉起。
- **并发守护进程会话的审批隔离：** Daemon/ACP 会话绝不共用进程级 `leaderPermissionBridge` 单例，每个 ACP 会话的 `SWARM_APPROVAL_REQUEST` 严格路由到自身权限流。
- **循环提及风暴风险：** 通过单 Swarm 发帖限速、活跃成员上限（`8`）以及现有会话中止/停止控制（`kill` / 会话取消）共同兜底。
- **共享工作目录并发冲突：** 使用 `inherit` 的成员共享同一目录；Coordinator skill 明确要求并发写入场景使用 `share` / `branch` worktree 隔离。

## 7. 验证计划与验收标准

### 自动化测试（Phase 1）

- **存储、转录本与游标单元测试（`packages/core/src/agents/swarm/`）：** 验证 `seq` 单调递增、`request_id` 幂等去重、损坏尾行恢复、`lastReadSeq` 与 `lastNudgedSeq` 单调性、只读快照绝不改动游标、`etag` / `sinceSeq` 增量与全量切换，以及单 Worker 转录本落盘与冷重启复活（含转录本缺失降级告警）。
- **双向唤醒引擎、挂起与看门狗测试：** 验证 Worker 的 `@mention` / `@all` 唤醒、Coordinator 根会话 `BackgroundNotification` 唤醒及队列高压下的合并保护、同一 `seq` 不重复唤醒、`swarm_wait` 非阻塞立即返回、自然空闲 Worker 可被唤醒、同步骤兄弟工具报错时 `DeferPark` 取消挂起，以及 `awaitingApproval` 期间停滞看门狗正确暂停。
- **管理器、原地切模型、审批与工具测试：** 验证 `add`（单成员 / `n` / `tasks` / `fork` / `share` 与 `branch` worktree 创建及非 Git 报错）、`AgentInteractive.switchModel()` 保留历史切模型及忙碌态拒切、`kill` 权限校验（拒绝杀 `coordinator`、Worker 仅可杀自身帮手）及 worktree 清理、`swarm_plan` 局部 upsert 与仅 Coordinator 可见、`/swarm` 与 `/resume` 触发动态注册并刷新 `setTools()`，以及按会话隔离的审批转发。
- **Daemon 与 SDK 测试（`packages/serve`、`packages/sdk-typescript`）：** 验证 `GET /session/:id/swarm` 实时 ACP 透传、磁盘持久化降级、`live-session-owner` 跨会话/跨工作区隔离、查询参数校验及 SDK 参数序列化。

### Prompt / Skill 评测与真机冒烟验收

由于 Swarm 实际效果同时依赖运行时与 Coordinator/Verifier 提示词策略，Phase 1 验收须包含 3 类端到端实跑验证：

1. 并行代码库调研（`2–3` 名只读 Worker 回报 `@coordinator`，验证 Coordinator 自动醒来汇总）；
2. 多写手 `share` worktree 并行改代码 + 独立 `@verifier` 交接（实现者提交 → `@verifier` 挑错打回 `@implementer` 修复 → `@verifier` 通过 → Coordinator 自动醒来集成）；
3. 运行中 `kill` 与进程冷重启复活，验证历史上下文保留且无残留 worktree 泄漏。

### 验收标准

1. 默认 `experimental.swarm: false` 时，不暴露任何 Swarm 工具，对现有会话与路由零影响。
2. 开启 `experimental.swarm: true` 后，执行 `/swarm <goal>` 可免重启在当前会话动态生效 Swarm 工具，拉起具名或分片 Worker、在 `board.jsonl` 发布公开 brief、完成平级 `@mention` 交接，并在 Worker 回报时自动唤醒 Coordinator 根会话。
3. 空闲成员（无论调用 `swarm_wait` 还是自然结束回合）均停留在零 LLM 调用的 `waiting` 态直到被唤醒；同步骤兄弟工具失败不会误入空闲；Worker 的写入/Shell 审批在 CLI 与 Web Shell 中清晰透传且不死锁。
4. `swarm(action: 'model')` 可在不丢失对话历史的前提下原地切换空闲/停止成员的模型；冷重启后的 `stopped` 成员被提及时可从持久化转录本复活。
5. `GET /session/:id/swarm` 能返回准确的实时与持久化快照（支持 `sinceSeq` / `etag` 增量），严格遵循 `live-session-owner` 会话隔离，且绝不推进任何成员的 `lastReadSeq`。

## 8. 已定决策与后续演进

- **默认活跃成员上限（已定）：** `8` 名活跃 Worker（不含 Coordinator），与现有 `subagent` 并发上限对齐。
- **计划更新工具形态（已定）：** 独立且仅 Coordinator 可见的 `swarm_plan` 工具，支持对 `plan.json` 的原子局部 upsert；Worker 侧仍仅保留 4 个核心工具（`swarm`、`post_message`、`read_board`、`swarm_wait`）。
- **多智能体运行架构（已定）：** 以持久化 `AgentInteractive` Worker + `agent-transcript` 复活 + 根会话 `BackgroundNotification` 唤醒为核心的平级多智能体编排（而非一次性 `AgentHeadless` subagent）。
- **交付顺序（已定）：** 第一个 PR 定义运行时、持久化状态和唤醒引擎。第二个 PR 加入工具、Coordinator Skill 和直接读取本地会话的 CLI 看板。第三个 PR 接入 ACP 会话，并通过 daemon 和 SDK 暴露 §4.7 的只读快照和更新契约。第四个 PR（#22438）基于该契约实现 Web Shell 面板，包括 `Overview`、`Board`、`Members`（#22379），以及包含 `Hive`、`Mentions` 和时间线 `Replay` 的 `Graph`（#22380）。
