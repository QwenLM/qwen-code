# AI Native Event Inbox Copilot — 切片 C3：受保护动作执行引擎与审计/撤销账本

[English](inbox-agent-copilot-executor.md) | [简体中文](inbox-agent-copilot-executor.zh-CN.md)

**状态：** 已在切片 C3 中实现（`packages/cli/src/serve/inbox/executor.ts`）；HTTP 路由接线、SDK 传输层与 Web Shell 前端集成留待后续切片完成。

## 问题陈述与范围

现有的 Inbox Agent（`packages/cli/src/serve/inbox/triage.ts`）是严格只读的：它能对事件归类并给出后续建议，但操作者仍需手工逐条执行归档或派发动作。一旦在收件箱中引入可执行动作，就必须守住严格的安全底线：客户端不得伪造任意提示词或目标会话，陈旧的规划快照不得触发过期变更，不得与活跃的 PR watch 发生冲突，且可逆的会话归档必须在守护进程重启后仍可审计、可撤销。

切片 C3 在 `packages/cli/src/serve/inbox/executor.ts` 中交付纯函数式、依赖注入的受保护执行引擎与审计/撤销账本，并在同目录 `packages/cli/src/serve/inbox/executor.test.ts` 中提供单元测试。

### 不在范围内

- 事件采集、分诊规划与 playbook 提示词生成（`events.ts`、`collector.ts`、`triage.ts`、`conversation.ts`）
- HTTP 路由注册（`routes/inbox-agent.ts`、`server.ts`）
- TypeScript SDK 与 Web Shell 界面组件（`packages/sdk-typescript`、`packages/web-shell`）

## 契约与传输类型

`executor.ts` 导出供后续 HTTP 与 SDK 层共享的传输类型：

- `InboxExecutableActionKind`：`'archive_session' | 'dispatch_playbook'`
- `InboxActionCandidate`：由服务端签发的可执行候选动作，包含 `actionId`、`kind`、`workspaceId`、`sessionId`、`eventId`、`eventVersion`、可选 `mergedEvents`（最多 16 项合并兄弟 `{ eventId, eventVersion }` 对）、可选 `playbookId` / `promptText` / PR 级 `watchKey`、`title`、`reason` 与 `issuedAt`
- `InboxAuditStatus`：`'succeeded' | 'skipped_stale' | 'skipped_busy' | 'skipped_watching' | 'failed' | 'undone'`
- `InboxAuditEntry`：记录的执行结果，包含 `executionId`、`actionId`、`kind`、`workspaceId`、`sessionId`、`eventId`、`eventVersion`、`title`、`status`、可选脱敏 `detail`、`executedAt`、可选 `undoneAt` 与 `canUndo`
- `InboxExecutorDeps<TRuntime>`：注入的受信任运行时查找、逐事件版本校验、实时空闲探测、PR watch 探测、归档/取消归档/派发回调、可选 `auditFilePath`、时钟 `now` 与上限配置（`candidateTtlMs`、`maxCandidates`、`maxAuditEntries`）
- `InboxExecutionError`：携带与 HTTP 对齐的状态码（`400`、`403`、`404`、`409`、`502`）的错误类型

## 设计决策与安全不变量

### 1. 服务端签发的能力候选（`registerCandidates`）

- 候选动作仅由服务端注册，保存在有界内存 `Map` 中（默认 `maxCandidates = 500`，`candidateTtlMs = 30 * 60 * 1000`）。
- 批次校验具原子性：在修改内部状态前先校验每条候选的 `actionId`、`workspaceId`、`sessionId`、`eventId`、`eventVersion`、`issuedAt`、`title`、`reason` 与 `kind`。`workspaceId` 与 `sessionId` 禁止包含 NUL（`\0`），避免复合锁键碰撞。`dispatch_playbook` 必须提供非空 `promptText`。
- 校验通过的候选（含 `mergedEvents` 数组）会做防御性克隆，防止调用方后续修改原对象篡改已存字段。先清理过期候选；超出 `maxCandidates` 时优先按最早 `issuedAt` 淘汰严格早于最新批次（`issuedAt < newestIssuedAt`）的旧候选，避免单次大规划自驱逐同批候选，并受 `Math.max(maxCandidates * 4, 2000)` 硬安全上限约束。
- `execute()` 仅接受 `{ actionIds, confirmed }`——客户端永远无法在执行期传入 `promptText`、`workspaceId`、`sessionId` 或 `kind`。

### 2. 显式确认、去重与原子消费（`execute`）

- 当 `confirmed !== true`、`actionIds` 为空、`actionIds.length > 100` 或包含无效 `actionId` 时，直接抛出 `InboxExecutionError(400)`，且不消费任何候选。
- 对 `actionIds` 保序去重。
- 每条 `actionId` 在进入任何 `await` 之前即从候选映射中查找并原子删除，杜绝重放或双击导致的重复执行。
- 缺失或已过期（`now() - issuedAt >= candidateTtlMs`）的候选记录并返回 `status: 'skipped_stale'`、`detail: 'Action expired or already executed'`、`canUndo: false`，且不中断同批次其余兄弟动作。

### 3. 按目标并发锁与逐项实时复核顺序

- 执行与撤销共享以 `${workspaceId}\0${sessionId}` 为键的按目标在途锁。同一 `(workspaceId, sessionId)` 上的重叠操作会立即返回 `skipped_busy`（`execute`）或抛出 `InboxExecutionError(409)`（`undo`），不阻塞其他无关会话或工作区。
- 在按目标锁内部，每条动作按严格顺序复核实时状态：
  1. **受信任工作区检查**：`getTrustedRuntime(workspaceId)` 必须返回对应运行时；绝不回退到 primary 运行时。工作区缺失或不受信任时记录 `status: 'failed'`、`detail: 'Workspace unavailable or untrusted'`。
  2. **逐事件乐观锁**：主 `(eventId, eventVersion)` 及 `mergedEvents` 中每条兄弟事件均须满足 `isEventVersionCurrent(ref.eventId, ref.eventVersion) === true`。任一事件在规划后发生变更即记录 `status: 'skipped_stale'`、`detail: 'Event changed since planning'`，不影响同批次其他动作。
  3. **实时空闲检查**：`await isSessionIdle(runtime, sessionId)` 必须返回 `true`；非空闲记录 `status: 'skipped_busy'`、`detail: 'Session is no longer idle'`；探测抛错时 fail-closed 记录 `status: 'failed'`。
  4. **PR watch 冲突检查（仅限 `dispatch_playbook`）**：`await hasActivePrWatch(runtime, sessionId, candidate.watchKey)` 必须严格返回 `false`（PR 关注类 playbook 按目标 PR 键精确匹配，其余动作按整会话检查任意活跃 watch）。返回 `true`（`'Active PR watch owns this session'`）或 `undefined` / 抛错（`'PR watch status unavailable'`）均 fail-closed 返回 `status: 'skipped_watching'`。
  5. **动作派发与确定性幂等键**：`dispatch_playbook` 计算 `idempotencyKey = 'inbox:' + sha256(JSON.stringify([workspaceId, sessionId, eventId, eventVersion, playbookId ?? '', promptText, ...(sortedMergedRefs.length > 0 ? [sortedMergedRefs] : [])]))`（其中 `sortedMergedRefs` 为 `mergedEvents` 每项按 `${eventId}@${eventVersion}` 排序的数组）并调用 `dispatchPrompt`；`archive_session` 调用 `archiveSession`。
  6. **脱敏审计记录**：`detail` 剥离堆栈帧与控制字符并截断在 200 字符以内；依赖抛出的异常绝不回显原始供应商报错或堆栈。仅当 `kind === 'archive_session' && status === 'succeeded'` 时设置 `canUndo: true`。

### 4. 受保护撤销（`undo`）与不可变审计账本（`listAudit`）

- 每个 `(workspaceId, sessionId)` 仅允许最新一次已完成的 `archive_session` 保留 `canUndo: true`：当同一目标的新 `archive_session` 成功后，系统会在落盘前将同目标更早的 `canUndo: true` 归档记录降级为 `canUndo: false`，防止撤销陈旧归档条目时误撤销后续新的归档实例；`restoreAudit` 在恢复持久化账本时同样强制执行该单目标唯一可撤销不变量。
- `undo(executionId)` 校验记录存在（`404`）、`kind === 'archive_session'`（`400`）、未被撤销且处于可撤销状态（`409`），且当前无同 `executionId` 的并发撤销（`inFlightUndos`，`409`）。
- 同时获取 `inFlightUndos` 与按目标锁 `${workspaceId}\0${sessionId}`，重新校验 `getTrustedRuntime(workspaceId)`（`403`），随后调用 `unarchiveSession(runtime, sessionId)`。
- 仅在返回 `{ ok: true }` 后将记录更新为 `status: 'undone'`、`canUndo: false`、`undoneAt: now()` 并原子持久化。取消归档失败时保持 `status: 'succeeded'` 与 `canUndo: true`，允许操作者重试。
- `listAudit()` 返回按时间倒序排列（最新在前）、受 `maxAuditEntries`（默认 `200`）约束的浅拷贝数组。

### 5. `0600` 私有持久化与 Fail-Closed 恢复

- 配置 `auditFilePath` 时，先以 `0o700` 确保父目录存在，再通过 `atomicWriteFileSync` 配合 `{ mode: 0o600, forceMode: true, noFollow: true }` 原子落盘。
- 构造执行器时，`restoreAudit` 通过 `openSyncNoFollow(filePath, { nonBlocking: true })` 打开文件，利用 `fstatSync` 校验其为普通文件、大小不超过 `1 MiB`、在非 Windows 平台上满足 `uid === process.getuid()` 且无组/其他用户权限位（`!(stat.mode & 0o077)`），随后使用严格 Zod 模式（含 `canUndo` 不变量）校验每条记录并按 `executionId` 去重。
- 符号链接、权限过宽文件、超大文件、损坏 JSON 或篡改条目均 fail-closed 降级为空账本，不阻塞启动；下一次写入会在不跟随符号链接的前提下以 `0o600` 原子替换目标文件。

## 风险与约束

- **持久化降级**：若磁盘写入失败（如 `ENOSPC`），吞掉落盘异常以免已实际生效的副作用被误报为失败或中断同批次其他动作，内存中的审计记录仍保持一致。
- **进程内锁边界**：`inFlightTargets` 与 `inFlightUndos` 负责单守护进程内的并发串行化；底层会话桥接（`archiveSession`、`dispatchPrompt`）仍需在运行时层维持 `requireIdle` 与 `idempotencyKey` 保障。
- **跨重启候选失效**：可执行候选仅存内存并在 `candidateTtlMs` 后过期；守护进程重启后客户端需重新分诊获取新候选，而审计账本（含 `archive_session` 的撤销资格）通过 `auditFilePath` 跨重启保留。

## 验证计划与验收标准

由 `packages/cli/src/serve/inbox/executor.test.ts` 覆盖验证：

1. 未确认（`confirmed !== true`）、空数组、畸形 ID 与超过 100 条的批次抛出 `InboxExecutionError(400)` 且不消费候选；重复 `actionIds` 按请求顺序去重。
2. 伪造、未知、过期、被淘汰及重放的 `actionId` 返回 `skipped_stale` 且不中断兄弟动作；调用方篡改候选对象或客户端夹带额外字段均无法改变服务端签发的执行参数。
3. 逐事件乐观锁隔离陈旧事件：2 条动作的批次中若第 1 条事件已变更，返回 `[skipped_stale, succeeded]`。
4. 不受信任工作区返回 `failed`；非空闲会话返回 `skipped_busy`；`hasActivePrWatch` 返回 `true`、`undefined` 或抛错时，`dispatch_playbook` 均 fail-closed 返回 `skipped_watching`，而 `archive_session` 不触发 PR watch 探测。
5. 按目标并发锁对同一 `(workspaceId, sessionId)` 的重叠执行立即返回 `skipped_busy`，同时无关会话与不同工作区的执行并发推进不被阻塞。
6. `dispatchPrompt` 收到精确的确定性 `inbox:<sha256>` 幂等键；失败 `detail` 剥离堆栈且长度不超过 200 字符。
7. `archive_session` 成功后 `canUndo: true` 并将同一 `(workspaceId, sessionId)` 更早的 `canUndo: true` 归档条目降级为 `canUndo: false`（`restoreAudit` 恢复时同样强制执行），`undo(executionId)` 调用 `unarchiveSession` 并转为 `undone` 与 `canUndo: false`，并发双撤销、重复撤销与已降级条目的撤销报 `409`，对 `dispatch_playbook` 撤销报 `400`，取消归档失败时保留 `canUndo: true`。
8. `auditFilePath` 以 `0o600` 落盘，支持跨重启恢复与跨重启撤销，强制执行 `maxAuditEntries` 上限，并对损坏 JSON、篡改 schema、`0o644` 权限过宽及预置符号链接 fail-closed 且不触碰符号链接目标。

## 待决问题

切片 C3 无未决问题。后续切片 C4 负责将 `createInboxActionExecutor` 接入受主守护进程凭据门控保护的 `/daemon/inbox/agent` 路由。
