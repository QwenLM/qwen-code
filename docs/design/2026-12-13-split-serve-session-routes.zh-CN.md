# 将 `packages/cli/src/serve/routes/session.ts` 按业务域拆分为子路由模块

[English](2026-12-13-split-serve-session-routes.md) | [简体中文](2026-12-13-split-serve-session-routes.zh-CN.md)

## 状态与范围

- 状态：进行中 —— **PR 1**（worktree 所有权操作、worktree handoff、transcript/export 路由、共享辅助底座及路由表等价守卫）已实施；**PR 2–5** 作为后续纯搬运拆分计划推进。
- 日期：2026-12-13
- 基线：`origin/main` `afe17c296f96`（`packages/cli/src/serve/routes/session.ts` 共 14,180 行）。拆分最初基于 `ab4b5d675d7d`，每次同步 main 后均按 main 的内容重新推导。
- 范围：`packages/cli/src/serve/routes/session.ts` 及 `packages/cli/src/serve/routes/session/` 下新建的内部域路由模块。

## 问题背景

`packages/cli/src/serve/routes/session.ts` 是一个 14,180 行的生产模块，远超文件体积守卫的 5,000 行硬上限与 2,000 行软目标。尽管此前已陆续抽出 18 个较小的辅助与子路由文件（按上述基线提交统计 `packages/cli/src/serve/routes/` 下匹配 `session-*.ts` 的非测试文件），核心函数 `registerSessionRoutes()` 仍长达约 13,490 行，在单个函数体内注册了 132 条 Express 路由（含嵌套子注册器）并包裹约 2,000 行闭包辅助函数。

由于大量 daemon 会话功能与修复 PR 都会改动此文件，它会持续膨胀。在本设计启动时生效的静态清单守卫下，上限只降不升，日常 PR 频繁在 `Lint & Static` 撞门禁，被迫反复做零星应急抽离（例如 `#20305` 及随后补导入的 `#20290`）。上游其后已用 diff-scoped 守卫取代该清单（`#20461`），改为按 PR 增量计费；本设计要解决的结构问题不变。

与此同时，`packages/cli/src/serve/server.ts` 自身在声明基线时为 4,961 行，按上述基线统计紧贴 5,000 行硬上限，因此也无法承接这些注册。「不得上移」这条约束记录在 `routes/session.ts` 的注册现场（`registerSessionTitleSuggestionRoutes` 调用上方）；`server.ts` 写的是与之互补的规则——它保持为中间件顺序的装配点。

## 目标与非目标

目标：

- 将 `registerSessionRoutes()` 按业务域拆分为位于 `packages/cli/src/serve/routes/session/` 下的高内聚内部模块，使每个模块的体积稳定控制在 1,500 行以内——低于守卫的 2,000 行软目标，而不只是 5,000 行硬上限。
- 保留 `packages/cli/src/serve/routes/session.ts` 作为薄兼容入口（facade），对外维持完全一致的 `registerSessionRoutes(app, deps)` 签名、返回值（`{ resolveSubagentSessionRuntime }`）及测试导出（`workspaceTranscriptCursorExceedsLimitForTesting`、`serializeWorkspaceTranscriptResponseForTesting`），无需修改 `packages/cli/src/serve/server.ts` 或既有路由集成测试。
- 100% 保持既有行为、HTTP 状态码与错误契约、路由所有权/信任边界校验、中间件（`mutate` / `mutate({ strict: true })`）以及 Express 路由注册顺序不变。
- 采用多批纯搬运（零行为变更）小 PR 渐进落地，降低合并队列冲突面，避免合并并行上游改动时静默丢失补丁。

非目标：

- 修改任何 REST 接口契约、状态码、错误码、所有权策略或响应数据结构。
- 重构 `packages/cli/src/acp-integration/session/Session.ts`（单独规划跟踪）。
- 将子路由注册搬回 `packages/cli/src/serve/server.ts`。

## 设计方案

### 闭包状态归属审计

对 `registerSessionRoutes()` 的 AST 依赖审计表明，全文件仅有 9 组带状态的闭包变量，其中 7 组严格私有于单一业务域，拆出后可直接私有下沉进各自模块：

| 闭包状态                                                                                                | 真实消费方                                                            | 归属方式                                            |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------- |
| `transcriptCursorMasterKey`、`transcriptCursorCodecs`、`transcriptCursorCodecByRuntime`                 | Transcript / tool-calls / turn-index / turn-hooks 路由                | 私有化至 `session/transcript-routes.ts`             |
| `workspaceArtifactCaches` / `artifactCache`                                                             | Artifact Library 路由                                                 | 私有化至后续 `session/artifact-routes.ts`           |
| `skillPreparations`                                                                                     | `POST /session/:id/prompt`                                            | 私有化至后续 `session/prompt-attachment-routes.ts`  |
| `restartRecoveryCache`、`recoveryContinueFailureCache`（二者均由共享 `addAppDrain` 清理）               | `POST /sessions/recovery`、`POST /sessions/recovery/continue`         | 私有化至后续 `session/discovery-recovery-routes.ts` |
| `btwStreams`                                                                                            | BTW 流式路由                                                          | 私有化至后续 `session/turn-control-routes.ts`       |
| `prepareLiveStateCatalogReconcile`（`createLiveStateCatalogReconciler`）                                | 经 `readWorkspaceLiveState` 的 live-state 路由                        | 私有化至后续 `session/discovery-recovery-routes.ts` |
| `requestedSessionIdAdmission`                                                                           | `POST /session`、`/session/:id/branch`、`/sessions/recovery/continue` | 共享依赖                                            |
| `activeBranchSessions`、`inFlightBranchWorkspaces`、`clearBranchSessionEntry`、`rollbackBranchCreation` | `POST /session`（写入/回滚）与 `move`/`delete`（清理）                | 共享分支会话追踪器                                  |

跨业务域的处理器委托仅有一处：`POST /session/:id/worktree-restore` 在恢复完 worktree 快照后委托调用 `restoreSessionHandler('load', fields, worktreeRestoreHandoff)(req, res)`。通过将 `restoreSessionHandler` 显式传入 worktree 所有权路由注册器即可消除循环依赖。

### 目标模块布局

所有抽离出的内部模块统一置于 `packages/cli/src/serve/routes/session/` 目录（遵守 `kebab-case.ts`、ESM `.js` 扩展名导入及 core 子路径直连规则；由 diff-scoped 的 `scripts/ts-file-size-ratchet.mjs` 计分）：

1. **PR 1（本次变更实施）**：
   - `session/shared.ts`：由两个及以上模块共同消费的纯辅助函数（`isValidGitBranchName`、`isSessionNotFoundError`、`sendConversationRuntimeError`）与多模块共享回调类型（`CaptureRuntimeGenerationAssertion`、`ResolveRuntimeForSessionRestore`、`RunOwnerRuntimeActivity`）。
   - `session/worktree-ownership-routes.ts`：`createWorktreeOwnershipTargetResolver` 以及 `POST /session/:id/worktree-reset`、`POST /session/:id/worktree-restore`、`POST /session/:id/worktree-branch`。
   - `session/worktree-handoff-routes.ts`：`POST /session/:id/worktree-handoff` 及其 `HANDOFF_RESTORE_NOTE_*` 常量（直接从 `worktree-ownership-routes.ts` 复用 `createWorktreeOwnershipTargetResolver`）。
   - `session/transcript-routes.ts`：私有 cursor 编解码缓存、`redactSdkSurfaceEvent`、`readDaemonLocalTranscriptPage`、`handleSessionExport`、`workspaceTranscriptCursorExceedsLimit`、嵌套的 `registerAgentTranscriptRoute`，以及 11 条路由（export 3、transcript 2、agent-transcript 1、tool-calls 1、turn-hooks 2、turn-index 2）。它复用 `server/request-helpers.ts` 的共享 `withRequestAbortSignal`，不再自行定义。
   - `packages/cli/src/serve/routes/session-route-table.test.ts`：路由表黄金顺序守卫单测，逐条钉住全部 135 条路由的顺序、handler 数量、`mutate` 模式（`none` / `default` / `strict`）、handler 名字链，以及每个 `mutate` 守卫都是首个 handler。

2. **PR 2（计划中）**：`session/topology-routes.ts`（`move`、`subagents`、`branch`、`side-task`、`fork`、`sub-sessions`、`cd`、`retirements`）与 `session/discovery-recovery-routes.ts`（`sessions`、`sessions/search`、`live-state`、`sessions/recovery`、`recovery/continue`、`session-info`，内置私有 `restartRecoveryCache`、`recoveryContinueFailureCache` 与 `prepareLiveStateCatalogReconcile`）。
3. **PR 3（计划中）**：`session/prompt-attachment-routes.ts`（`attachment-uploads`、`attachments`、`prompt`、`generate`、`heartbeat`、`detach`、`cancel`，内置私有 `skillPreparations`）、`session/artifact-routes.ts`（`artifact-library`、`/session/:id/artifacts/*`，内置私有 `workspaceArtifactCaches`）与 `session/inspection-routes.ts`（`status`、`context`、`context-usage`、`stats`、`supported-commands`、`tasks`、`agents`、`agent-trace`、`saved-workflows`、`lsp`、`mcp-app`、`generated-ui`、`resources`、`hooks`、`sources`、`goal`、`continue`）。
4. **PR 4（计划中）**：`session/organization-batch-routes.ts`（`DELETE /session/:id`、批量 `delete`/`archive`/`unarchive`、`metadata`、`organization`、`session-groups`）与 `session/turn-control-routes.ts`（`model`、`feedback`、`config-option`、`recap`、`mod-row`、内置私有 `btwStreams` 的 `btw`、`mid-turn-messages`、`pending-prompts`、`turns/current`、`turns/:promptId`、`shell`、`message-groups`、`messages/delete`、`rewind`、`approval-mode`、`language`）。
5. **PR 5（计划中）**：抽离共享 runtime/所有权解析器（`session/runtime-resolvers.ts`）与 `session/lifecycle-routes.ts`（`POST /session`、`/load`、`/resume`），使 `routes/session.ts` 归薄至约 150 行入口，远低于守卫软目标。

### 路由所有权与注册顺序不变量

- 每个抽离出的路由继续完全复用 `registerSessionRoutes` 定义的统一所有权与信任边界解析器（`resolveRuntimeForSessionRestore`、`runOwnerRuntimeActivity`、`resolveQualifiedSessionTarget`、`resolveQualifiedSessionRuntime`、`resolveTranscriptSessionRuntime`、`captureRuntimeGenerationAssertion`），严禁引入裸 `workspaceRegistry` 查询或静默回落到 primary runtime。
- 每个子注册器都在 `registerSessionRoutes` 中原内联路由所在的精确位置被调用，原样保持注册顺序（基线时的 132 条路由，加上 main 后续在各自位置新增的路由——当前为 `#20346` 的三条 PR 动作路由，共 135 条；包括顺序敏感对如 `GET /session/:id/turns/current` 先于 `GET /session/:id/turns/:promptId`）。
- 每个子注册器只接收自己实际读取的窄依赖接口，不提前声明无消费方的冗余字段或开关。

## 约束与风险

- **并行合并保真风险**：在 PR 1–5 渐进拆分期间，并行 PR 可能编辑正在搬运的行。每批 PR 严格保持纯搬运（不夹带行为改动）并按内聚业务域切分，可最小化冲突面；解冲突时仍需把 main 的改动移植进对应子模块，并通过 `npm run build && npm run typecheck`、路由表守卫（只钉 handler 名字，不钉实现体）以及将移植块与 main 原文逐字比对来核验。
- **跨模块抽离的类型标注**：将闭包函数移出到独立模块时，隐式推断的参数或返回值类型可能丢失（触发 `TS7022` 或隐式 `any`）。所有抽离函数均显式保留 TypeScript 类型签名，并通过 `npm run build && npm run typecheck` 验证。
- **导入清理不得误删仍在使用的符号**：删除 `routes/session.ts` 搬运段时不得误删剩余路由仍依赖的导入（如 `#20290` 事故）。每次抽离后均执行全仓 `build` 与 `typecheck` 把关。

## 验证计划与验收标准

PR 1 及后续每个拆分 PR 均须满足：

1. `packages/cli/src/serve/routes/session-route-table.test.ts` 通过。它读取 Express router stack（而非包装 `app.<verb>` 调用），因此能观测到全部注册形态，并按顺序钉住 135 条 `(method, path, handlers, mutate, chain)` 元组、每条路由各自独立的终止 handler、每个 `mutate` 守卫均注册在首位，以及两处 `*ForTesting` 导出。守卫位置与守卫存在性分开断言，因为 `withOwnerMutableSession` 这类包装返回的是不调用 `next()` 的两参 handler：守卫被移到其后就永不执行，而前四列保持不变。`chain` 列是该路由上每个 handler 的 `Function.name` 以 `|` 连接（匿名的记为 `<anon>`），因此同元数的中间件替换也会被捕获：两个 owner 作用域返回形状相同的 handler，但在归档协调与 generation 守卫上行为不同，故在构造处分别命名（`ownerMutableHandler`、`ownerReadHandler`），二者互换会改变该行。对匿名内联 handler 改名或替换仍不在其覆盖范围内。fixture 的出处记录在测试文件中：它最初由 `ab4b5d675d7d` 上拆分前的单体推导而来，此后每次同步 main 都按 router stack 重新推导，并只增补 main 在该基线之后新增的路由（当前为 `turn-chapter-title` 加上 `#20346` 的三条 PR 动作路由——`update-branch`、`blocking-reviews`、`reviews/:reviewId/dismiss`——使表达到 135 条）。因此它与拆分前的表一致的是**基线上已存在的那些路由**，而非逐行相等——`turn-chapter-title` 在 `ab4b5d675d7d` 上并不存在。此后一次绿运行证明的是 head == fixture，并不会每次重新推导基线。
2. 既有路由单测套件未经修改直接通过：`packages/cli/src/serve/routes/session-worktree-reset.test.ts`、`packages/cli/src/serve/routes/session-worktree-restore.test.ts`、`packages/cli/src/serve/routes/session-worktree-branch.test.ts`、`packages/cli/src/serve/routes/session-worktree-handoff.test.ts`、`packages/cli/src/serve/routes/session-worktree-custom-root.test.ts`、`packages/cli/src/serve/routes/session-persisted-index-trust.test.ts`、`packages/cli/src/serve/routes/session-pr-refresh-route.test.ts`、`packages/cli/src/serve/routes/session-telemetry.test.ts`、`packages/cli/src/serve/multi-workspace-sessions.test.ts`、`packages/cli/src/serve/server/session-list-worktree-workspace.test.ts` 与 `packages/cli/src/serve/server/telemetry-catalog.test.ts`。
3. 全仓 `npm run build && npm run typecheck` 零报错通过。
4. `node scripts/ts-file-size-ratchet.mjs --base origin/main --head HEAD` 与 `npx vitest run --config ./scripts/tests/vitest.config.ts scripts/tests/ts-file-size-ratchet.test.js` 通过。该守卫已改为 diff-scoped（`#20461` 删除了静态清单），因此计分的是本 PR 自身的增量：会话路由模块缩小，且所有新增模块均低于 1,500 行。必须显式传 base，原因与直觉相反：既不传 `--base` 也没有 `BASE_SHA` 时，守卫根本不求 merge-base——它回退为把工作树与 `HEAD` 取差并加上未跟踪文件，于是干净检出上量到 **0 个文件**并报成功，分支上每个已推送提交都没被检查。传 `--base origin/main` 才会按本分支自己的提交计分。
5. 所有新增与改动文件通过 ESLint 与 Prettier 检查。
