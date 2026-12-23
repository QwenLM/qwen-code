# Inbox Agent 第一阶段 V2-D：受限执行生产接线

[English](inbox-agent-phase1-v2-d.md) | [简体中文](inbox-agent-phase1-v2-d.zh-CN.md)

## 目标与动作级能力边界

V2-D 将 [V2-A](inbox-agent-phase1-v2-a.zh-CN.md)–[V2-C](inbox-agent-phase1-v2-c.zh-CN.md) 受限原生线程栈以严格 fail-closed 方式接通默认生产调度链路（`daemon-agent.ts` 与 `server.ts`）：

- **`create_session`（仅在全部硬条件同时满足时开放）：** 仅当以下条件全部成立时 `supports(workspaceId, 'create_session')` 返回 `true`：
  1. daemon 与受限运行时未关闭/未封口，且 `serve.inboxAgent.mode !== 'off'`。
  2. `workspaceId` 在 `serve.inboxAgent.workspaceIds` 授权范围内，对应本地可信、非内部、非 SSH、具备 `sessionRuntimeBaseDir` 且代际开启的工作区运行时（若为托管工作区则 entry 状态为 `active` 且与当前运行时和代际一致）。
  3. `serve.inboxAgent.session.useWorktree === false`（默认值 `true` 必须拒绝）。
  4. `serve.inboxAgent.executionModelServiceId === undefined`（当前不支持执行模型覆盖，绝不静默降级）。
  5. 非 AOT 模式（`aotBundleDir() === undefined`），且经 `findCliEntryPath()` 解析出的外部 JS CLI bundle 通过与 `restricted-thread.ts` 共用的 `assertRestrictedThreadPaths()` 校验（规范真实路径、常规 JS 文件、位于 `workspaceCwd` 之外、`runtimeBaseDir` 与 `stateDir` 规范且位于 `workspaceCwd` 之外、且 `stateDir` 满足 `!(mode & 0o077)`）。
  6. 已接通共享 daemon `requestedSessionIdAdmission`，且 `runtime.bridge.reservePrivateSession` 可用。
  7. 纯用户级设置与冻结 daemon 环境可严格解析出合法的继承 OpenAI 兼容模型（见下节）。
  8. 活跃与创建中的私有 worker 总数严格小于 `maxConcurrentThreads`（默认 `4`）。
- **`dispatch_playbook` 与 `resume_session`（生产保持 `false`）：** 生产环境下二者继续无条件关闭（`supports === false`）。原因：现有 PR 维护剧本需要本地代码/Git/测试工具，而 V2-A 仅提供 deny-all 工具上限；S3/S6 要求 `resume_session` 返回持久 `turnId`，而 V2-C 冷恢复零生成且 S4 对 `resume_session` 校验 developer 会话。绝不放宽校验，也不把普通 ACP 桥暴露为受限能力。

## 纯用户级继承模型与凭据解析

`packages/serve/src/inbox/restricted-runtime.ts` 中的 `resolveInboxRestrictedModel(settings, env)` 仅读取 `createRestrictedModelSettingsReader` 产出的设置快照（`readSettingsSnapshot`，`workspaceTrusted: false`，并以冻结 daemon 环境 `deps.modelSelectionBaseEnv ?? daemonEnvAtBoot` 同时作为路径查找与 `${VAR}` 展开来源）与同一份冻结环境，绝不读取项目 `.env`、工作区 `.qwen/settings.json` 或实时 `process.env`；`model.name`/`model.baseUrl` 非法或解析异常时一律 fail closed。

任一条件不满足即 fail closed 返回 `undefined`：

- 有效协议（以及设置了 `security.auth.enforcedType` 时的强制协议）必须为 `AuthType.USE_OPENAI`（仅 OpenAI Chat Completions；拒绝 `openai-responses`、`wireApi: 'responses'`、`anthropic`、`gemini`、`vertex-ai`、`qwen-oauth`、`qwen-subscription`）。
- 模型 ID 非空、无控制字符，且非媒体/非对话/仅视觉/仅语音/仅生图/仅实时模型。存在同名多 provider 且缺少精确 `model.baseUrl` 消歧，或 `model.baseUrl` 与实际 provider 不匹配时直接拒绝，绝不静默回退到其他端点。
- `baseUrl` 不含空白、控制字符、userinfo、query 或 hash，且仅允许 `https://` 或 `http://127.0.0.1`（与 `restricted-worker.ts` 的 `assertBaseUrl` 一致）。
- `apiKey` 去首尾空白后非空、无控制字符且不含未展开的环境变量占位符（整串或嵌入形态 `$VAR`/`${VAR}`）。命中声明了 `envKey` 的 provider 时仅读取 `env[envKey]`，绝不回退 `OPENAI_API_KEY` 或 `security.auth.apiKey`。
- `contextWindowSize` 必须为显式正安全整数（provider 模型取 `modelProvider.generationConfig.contextWindowSize`，非 provider 模型取 `settings.model.generationConfig.contextWindowSize`）；禁止 `knownTokenLimit` 猜测与任何 `/props` 或网络探测。

## Daemon 级私有受限线程运行时治理

`packages/serve/src/inbox/restricted-runtime.ts` 直接复用 `restricted-thread.ts` 导出的 `assertRestrictedThreadPaths` 与 `connectRestrictedThread`，不复制也不削弱路径、桥与 worker 校验：

- **默认生产接线：** 当调用方未注入 `deps.adapters` 时，`daemon-agent.ts` 创建 `createInboxRestrictedRuntime` 并接通 `createInboxRestrictedAdmission({ registry, stateDir, supportsCreate, createThread })`（保留测试 `adapters` 显式注入），同时继续保留 V2-B `createInboxRestrictedTurns(...).completedTurn` 到 `createInboxPrEvidence` 的接线。
- **`server.ts` 行数收敛：** 在 `daemon-agent.ts` 提取 `mountDaemonInboxAgent` 封装路由挂载、准入启动与 drain 注册，使 `server.ts` 透传 `requestedSessionIdAdmission` 与冻结环境的 `userSettings` 快照读取器的同时，相对 `main` 基线快照（`b9536f40d57d`）将净增行数降至 `+29` 行（相对 PR 6 `3009e313c501` 净增为 `0`），位于 `+30` 棘轮硬门禁以内。
- **并发上限与空闲回收：** 在任何异步步骤前原子占用并发槽位（受 `maxConcurrentThreads` 限制）；容量检查在设置 `attempted` 之前完成，最后一个名额被明确拒绝时通过 `notDelivered` 释放预留意图而非留下 `receipt_unknown`；只有自身槽位已占用的握手才豁免自身容量并继续复查授权、代际、预算与证据；worker 进程实际 spawn 前的任何失败（包括全局会话上限、过载、工作区 drain 或本地容量等桥预留拒绝、写入 claim 后的前置校验失败，以及握手期间的暂停/撤权中止）均以 `RestrictedNotDeliveredError` 返回，撤销未提交 claim，并通过运行器内部收尾路径在即便握手期间失去工作区可见性时也能严格匹配并释放末条无回执意图，同时公开 store API 仍保留可见性检查；启动后结果不明与重启发现的悬空 claim 仍保守隔离；闲置达到 `idleTimeoutMs`（默认 `5` 分钟）后关闭私有 worker，释放桥预留并删除临时 `worker-*` `HOME`，不删除会话转录与持久收据；正在执行中的 worker 免于回收并延后重计。
- **暂停、撤权、移除与停止：** 当暂停（`mode: 'off'`）、移出工作区授权、开启 `useWorktree`、设置 `executionModelServiceId`、工作区取消信任/移除/代际关闭、继承模型或凭据变更/失效（以不含明文密钥的 SHA-256 指纹追踪）、或 daemon 停止时，通过 `AbortSignal` 即时中止创建中握手并优雅关闭受影响的私有 worker；配置双引擎（`executionEngines`）的桥不暴露可选 `reservePrivateSession` 能力，使 `supports()` 与规划器在写入意图前即排除 `create_session`。
- **内部 V2-E 边界保留：** `restoreThread` 与 `runToolFreeTurn` 作为内部方法保留并受同一并发、空闲、授权与关闭治理，绝不通过 `supports()` 暴露给生产 `resume_session` 或 `dispatch_playbook`。

## 重启对账与证据刷新

- **已提交 `create_session` 收据的冷对账：** 当 `case-execution.ts` 在 daemon 重启后（无 live owner，`owner.kind === 'not_found'`）对账未确认的 `create_session` 意图时，若意图无 worktree、存在已提交持久收据且 `boundSource(rt, key, caseId, target)` 与收据一致，则通过 `matchesColdRestrictedCreate(rt, target, receipt.id)` 核验：桥上无活跃或待注册记录、`active`/`archived` worktree sidecar 均为 `missing`、磁盘活跃转录为非符号链接非空常规文件且归属当前工作区、可维护会话位置严格为 `active`（active/archived 冲突一律拒绝）、创建元数据满足 `sourceType === 'inbox-agent'`、`sourceId === receipt.id` 且无 `parentSessionId`。确认后 Case 绑定新 `sessionId` 回 `pending`，下一轮 `resolveInboxSession` 识别为已绑定冷会话（`resume_candidate`），不会重复创建。
- **保守停滞语义：** 悬空 `in_flight` 账本（无已提交 `id`）、损坏收据、被篡改转录、带 worktree 却无 live owner 的意图、外来 owner、以及 `ambiguous`/`unavailable` owner 一律 fail closed，保守停在 `awaiting_user`，绝不重放。
- **创建后证据刷新冷却键：** `pr-evidence.ts` 将 5 分钟冷却键按 `created ? sessionId : undefined` 区分，使刚通过单次 `create_session` 绑定新会话的 Case 能及时进入下一轮决策，而不放宽重试与重定向的 5 分钟限流。
- **按需 PR 刷新事件转发：** `session-pr-refresh.ts` 中的 `refreshBoundSessionPr` / `refreshNow` 在活跃会话且工作区代际开启时将已落盘快照转发给 `observePrs`，与周期扫盘对 `daemonInbox` 的可见性保持一致。

## 验证与后续演进

- **单元测试：** `restricted-runtime.test.ts` 与 `restricted-runtime.integration.test.ts` 覆盖模型解析正反例（含设置中未展开的 API key 占位符）、冻结环境设置快照、每个 `supports` 门禁的独立反例、最后一个并发名额成功与下一请求被拒、准入前容量丧失经 `not_delivered` 释放调度名额、fork 前失败（桥预留容量/过载拒绝、写入 claim 后校验失败及握手期间暂停/撤权中止，含工作区可见性丧失后的清理）清理未提交 claim 并释放意图、双引擎桥能力关闭、空闲回收、创建中中止、暂停/撤权/移除/停止治理（含无效模型配置）、内部冷恢复与无工具轮边界、重启对账（已提交 vs 悬空/篡改/外来/歧义/存储位置冲突）、`daemon-agent.ts` 默认生产路径以及旧手动 API 与 Autopilot 兼容性；测试夹具解析临时目录真实路径以兼容 macOS。
- **隔离打包 Daemon HTTP E2E：** 基于最新 `dist/cli.js` 在空白临时 `QWEN_HOME`、随机端口、受控回环模型、假 `gh` 与含 `SessionStart` hook/MCP 计数器及诱饵 `QWEN.md`/`.env` 的临时 Git 仓库实测：(a) 默认 `useWorktree: true` 拒绝 `create_session`；(b) `useWorktree: false` + `allowCreate: true` + `strategy: new_per_case` 真实 fork `--inbox-restricted-worker`，写入 `session_source` 与持久回执，绑定新 `sessionId` 回 `pending`，下一轮仅向模型提供 `defer`/`escalate_human`，Hook/MCP 计数均为 `0` 且无额外生成或 `/props` 探测，暂停/停止后 worker 退出且重启不重复创建；(c) `--experimental-paired-engines` 排除 `create_session`，不写入 claim 也不启动 worker；(d) `--max-total-sessions=1` 记录 `not_delivered`，撤销未提交 claim，且重启后保持 `running=0`。
- **后续方向（V2-E）：** 在生产开放 `dispatch_playbook` 或 `resume_session` 之前，设计显式受审的工作区级只读/受限工具白名单契约（或明确的用户授权 worktree 隔离方案），使受限执行线程既满足工具能力需求又维持可验证的最小权限边界。
