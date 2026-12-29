# 事件收件箱 Copilot — 切片 2：低风险后台 Autopilot

**语言：** [English](inbox-agent-copilot-autopilot.md) | 中文

**状态：** 已实现（PR #21585 — Slice 2 默认关闭的后台 Layer 0 自动归档）
**日期：** 2026-12-20

## 背景与问题

Slice 0+1（#21175）与 P1（#21343）已经补齐了 Layer 0 确定性去噪（`cluster.ts`）、有界多批规划（`plan.ts`）、带 `0600` 持久化审计与撤销的受保护执行器（`executor.ts`）以及分页折叠的 Web Shell 界面（`InboxAgent.tsx`）。但在真实多工作区 daemon 负载下，大量常规 `pr_merged_cleanup` 通知持续堆积（2026-12-20 本机 4170 daemon 实时快照：11 个工作区共 343 条事件中 247 条为 `pr_merged_cleanup`，占比 72%），用户仍需手工点开 Inbox Agent → 点击“分析” → 点击“批准并执行”来清理这些零风险已合并会话。

## 目标与非目标

### 目标

- 新增**默认关闭（opt-in：`enabled: false`）**的 daemon 级后台 **Autopilot** 调度器（`packages/cli/src/serve/inbox/autopilot.ts`），**仅执行纯确定性 Layer 0 `archive_session` 动作**——零 LLM 调用、零提示词派发、100% 支持一键撤销。
- 配置收口在操作者专属字段 `serve.inboxAutopilot`（仅读取 `SettingScope.User` / system 级设置，并在 `WORKSPACE_RESTRICTED_SETTINGS` 中明确忽略仓库工作区覆盖）。
- 支持在 Web Shell 中经 `PATCH /daemon/inbox/agent/autopilot`（需主凭证 + `strictGate`）热切换开关，并以 fail-closed 方式持久化到用户级 `settings.json` 的 `serve.inboxAutopilot.enabled`（写盘成功前不翻转内存状态）。
- 与手动执行共享同一个 `InboxActionExecutor` 实例、按目标并发锁、实时 `isSessionIdle` 核验、`0600` 原子审计账本及单目标唯一可撤销不变量。
- 审计条目新增可选来源字段 `source?: 'manual' | 'autopilot'`（向下兼容历史账本，缺省视为 `'manual'`），并实现**撤销防回弹**：用户撤销某条归档后，Autopilot 在后续轮次及 daemon 重启后均不会再次自动归档该会话/事件版本（直到用户后续手动重新归档成功或不再被最新撤销记录抑制）。
- 在 Web Shell `InboxAgent` 顶栏提供紧凑单行 Autopilot 开关与自动归档计数，在“已执行记录”中对自动归档条目显示 `Auto` 徽章并复用一键 `Undo`。

### 非目标

- **绝不**在后台自动调用 LLM 或运行 `planInboxActions`。
- **绝不**自动执行 `dispatch_playbook`、删除 git worktree、自动合入 PR 或审批权限/提问。
- **绝不**允许仓库内 `.qwen/settings.json` 启用或调整 `serve.inboxAutopilot`。

## 方案设计

### 1. 操作者专属配置 Schema（`packages/settings`）

新增 `packages/settings/src/config/serve-inbox-autopilot-schema.ts`，在 `settingsSchema.ts` 挂载于 `serve.inboxAutopilot`，并在 `settingsUtils.ts` 的 `WORKSPACE_RESTRICTED_SETTINGS` 中登记 `{ section: 'serve', key: 'inboxAutopilot' }`：

| 字段                | 类型      | 默认值   | 边界             | 说明                                                      |
| ------------------- | --------- | -------- | ---------------- | --------------------------------------------------------- |
| `enabled`           | `boolean` | `false`  | —                | 默认关闭，支持 Web Shell 热切换或手工修改用户配置。       |
| `intervalMs`        | `integer` | `60000`  | `15000..3600000` | 两次后台扫描之间的间隔（毫秒）。                          |
| `settleMs`          | `integer` | `120000` | `0..86400000`    | `event.occurredAt` 之后的冷却静置期，避免刚合入即被收走。 |
| `maxActionsPerTick` | `integer` | `10`     | `1..50`          | 单轮扫描最多执行的 `archive_session` 条数上限。           |

非法或越界配置值由 `resolveInboxAutopilotConfig` 钳制或回退至安全默认值。

### 2. 共享执行器来源标注与撤销防回弹（`packages/cli/src/serve/inbox/executor.ts`）

- 为 `InboxActionCandidate` 与 `InboxAuditEntry` 增加可选 `source?: 'manual' | 'autopilot'`（恢复持久化账本时经 `z.enum(['manual', 'autopilot']).optional()` 校验）。
- 在 `InboxActionExecutor` 上暴露 `isAutopilotSuppressed(target: { workspaceId: string; sessionId: string; eventId: string; eventVersion: string }): boolean`：
  - 通过惰性重建的抑制索引（账本变更时失效，使每轮热循环以 O(1) 查表替代全量复制排序）从已持久化的 `0600` 账本派生：可操作审计历史 `auditEntries` 加上独立的 `suppressions` 撤销墓碑列表，因此**重启 daemon 后防回弹依然生效**，无需额外落盘文件。
  - 满足以下任一条件即返回 `true`：
    1. 该 `(workspaceId, sessionId)` 存在待恢复（pending）撤销（恢复进行中）；或
    2. 审计账本中存在 `(eventId, eventVersion)` 对应且 `status === 'undone'` 的 `archive_session` 记录（事件版本级保护始终生效）；或
    3. 该会话不在持久化 `lifts` 解除集合中，且同一 `(workspaceId, sessionId)` 最新一条处于 `'succeeded' | 'undone'` 的 `archive_session` 记录为 `status === 'undone'`。
  - 该抑制仅作用于 Autopilot，永不阻塞用户手动点击 `POST /daemon/inbox/agent/execute`；若用户之后手动归档并成功，最新一条记录变为 `'succeeded'`。
  - 对 `source === 'autopilot'` 的候选动作，`executeOne()` 在持有按目标 `inFlightTargets` 锁期间复核 `isAutopilotSuppressed`，并调用 `revalidateAutopilotCandidate(target, signal)`：在全新运行时 inspector 调用前后各重读一次最新事件，并复用 Layer 0 `clusterInboxEvents` 资格复核，避免批量检查后续会话期间已失效的候选凭旧缓存被归档（证据变化或读取失败一律 fail-closed 跳过）。本轮取消 `signal` 经 `execute()` 传入复核，并在 `archiveSession` 调用前再次检查，因此复核期间关闭 Autopilot 不会归档（`skipped_stale`）。复核器在入口一次解析有效配置（统一获取 `enabled` 与 `settleMs`），并在全新 inspector 调用后再重读一次实时有效 `enabled` 状态，因此复核期间经外部设置文件关闭 Autopilot 时，即使没有 PATCH 中止信号，候选也会 fail-closed 跳过。
  - 审计历史（`maxAuditEntries`）采用最旧优先淘汰且绝不丢弃最新条目。撤销防回弹墓碑存放于**独立**的 `suppressions` 列表，由 `maxSuppressionEntries`（默认 200）单独限量，与 `entries` 同存于同一 `0600` 文件并在启动时恢复（旧文件从 `undone` 条目派生墓碑）。即使审计历史已全部为 `undone`，最新归档仍可撤销，持续失败也不会挤掉抑制保护。
  - **撤销采用带持久化待恢复意图的两阶段流程**：`undo()` 先记录一条**待恢复（pending）**撤销（独立 `pending` 列表并落盘），此时审计条目仍为 `succeeded`/`canUndo`，然后才调用 `unarchiveSession`。待恢复期间阻止该会话的自动归档并跨重启存活，但不裁剪任何已确认墓碑、条目保持可重试。仅当恢复会话成功后，条目才变为 `undone`、墓碑才占用受限的 `suppressions` 容量（在单次原子提交写盘前裁剪最旧已确认记录，写失败时还原被裁墓碑与 lifts 快照）。待恢复写入失败抛 `502`（可重试、会话未动、磁盘不变）；恢复会话失败仅丢弃待恢复意图并报错（探针抛错 `502`、返回失败 `409`），其他会话的保护记录与解除状态保持不变；已确认提交写入失败则回滚到可重试的待恢复状态。因此恢复途中重启允许核对/重试（运行时适配器把 `alreadyActive` 视为恢复成功），而不是把仍在归档的会话当作已 `undone` 拒绝。恢复失败的重试仅撤回本次调用新建的待恢复意图；进入重试时已存在的待恢复记录在失败重试后保留，瞬态冲突不会丢失保护。当待恢复队列已达上限（`maxSuppressionEntries`，默认 200）时，重试已有待恢复 ID 仍放行，对需要新增槽位的撤销则在操作会话前 fail-closed 返回 `503`，绝不截断队尾丢弃最旧未确认待恢复保护。
  - **待恢复撤销会被持久化地取代且抗历史轮转**：同一 `(workspaceId, sessionId)` 仍有待恢复撤销时，新归档执行前先完成旧恢复（`unarchiveSession`，`alreadyActive` 视为成功）并以严格写盘持久化确认（`undone` + 墓碑）；若无法持久化，则本次归档 fail-closed 失败、待恢复保持可重试。因此被取代的旧 executionId 在重启后绝不可能恢复更新的手动归档，且 `undo()` 始终遵守“仅最新可撤销归档”约束（`succeeded` + `canUndo`）。待恢复条目与普通历史容量分开计数（内存裁剪与重启恢复皆然），满额待恢复既不会挤掉最新归档、自身也不会被裁剪：未被取代的待恢复撤销跨轮转、跨重启仍在 `GET` 可见并可按原 executionId 重试，仅在恢复成功或被取代时清除。
  - **会话级解除状态持久化**：对仍有墓碑的会话成功重新归档时，把该会话记入持久化 `lifts` 集合（按仍有墓碑的会话裁剪限量）。原撤销的 `(eventId, eventVersion)` 仍受保护，但即使历史淘汰了手动成功记录，会话级限制仍保持解除，跨重启一致；后续再次撤销会重新清除该解除状态。

### 3. 后台 Autopilot 调度器（`packages/cli/src/serve/inbox/autopilot.ts`）

`createInboxAutopilot(deps)` 运行单飞互斥的后台循环：

1. `start()` 复用 daemon 启动期已读取的 `liveSettingsAtBoot` 快照（启动零额外读盘、兼容 standby 配置不可读场景）；后续 `status()`、`setEnabled()`、定时器唤醒与 `runTick()` 通过 `deps.getConfig()` 以 fail-closed 方式实时读取有效配置（自动钳制到合法边界），不再保存任何遮蔽落盘配置的请求期覆盖值。
2. `start()` 始终武装单个 `setTimeout(..., intervalMs).unref()` 观察定时器（不阻止 Node 进程退出）：`enabled` 为 `true` 时唤醒后执行一轮扫描；`enabled` 为 `false` 时仅重读有效配置并重新排程，因此操作者运行中直接修改用户 `settings.json` 即可在下一周期热启用 Autopilot，无需重启或调用 PATCH。外部热停用还会使锁内复核观察到已禁用有效配置的候选 fail-closed 跳过，因此在途轮次不会在设置文件停用后继续归档（PATCH 停用则立即中止在途轮次）。
3. 每轮 `runTick()`：
   - 单飞守卫：正在执行、已禁用或已停止时直接跳过。
   - 经 `dedupeInboxEvents(deps.events())` 读取当前去重事件。
   - 会话级 fail-closed 保护：若同一 `(workspaceId, sessionId)` 存在任何非良性兄弟事件（`pr_merged_cleanup`、`turn_completed`、`sub_session_completed`、`session_idle_resident` 之外的一切事件——含 `turn_errored`、`sub_session_failed`、`background_running`、`pr_attention`、`pr_ready_to_merge`、交互阻塞或未知未来类型）或存在距今不足 `settleMs` 的近期事件，本轮整会话跳过。
   - 将剩余受信任、未被退避且未被 `isAutopilotSuppressed` 抑制的 `pr_merged_cleanup` 事件按 `(workspaceId, sessionId)` 分组。
   - 逐目标调用 `deps.createInspector`/`deps.inspect`（响应 `AbortSignal`），逐目标交由 `clusterInboxEvents` 完整复用全部 Layer 0 安全闸门（`state === 'idle'`、`watching === false`、`!sessionHasOpenPr`、唯一已合并 PR 证据、`!hasWorktree || worktreeRemoved === true`），`inspect` 返回后复核 `isAutopilotSuppressed`，采用独立 `auto:` 前缀 `actionId` 命名空间避免覆盖用户待执行的手动计划，标题在事件摘要含 PR 号时写入 `Auto-archive merged session (#N)`，凑满 `maxActionsPerTick` 条候选后立即停止继续扫描。
   - 以 `source: 'autopilot'` 登记到共享执行器并调用 `executor.execute({ actionIds, confirmed: true, signal })`；执行器在按目标锁内用最新证据再次复核资格，并响应该取消信号。
   - 对 `failed` 结果按 `(workspaceId, sessionId)` 退避（`retryAfter = now + intervalMs * (failures + 1)`，连续失败步数上限 10）。连续失败计数在重试间**保留**（`now < retryAfter` 时跳过该目标，而非到期即删除），仅在该目标出现非失败结果或其事件消失时清零，因此两个持续失败目标不会无限交替而饿死健康会话。
   - `autoArchivedCount` 每次 `status()` 从 `executor.listAudit()` 实时派生（统计 `source === 'autopilot' && kind === 'archive_session' && status === 'succeeded'`），撤销后即时递减且与重启后口径完全一致。
   - 若仍处于启动状态则重排下一轮观察定时器；轮次异常时经 `onLog` 记录脱敏错误名并对外保持泛化 `lastError`。
4. `setEnabled(enabled: boolean)`：
   - 内部串行化防并发竞态；若未提供 `deps.persistEnabled` 则 fail-closed 抛 `503`。
   - **先** 经严格持久化路径（`persistSetting(..., { throwOnWriteFailure: true })`）落盘用户级 `settings.json`；写入失败（如 JSONC 文件不可写）直接报错且不改变内存态或定时器。
   - 落盘后重新读取有效合并配置并校验 `effective.enabled === enabled`；若被系统级配置覆盖或写入未生效导致不一致，抛 `409` 明确报错而不是返回成功或强设覆盖值。不保存任何覆盖字段。`409` 文案明确说明偏好**已保存**但当前受更高优先级设置限制，让操作者理解写入已落盘只是暂未生效（移除系统覆盖后已保存的偏好即可生效）。
   - `true -> false` 时中止在途轮次；unref 观察定时器保持武装以感知后续外部配置修改。
5. `stop()`：标记停止、清理定时器、中止在途 `AbortController` 并等待在途轮次结束（接入 `serveAppLifecycle.addAppDrain`）。

### 4. HTTP 与 TypeScript SDK 契约

- `GET /daemon/inbox/agent`（进程全局，主凭证 + `strictGate`，`Cache-Control: no-store`）：
  - 新增可选字段 `autopilot?: { enabled: boolean; running: boolean; intervalMs: number; settleMs: number; maxActionsPerTick: number; lastTickAt?: number; nextTickAt?: number; autoArchivedCount: number; lastError?: string }`。
  - `audit` 条目可选包含 `source?: 'manual' | 'autopilot'`。
- `PATCH /daemon/inbox/agent/autopilot`（进程全局，主凭证 + `strictGate`，`Cache-Control: no-store`）：
  - 严格入参 `z.strictObject({ enabled: z.boolean() })`。
  - 成功返回 `200 { autopilot }`；入参非法 `400`；缺主凭证 `403`；落盘设置未改变有效启用态（系统级覆盖或写入被拒）返回 `409`；Autopilot 或用户设置持久化不可用 `503`；写盘失败 `500`。
- `packages/sdk-typescript`：
  - 新增 `DaemonInboxAutopilotStatus`、`DaemonInboxAuditEntry.source`、`DaemonInboxAgentState.autopilot` 及 `DaemonClient.setInboxAutopilot({ enabled: boolean }, signal?)`。

### 5. Web Shell UI（`packages/web-shell/client/components/event-inbox/`）

- 在 `InboxAgent.tsx` 顶部单行栏位中（不增加独立占屏横幅）：
  - 当服务端返回 `autopilot` 时渲染紧凑的 `Autopilot` 开关按钮（带 `aria-pressed`），开启或有自动归档记录时同行展示紧凑计数。
  - 点击调用 `client.setInboxAutopilot({ enabled: !status.enabled }, signal)`，带防重入锁与失败内联提示；`409` 时展示专门的“偏好已保存，但当前受更高优先级设置限制”提示（`autopilotOverridden`，5 种语言均已本地化），而非通用失败文案。
  - `useInboxAgent` 在 `models: []` 时仍保留 `audit` 与 `autopilot`（无可用模型时隐藏模型分析控件，但自动归档管理与一键撤销仍可用）；`applyUndo` 在父级同步更新审计与 `autoArchivedCount`，关闭/重新打开助手后计数仍一致；`refresh()` 重新拉取 `GET /daemon/inbox/agent`，`EventInboxPanel` 每次打开 Inbox Agent 时调用。刷新只更新服务端拥有的 `models`/`audit`/`autopilot`，**保留本地会话 `messages`**，并通过请求代数计数 + client/scope 守卫丢弃过期响应；本地变更（`append`/`replace`/`mergeAudit`/`applyUndo`/`setAutopilot`）**以及任何 client/scope 变化**都会使在途刷新失效，因此即使范围循环回到先前值（A→A+B→A），迟到的响应也不会回退更新后的状态或复活先前工作区范围。
- 在“已执行记录（Audit）”中：
  - `source === 'autopilot'` 的记录展示紧凑 `Auto` 徽章，与既有的一键 `Undo` 按钮无缝配合，并补充工作区/会话标识便于区分同批记录；标题在可用时带 PR 号。
- 在 `event-inbox-messages.ts` 补齐 5 种语言（EN / ZH / ZH-TW / RU / AR）文案。

## 验证计划

1. 单元测试：
   - `packages/settings`：配置边界与 `WORKSPACE_RESTRICTED_SETTINGS` 覆盖。
   - `packages/cli/src/serve/inbox/executor.test.ts`：`source` 落盘恢复与 `isAutopilotSuppressed`（撤销、重启保持、手动重归档）。
   - `packages/cli/src/serve/inbox/autopilot.test.ts`：默认关闭、冷却期、全部 Layer 0 安全闸门（活跃 worktree / Open PR / 忙 / 监听 / 非受信任跳过）、单轮上限、单飞互斥、外部配置热启用/热停用、撤销防回弹、写盘失败 fail-closed、系统级覆盖 409、失败退避轮转（含两个持续失败目标不饿死健康会话）、执行期资格复核（含第二次检查期间关闭开关不归档、锁内复核期间外部设置停用时 fail-closed 跳过）、`stop()` 零定时器泄漏。
   - `packages/cli/src/serve/inbox/executor.test.ts` 与 `executor.autopilot.test.ts`：`source` 落盘恢复、`isAutopilotSuppressed`、锁内 `revalidateAutopilotCandidate`、独立抑制墓碑存储、审计历史全为 `undone` 时最新归档仍可撤销（自动 + 手动、跨重启）、审计目录不可写时撤销 fail-closed 且保持可重试（成功重试后跨重启受保护）、手动重归档后会话级解除状态在历史淘汰后仍持久化（自动 + 手动、跨重启）、满容量时失败撤销（恢复失败或待恢复写入失败）不丢失其他会话的保护记录、恢复途中重启允许重试而非把仍在归档的会话当作已 `undone` 拒绝、手动重归档后重试被取代的待恢复撤销返回 `409` 且不恢复会话、待恢复撤销在历史轮转与重启后仍可见可重试、两种写权限恢复时机下的持久化取代（恢复写权限后重归档则旧 ID 重启后仍失效；不可写时重归档 fail-closed 且待恢复保持可重试）、失败重试保留已存在的待恢复、待恢复不占用普通历史容量、超容量快照恢复仍保留待恢复可重试。
   - `packages/cli/src/serve/routes/inbox-agent.autopilot.test.ts`：`GET` 返回 `autopilot` 状态、`PATCH /autopilot` 鉴权/入参/strictGate/落盘/503/500/409。
   - `packages/sdk-typescript/test/unit/DaemonClient.inbox-agent.test.ts`：`autopilot` 与 `audit[].source` 解析及 `setInboxAutopilot` 请求。
   - `packages/web-shell/client/components/event-inbox/InboxAutopilotControl.test.tsx`：顶栏 Autopilot 开关、防连点、报错提示（含 `409` 受限提示）、`Auto` 审计徽章 + Undo（含父级计数同步与重新打开刷新）、`models: []` 保留自动归档入口、可区分目标元数据、刷新保留本地会话同时更新 autopilot/audit、工作区范围切换后丢弃过期刷新（含 A→A+B→A 循环回到先前值）、旧版省略 `autopilot` 兼容。
2. 全量 `npm run build && npm run typecheck`、全部静态/棘轮/测试体积门禁、多轮无方向与对抗审计，以及本地真实编译环境端到端验证（编译后 `packages/cli/dist` Express + 真实用户 `settings.json` 持久化 + `0600` 审计 + 撤销防回弹 + 真实 Playwright headless Chromium 加载 `packages/web-shell/dist`）。
