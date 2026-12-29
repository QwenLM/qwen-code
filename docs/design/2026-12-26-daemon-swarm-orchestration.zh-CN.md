# Daemon-First Swarm 编排设计（`packages/serve` + 会话级第一方 MCP）

> English version: [2026-12-26-daemon-swarm-orchestration.md](./2026-12-26-daemon-swarm-orchestration.md)

## 1. 背景与架构约束

Swarm 编排围绕有序公共消息板（`#1..#head`）、结构化工作计划（`plan.json`）与隔离 Git worktree，协同一个 **Coordinator** 会话与多个持久化 **Worker** 会话完成并行任务。

结合 Qwen Code 向新 `packages/harness`（`qodercli`）内核与 `packages/qwen` 产品壳迁移的节奏，新版 Swarm 必须满足三条硬约束：

1. **零改动 `packages/harness`（`qodercli`）**——不修改 harness 内核、默认工具注册表或 CLI 评测基线。
2. **不新增 `core` 内置工具**——不在 `packages/core` 中新增静态内置工具（不触碰 `ToolNames`、权限别名表、Java managed-agent 镜像、工具预算测试以及 CLI 弹窗/快捷键穷举表）。
3. **Daemon 优先、`experimental.swarm` 实验开关 + 按会话显式激活**——Swarm 作为 `qwen serve`（`packages/serve`）的一等多会话编排能力实现，由 `experimental.swarm` 实验设置控制（默认 `false`、`requiresRestart: false`，Daemon 按请求实时读取、Web Shell 响应式生效，无需重启）。关闭时 Web Shell 隐藏输入框和历史消息中的快捷入口，停止面板和聊天进度刷新，仍可用 `/swarm stop` 停止正在运行的 Swarm。Daemon 侧接口严格返回 `403 swarm_disabled`（已运行中的 Swarm 仍允许 `stop` 正常停止）；即便开启，未激活 Swarm 的普通会话也保持零工具注入、零额外 token、零后台定时器开销。

## 2. 核心架构

不再在 `packages/core` 里手写一套微型 daemon，而是把 Swarm 控制面直接放进 `packages/serve`，复用 daemon 现有的多会话、worktree、权限审批与会话级第一方 MCP 基础设施：

```text
Web Shell / SDK 客户端
  │  GET  /session/:id/swarm
  │  POST /session/:id/swarm/{activate,stop,post,direct}
  │  GET  /session/:id/swarm/events (SSE)
  ▼
packages/serve/src/swarm/
  ├── SwarmStore          （board.jsonl、plan.json、roster.json、@mention 解析）
  ├── SwarmOrchestrator   （Worker ACP 会话、worktree、双向唤醒、停滞看门狗）
  └── SwarmMcpServer      （进程内 JSON-RPC 2.0 MCP 处理器，强绑定角色与成员身份）
        │
        │  runtime.clientMcpSenderRegistry.setSession('swarm', sessionId, ..., { firstParty: true })
        │  runtime.bridge.addSessionRuntimeMcpServer(sessionId, 'swarm', { type: 'sdk', __clientMcpOverWs: true }, ..., { firstParty: true })
        ▼
ACP 子进程（0.x CLI 或 packages/qwen + packages/harness —— 协议完全一致）
  ├── Coordinator 会话（5 个 MCP 工具：swarm, swarm_plan, post_message, read_board, swarm_wait）
  └── Worker 会话     （4 个 MCP 工具：swarm, post_message, read_board, swarm_wait）
```

### 为什么选择进程内会话级第一方 MCP？

`packages/serve` 与 `packages/acp-bridge` 已经内置了 `ClientMcpSenderRegistry.setSession(..., { firstParty: true })` 与 `bridge.addSessionRuntimeMcpServer(..., { firstParty: true })`（现有 `channel_loop` 即基于该通道）。直接复用这条通道可以同时获得：

- **零额外子进程、零额外 HTTP 端口**——MCP JSON-RPC 帧直接复用现有 ACP 控制通道（`qwen/control/client_mcp/message`）。
- **Daemon 侧强绑定身份与角色隔离**——每个会话的 MCP 绑定在 daemon 内存中锁定 `{ swarmId, memberName, role, sessionId }`。Worker 仅能看到 4 个工具（看不到 `swarm_plan`），无法在 `post_message` 中伪造其他成员身份，且 `firstParty: true` 防止外部连接覆盖或劫持。
- **跨两代 CLI 无缝兼容**——同一套 `packages/serve` 实现同时兼容 0.x ACP 子进程与后续 `packages/qwen`（`packages/harness`）ACP 子进程；未来如需无前缀原生工具名，可在 `packages/qwen` 叠加极薄的 `AppPlugin` 经 `extMethod` 转发，无需改动 daemon 核心或 Web Shell。

## 3. 数据模型与持久化

Swarm 状态严格持久化在所属工作区运行时的 `sessionRuntimeBaseDir` 内：

```text
<sessionRuntimeBaseDir>/swarms/<coordinatorSessionId>/
  ├── active.json            # 指向当前活跃 swarmId，用于冷读与恢复
  └── <swarmId>/
      ├── meta.json          # swarmId、sessionId、title、createdAt、updatedAt、workspaceCwd
      ├── roster.json        # 成员记录（name、role、state、sessionId、model、worktree*、游标）
      ├── board.jsonl        # 追加式有序公告板（#1..#head），支持 requestId 幂等去重
      └── plan.json          # 带版本号的目标、工作流分组与任务项（区分提交态与验证态）
```

### 关键不变量

- **规范成员名**：匹配 `/^[a-z0-9][a-z0-9-_]{0,23}$/`；禁止 `'all'`、`'coordinator'`、`'coordinator-*'` 及 `Object.prototype` 保留键（如 `toString`、`constructor`、`__proto__`）。
- **Sub-Session 父子谱系与初始显示名称**：每个 Worker 会话在创建时均写入 `parentSessionId`（由 Coordinator 派生时为 `coordinatorSessionId`，由 Worker 派生助手时为调用方 Worker 的 `sessionId`，缺失时回退到 `coordinatorSessionId`）、`sourceType: 'sub_session'` 与 `sourceId: swarmId`。在完成成员名册注册后，Daemon 通过 `updateSessionMetadata` 尽力（best-effort）设置初始显示名 `@<memberName>`（`titleSource: 'auto'`），且在元数据更新不可用或抛错时不影响 Worker 正常启动。由 Coordinator 直接派生的 Worker 会在 Web Shell 侧边栏中作为 1 级子会话嵌套在 Coordinator 之下；由 Worker 派生的子助手则在会话目录、详情提示与级联删除中保留真实 `parentSessionId` 谱系，但在侧边栏因既有的 1 层树形上限平级展示（`depth: 0`）。
- **活跃 Worker 上限**：每个 Swarm 默认最多 `8` 个非 `killed` Worker（不含 `coordinator`）。
- **工作区隔离模式**：
  - `inherit`（默认）：共享工作区根目录（`runtime.workspaceCwd`），适合只读调研与验证角色。
  - `branch`：旧请求和历史记录中的 `share` 仍按 `branch` 处理。在工作区配置的 worktree 根目录（默认 `.qwen/worktrees`）下创建独立 Git worktree 与分支 `swarm/<swarmId>/<memberName>`。目录回收后，历史记录仍能通过会话记录中的工作目录确认所属项目。非 Git 仓库直接返回明确错误。Worker 会话仍归属原工作区，启动时通过受校验的初始目录进入 worktree。创建失败时在确认子进程退出后回收目录。停止 Swarm 时保留有改动或未合并提交的目录。
- **提交态与验证态分离**：`plan.json` 的工作项分别记录 `submissionState`（`not_submitted | submitted | rejected`）与 `verificationState`（`unverified | pending | in_progress | passed | failed`）。验证针对成员的交付物。证据核实后，即使复核结论为禁止上线，复核任务也可以验收通过。将发现记录在任务和留言板中，空闲成员保留待命以便后续追问。

## 4. 零 Token 休眠与双向唤醒

- `swarm_wait(since?, mentions_only?, waiting_on?)` **严格非阻塞**：
  - 若已有未读的命中消息（`seq > waitSince`），立即返回这些消息。
  - 否则记录延迟休眠意图并立即返回，让本轮 turn 正常结束，闲置期间零 token 消耗。
- 当 `post_message` 向 `board.jsonl` 追加 `#seq` 时：
  - `SwarmOrchestrator` 评估除发帖者外的所有未终止成员。
  - 满足 `post.all === true`、`post.mentions` 包含该成员名，或该成员设置了 `mentionsOnly === false` 即命中唤醒。
  - 目标处于 `waiting` 或 `stopped` 时，`SwarmOrchestrator` 通过 `runtime.bridge.sendPrompt(member.sessionId, ...)` 投递精简唤醒提示。
  - 目标处于 `working` 时，延迟至其当前 turn 结束（监听 `subscribeEvents` 的 `turn_complete`）后再补发未读消息，避免并发双唤醒。
- **停滞看门狗**：当无 Worker 处于 `working`、无成员处于 `awaitingApproval` 且 `plan.json` 仍有未完成项时，对同一 board head 至多唤醒一次 `coordinator`。

## 5. Daemon 路由归属与失败语义

所有 HTTP/SSE 路由位于 `packages/serve/src/routes/session-swarm.ts`（在 `server.ts` 挂载，不增加 `routes/session.ts` 行数），归属均为 **live-session-owner / persisted-workspace 作用域**，并按工作区受 `experimental.swarm` 门控（关闭时返回 `403 swarm_disabled`，运行中的 Swarm 仍允许调用 `POST /session/:id/swarm/stop` 停止）：

| 方法与路径                         | 作用域                      | 鉴权与变更门控                                               | 行为与失败语义                                                                                                                                                                                 |
| ---------------------------------- | --------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /session/:id/swarm`           | 活跃会话归属 / 持久化工作区 | 全局 Bearer 鉴权 + 受信任工作区                              | 返回实时或持久化 `SwarmSnapshotResponse`（支持 `?sinceSeq`、`?limit`、`?includePlan`）；无 Swarm 时返回 `{ state: 'not_found' }`；未知/未信任/已移除工作区严格 fail-closed，绝不回退主工作区。 |
| `POST /session/:id/swarm/activate` | 活跃会话归属                | 全局 Bearer 鉴权 + `mutate({ strict: true })` + 受信任工作区 | 为 `:id` 创建或恢复 Swarm，挂载第一方 `'swarm'` 运行时 MCP，并可选派发初始目标 prompt。                                                                                                        |
| `POST /session/:id/swarm/stop`     | 活跃会话归属                | 全局 Bearer 鉴权 + `mutate({ strict: true })` + 受信任工作区 | 停止所有活跃 Worker，卸载 `'swarm'` MCP 绑定并清理定时器与订阅。                                                                                                                               |
| `POST /session/:id/swarm/post`     | 活跃会话归属                | 全局 Bearer 鉴权 + `mutate({ strict: true })` + 受信任工作区 | 以 `coordinator` 身份向公共板面发帖并触发命中唤醒。                                                                                                                                            |
| `POST /session/:id/swarm/direct`   | 活跃会话归属                | 全局 Bearer 鉴权 + `mutate({ strict: true })` + 受信任工作区 | 向未终止的指定 Worker 会话发送私信（不写入 `board.jsonl`）。                                                                                                                                   |
| `GET /session/:id/swarm/events`    | 活跃会话归属                | 全局 Bearer 鉴权 + 受信任工作区 + SSE 配额控制               | 通过 SSE 实时推送 `swarm_updated` 事件。                                                                                                                                                       |

## 6. SDK 与 Web Shell 集成

- **`packages/sdk-typescript`**：导出强类型 Swarm 快照/操作类型，并在 `DaemonClient` 提供 `sessionSwarm`、`activateSessionSwarm`、`stopSessionSwarm`、`postSessionSwarmMessage`、`sendSessionSwarmDirectMessage`。
- **Web Shell 入口**。在工作区聊天的「+」菜单选择「启动 Swarm」，或在命令补全中选择 `/swarm`。输入目标并发送后，已有会话和新会话均可启动。协调器指令通过 ACP 的模型提示传递，聊天显示目标和概览、留言板、成员、关系图四个快捷按钮，历史回放也可操作。最新目标下展示成员状态和任务完成进度。面板打开时复用面板快照，关闭后由聊天区继续订阅更新。概览展示任务阻塞原因。只读历史暂停轮询，支持手动刷新和收到新活动事件后更新。
- **面板操作**。`/swarm` 和 `/swarm status` 打开概览，`/swarm board` 直达留言板，`/swarm stop` 停止协作。首次从空板收到新留言时显示未读分隔线。私信收件人离开时保留草稿，等待用户重新选择收件人。已停止的面板只读。私信仅可发送给仍有会话绑定的成员，包括单轮出错后暂停的成员。

## 7. 约束与后续演进

- **本次不纳入范围**：
  - 单机非 daemon CLI TUI（`SwarmBoardView` / `SwarmStatusLine` / 内置 `/swarm` CLI 命令）——有意排除以保证 `packages/core`、`packages/cli` 与 `packages/harness` 零侵入。
  - `packages/qwen` 薄 `AppPlugin` 代理——待新 CLI 全面替代 0.x 且需要无前缀工具名或原生命令时再按需叠加。
- **验收标准**：
  1. `git diff origin/main` 对 `packages/harness/`、`packages/core/`、`packages/cli/` 与 `packages/managed-agent-server/` 的改动均为 0 文件；`packages/settings/` 与 `packages/vscode-ide-companion/` 仅为声明约束 3 要求的 `experimental.swarm` 开关及其生成的 schema 而改动。
  2. 单元测试覆盖 `SwarmStore`、`SwarmMcpServer`（角色隔离、防身份伪造、非阻塞等待、原型键与 coordinator 切模型护栏）、`SwarmOrchestrator`（激活、Worker 创建/Sub-Session 父子谱系/worktree/终止、双向唤醒、私信、停止清理）、HTTP 路由（工作区/会话隔离 fail-closed）以及 Web Shell `SwarmPanel`。
  3. 在真实 Daemon 中验证启动、聊天快捷入口、隔离目录、私信收件人离开和停止后的历史记录。
