# Web Shell Watch and Fix 优化 — Slice 1：智能工作区落点、真无人值守模式与 Daemon 非抢占启动 API

[English](2026-12-15-watch-and-fix-s1-auto-workspace-unattended.md) | [简体中文](2026-12-15-watch-and-fix-s1-auto-workspace-unattended.zh-CN.md)

- **状态：** 已实现（Slice 1）
- **日期：** 2026-12-15
- **范围：** CLI `autofix-pr` 智能工作区解析与无人值守状态、Core `autofix_pr` 工具/授权与内置 `autofix-pr` skill 规则、Daemon 非抢占直启路由

---

## 1. 问题背景

基于线上真实 `qwen serve` Daemon（全部 23 个 OPEN PR 会话）的实测，用户在 Web Shell 点击 **Watch and fix** 时存在三项叠加痛点：

1. **87% 立刻被拒（20 / 23 个 OPEN PR 会话）：** 点击 **Watch and fix** 会固定注入 `/autofix-pr <prUrl> --in-place --watch`。只要会话位于主检出（`main` 或其他分支）、工作树存在未提交改动、缺少 upstream 追踪分支、或在 linked worktree 中处于 `detached HEAD`，`autofix-pr prepare --in-place` 就会直接拒止。
2. **就地监听无法真正无人值守：** 即使 `prepare --in-place --watch` 通过，skill 仍强制要求在启动时及每一轮发现问题前弹出 `ask_user_question`（`Fix it` / `Not now`），且 Core 工具层（`inspectConfirmedWatch(..., { forUnattended: true })`）无条件拒绝 `state.inPlace`。哪怕会话已处于 100% `ApprovalMode.YOLO` 且作者具备 push 权限，也无法实现无人值守。
3. **抢占式前端注入导致多 PR 互相取消：** Web Shell 此前依赖 `runTaskManually` 强切界面并共用单个 `pendingBoundRunRef` 注入斜杠命令，连续点击多个 PR 会互相取消并打断当前会话操作。

## 2. 目标与非目标

### 目标

- **智能工作区落点（`--auto-workspace`）：** 安全判定当前会话能否在专属 linked worktree 中就地运行，还是应自动回退到当前会话工作区内的隔离 worktree（`.qwen/tmp/autofix-pr-<n>`），并在 `prepare` 的 JSON 输出中返回结构化决策字段（`resolvedWorkspaceMode`、`workspaceResolutionAction`、`fallbackReason`）。
- **真无人值守模式（`--autonomous`）：** 在严格满足安全前提（`authorCanPush === true` 且处于 `ApprovalMode.YOLO` 或已显式授权）时，允许 `in_place` 与 `worktree` 监听跳过冗余的启动与每轮 `Fix it / Not now` 弹窗，同时坚守全部安全红线。
- **Daemon 非抢占直启 API：** 提供工作区限定路由 `POST /workspaces/:workspace/sessions/:sessionId/autofix-pr/start`（以及 live-session-owner 路由 `POST /sessions/:sessionId/autofix-pr/start`），完成信任边界、generation 时效、会话归属与严格载荷校验，构造规范 `/autofix-pr` 指令并通过 `admitSessionPrompt` 非抢占投递，附带短窗幂等防重复点击。
- **严格切片正交边界：** 不触碰 Slice 2（`snapshot.ts`、`reply.ts`、`push.ts`、`round.ts`）、Slice 3（`autofix-pr-watches.ts`、`pr-watch-*.ts`）与 Slice 4（`packages/web-shell/**`）。

### 非目标

- 修改 Web Shell 前端组件（留待 Slice 4）。
- 改动 `SERVE_CAPABILITY_REGISTRY`（因 `packages/web-shell/client/daemon/chat-capabilities.ts` 对 `ServeFeature` 做了穷举映射，而 Slice 1 严禁触碰 `packages/web-shell/**`），也不将新内部端点提升至 26 条稳定公开集成契约（`daemon-rest-api.openapi.json`）。
- 改动 PR snapshot、reply、push、round 编排逻辑（Slice 2）或 watch 轮询基础设施（Slice 3）。

## 3. 详细设计

### 3.1 智能工作区落点（`workspace-resolution.ts` + `prepare.ts`）

新增独立模块 `packages/cli/src/commands/autofix-pr/workspace-resolution.ts`，在 `autofix-pr prepare` 收到 `--auto-workspace` 时调用。`--auto-workspace` 与 `--in-place` 互斥，与 `--watch` 兼容（落点为 `in_place` 时记录 `inPlaceWatch: true`；落点为 `worktree` 时 worktree 默认即为定时监听模式）。

解析过程在执行任何 git 分支/upstream 变更前，先完成全部只读安全前置检查：

- **允许 `in_place` 的前置条件：**
  1. 当前检出为受信任的 linked worktree（`.git` 是 gitfile，且解析后的 `git-dir` 与 `git-common-dir` 不同，而非主检出），并在任何 `git status` 探测前通过 `untrustedSubmodules(checkout, cloneRoot) === null`。
  2. 在 daemon 会话（`QWEN_CODE_SERVE=1`）中，`process.cwd()` 位于该检出根目录，确保命令通过 daemon shell guard。
  3. watch 目录不存在软链重定向，且 watch 状态文件未被 git 追踪。
  4. 工作树干净（`checkoutHoldsWork(checkout) === false`）。
  5. `pushTarget` 可唯一确定为当前仓库中的一个具名 git remote。

- **Case A — 专属 linked worktree 已在 PR `headRefName` 且工作树干净：**
  - 将 `refs/pull/<n>/head` 拉取到 watch 私有 ref（`paths.headRef`，带 `--no-write-fetch-head`），不触碰 `HEAD` 与 `FETCH_HEAD`。
  - 先确认 `HEAD` 存在（否则回退 `unborn_head`），并验证其等于或为 PR head 的祖先（若有本地未推送提交，回退至 Case C，原因为 `unpushed_local_commits`）。
  - 若 upstream 已指向 `<pushTarget>/<headRefName>`，直接就地运行（`workspaceResolutionAction: 'reused_branch'`）。
  - 若仅缺失 upstream，先拉取 `<pushTarget>` 的 `refs/heads/<headRefName>` 追踪引用（同样带 `--no-write-fetch-head`），再执行 `git branch --set-upstream-to=<pushTarget>/<headRefName> <headRefName>` 后就地运行（`workspaceResolutionAction: 'configured_upstream'`）。
  - 若 upstream 已显式指向其他目标，不覆盖用户配置，回退 Case C（`upstream_mismatch`）。

- **Case B — 专属 linked worktree 处于 `detached HEAD`，工作树干净且 `HEAD` 等于或为 PR head 祖先：**
  - 通过共享 `worktreeCheckouts()` 校验 `headRefName` 未被其他 worktree 检出（列出失败回退 `worktree_list_failed`）。
  - 若本地 `refs/heads/<headRefName>` 已跟踪其他 upstream，与 Case A 一致回退 `upstream_mismatch`。
  - 若本地同名分支的 tip 既不等于也不为 detached `HEAD` 的祖先，拒绝重置（回退 `local_branch_has_unpushed_commits`），确保 `checkout -B` 不会把分支指针往回移动。
  - 拉取 `refs/pull/<n>/head` 到 `paths.headRef`（带 `--no-write-fetch-head`），校验 detached `HEAD` 等于或为 PR head 祖先（分叉则回退 Case C：`detached_head_diverged`）。
  - 校验 PR head 树中无被追踪的 watch 文件，并拉取 `<pushTarget>/<headRefName>` 远端追踪引用（带 `--no-write-fetch-head`）。
  - 执行 `git checkout -B <headRefName>`（在当前 `HEAD` 挂分支名，不丢弃文件）并设置 upstream `<pushTarget>/<headRefName>`，随后就地运行（`workspaceResolutionAction: 'attached_detached_head'`）。

- **Case C — 回退到本会话工作区内的隔离 worktree：**
  - 触发原因覆盖完整的 `AutoWorkspaceFallbackReason` 联合类型：`main_checkout`、`untrusted_worktree`、`daemon_subdirectory`、`symlinked_watch_dir`、`tracked_watch_files`、`unreadable_worktree`、`dirty_worktree`、`upstream_not_resolvable`、`upstream_mismatch`、`upstream_fetch_failed`、`unpushed_local_commits`、`unborn_head`、`detached_head_diverged`、`branch_checked_out_elsewhere`、`local_branch_has_unpushed_commits`、`worktree_list_failed`、`other_branch`、`existing_worktree_watch`。
  - 回退至 `<watchRoot>/.qwen/tmp/autofix-pr-<n>`（分支 `qwen-autofix/pr-<n>`）。绝不触碰用户脏工作树、不切换分支、不新建会话、且路径位于当前会话工作区内以通过 daemon shell guard。

- **可观测性：** `prepare` JSON 输出包含 `resolvedWorkspaceMode: 'in_place' | 'worktree'`；在 `--auto-workspace` 模式下，就地成功时附带 `workspaceResolutionAction`，回退隔离 worktree 时附带 `fallbackReason`。

### 3.2 真无人值守模式（`--autonomous`）

- **持久化状态（`state.ts`）：** 在 `AutofixPrState` 仅新增可选字段 `autonomous?: true`，并在 `stateDefect` 中校验非 `undefined` 值必须严格为 `true`。不改动 `snapshot`、`needsHuman` 与 `maxPushes` 字段。
- **CLI 层执行与守卫（`prepare.ts`、`schedule.ts`、`status.ts`）：**
  - `prepare --autonomous` 采用三态语义：`true` 记录（`--autonomous`）、`false` 清除（`--no-autonomous`）、`undefined` 在恢复既有 watch 时保留已记录值。`--autonomous` 在 `authorCanPush !== true` 时直接报错拒止，不向磁盘写入任何状态。
  - 恢复既有 watch 时，若 GitHub 实查显示 `authorCanPush` 不再为 `true`，则清除历史状态里的 `autonomous: true`（若显式传了 `--autonomous` 则拒止）。
  - `prepare` 在生效时输出 `autonomous: true`。
  - `schedule.ts` 在 `state.autonomous === true && state.authorCanPush === true` 时，在定时 `tick` prompt 中透传 `--autonomous`；serve 侧 `expectedAutofixTask()` 同步镜像该子句。
  - `status.ts` 在 watch 记录有 `autonomous: true` 时透传该可选字段。
- **Core 工具与授权层（`autofix-pr-grants.ts`、`autofix-pr-watch-check.ts`、`autofix-pr.ts`）：**
  - `ConfirmedWatch` 新增 `autonomous?: boolean`，以启动时记录在本会话内存中的授权作为权威依据：恢复 `prepare` 不会仅凭磁盘上的 `autonomous: true` 重新授予自主权，除非本会话此前已授权或本次调用显式传入 `autonomous: true`；始终要求 `authorCanPush === true`。
  - `autofix_pr` 工具在 `prepare` 上新增 `auto_workspace?: boolean` 与三态 `autonomous?: boolean`（映射为 `--auto-workspace`、`--autonomous` 或 `--no-autonomous`），禁止 `auto_workspace` 与 `in_place` 同传，并允许 `watch` 搭配 `in_place` 或 `auto_workspace`。
  - `inspectConfirmedWatch(..., { forUnattended: true })` 校验 `state.autonomous === Boolean(prepared.autonomous)`，并在 `state.autonomous && prepared.autonomous && prepared.authorCanPush` 时允许 `state.inPlace` 无人值守执行；未开启 `--autonomous` 的普通 `--in-place` 监听仍维持原有硬拒；普通（有人值守）helper 检查不会把磁盘 `autonomous` 标志不一致当成无人值守授权。
  - 无人值守授权携带其 PR，且仅在本会话没有其他已确认 watch 共享同一 worktree 时生效（`worktreeSharedWithOtherWatch`），避免同一检出中第二个 in-place watch 继承另一 PR 的授权。
  - `unattended` 在包括 `ApprovalMode.YOLO` 在内的任何审批模式下均禁止外部不可 push 作者（`authorCanPush !== true`）。
  - `annotateStatus` 与 `annotateRoundBegin` 基于内存可信 `ConfirmedWatch` 透出 `autonomous`。
- **内置 Skill（`SKILL.md`）：**
  - 在 `Arguments`、`Start` 与 `In-place` 章节补充 `--auto-workspace`、`--autonomous` 与 `--audit-on-start` 规则。
  - 当由 `--autonomous` 启动且 `prepare` 确认 `authorCanPush: true` 与 `autonomous: true`，且处于 `YOLO` 或已显式授权时，跳过冗余的启动与每轮 `Fix it / Not now` `ask_user_question`，直接执行修复、审计与本地真实验证闭环；就地模式仍在前台执行，绝不执行 `sync --discard`。

### 3.3 Daemon 非抢占直启路由（`autofix-pr-session-start.ts`）

新增 `packages/cli/src/serve/routes/autofix-pr-session-start.ts`，并在 `packages/cli/src/serve/server.ts` 做最小挂载。

- **路由与 Ownership 分类：**
  - `POST /workspaces/:workspace/sessions/:sessionId/autofix-pr/start` — **`selected-runtime`** 作用域。通过 `resolveWorkspaceRuntimeFromParamAsync` 解析目标 `:workspace`，执行 `requireTrustedWorkspaceRuntime`，通过 `workspaceRegistry.resolveLiveSessionOwner` 验证会话归属（跨工作区冲突返 409，歧义返 500 `ambiguous_session_owner`，在选定 runtime 不存在返 404，runtime 不可用返 503 —— 严禁回退到 primary runtime）。
  - `POST /sessions/:sessionId/autofix-pr/start` — **`live-session-owner`** 作用域。在不允许持久化 primary 回退（`allowPersistedPrimaryFallback: false`）下解析活跃会话所属 runtime，校验 `requireTrustedWorkspaceRuntime`，并以 `400 unsupported_action` 拒绝 standalone/internal 会话。
- **严格请求体校验（`zod` `.strict()`）：**
  - `{ prUrl: string, prNumber?: number, mode?: 'auto' | 'in_place' | 'worktree', autonomous?: boolean, auditOnStart?: boolean, instructions?: string }`
  - `prUrl` 必须为合法的 `http:`/`https:` PR URL（`/<owner>/<repo>/pull/<number>`），禁止含凭据、空白或控制字符；若同时提供 `prNumber`，必须与 URL 中的编号一致。
  - `instructions` 去除格式/控制字符、折叠为单行并限制在 `MAX_INSTRUCTIONS_CHARS`（当前为 2000，与 CLI state 校验共享常量）以内。
- **规范命令构造：**
  - `/autofix-pr <canonicalPrUrl>` + 模式标志（`auto` → `--auto-workspace --watch`，`in_place` → `--in-place --watch`，`worktree` → `--watch`）+ 可选 `--autonomous` + 可选 `--audit-on-start` + 可选 `-- <sanitizedInstructions>`。
- **Generation 时效、非抢占受理与幂等去重：**
  - 通过 `archiveCoordinator.runSharedMany([sessionId], ...)` 加共享锁，在调用 `admitSessionPrompt` 前同步执行 `captureRuntimeGenerationAssertion`（无 `await` 间隔）。
  - 支持显式 `Idempotency-Key` 请求头（与 `workspaceId + sessionId + canonicalCommand` 指纹一并 SHA-256 哈希并重新加前缀，保持在 `PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH` 预算内，使同一 key 用于不同 PR 时不会命中原入队回执），否则使用有界内存滑动窗口去重表（默认 10 秒，按 `workspaceId + sessionId + canonicalCommand` 为键）协同 `admitSessionPrompt` 的原子同步收据；若入队前抛错则立即回滚滑动窗口条目。
  - 返回 HTTP `200`：
    ```json
    {
      "ok": true,
      "sessionId": "<sessionId>",
      "prUrl": "<canonicalPrUrl>",
      "prNumber": 42,
      "command": "/autofix-pr https://github.com/owner/repo/pull/42 --auto-workspace --watch --autonomous",
      "admitted": true,
      "promptId": "<uuid>",
      "deduplicated": true
    }
    ```
    （首次受理不带 `deduplicated`，命中幂等去重时返回 `deduplicated: true`。）

## 4. 安全与红线不变量

1. **外部不可 push 作者（`authorCanPush !== true`）一律禁止 `autonomous` / `unattended`：** 在 CLI `prepare.ts`、恢复状态、定时 `schedule.ts`、Core `autofix-pr-watch-check.ts`、`autofix-pr.ts`（含 `ApprovalMode.YOLO`）与 `SKILL.md` 六处独立强制校验。
2. **永不 force-push、永不自动 merge PR、永不丢弃用户共享脏工作树改动：** `--auto-workspace` 与 `--autonomous` 均不放松任何推送/合并守卫，脏工作树始终回退到隔离 worktree。
3. **防磁盘状态篡改提权：** `inspectConfirmedWatch(..., { forUnattended: true })` 要求磁盘 `state.autonomous` 与准备 watch 时记录的会话内存授权（`prepared.autonomous`）严格一致，且 `recordPrepared` 不允许恢复 `prepare` 在没有既有会话授权或显式 `autonomous: true` 调用的情况下把磁盘 `autonomous: true` 提升为该授权。不受信任的 PR 代码因此无法通过修改 state 文件把有人值守 watch 提权为无人值守。
4. **工作区严格隔离：** workspace 限定路由全程驻留在解析出的可信 runtime 内，遇到未知、未信任、歧义、跨工作区冲突、bootstrapping、draining 或 removed 状态时严格按契约报错，绝不回退到 primary runtime。

## 5. 验证计划与验收标准

- **单元测试：**
  - `workspace-resolution.test.ts`：覆盖 Case A（复用分支、自动设 upstream、upstream 不匹配、本地未推送提交）、Case B（detached HEAD 在 PR head 或其祖先、分支被其他 worktree 占用、detached HEAD 分叉、本地同名分支含未推送提交）、Case C（主检出、脏工作树、其他分支、跨仓 URL 目标、daemon 子目录）以及带真实本地 bare remote 与 fake `gh` 的 `prepare --auto-workspace --autonomous` 端到端单测。
  - `autofix-pr-autonomous.test.ts`：覆盖 `auto_workspace` / `autonomous` 参数校验与 argv 透传、`in_place` + `autonomous` 放行 unattended、防磁盘状态提权、以及默认与 `YOLO` 模式下均拒绝外部作者。
  - `SKILL.test.ts`：验证 `--auto-workspace`、`--autonomous` 与 `--audit-on-start` 规则并保留全部既有契约。
  - `autofix-pr-session-start.test.ts`：覆盖 zod strict 校验、URL/PR 编号不匹配、workspace 信任边界、generation 关闭、跨工作区冲突/歧义/404 绝不回退 primary、standalone 拒止、滑动窗口与 header 幂等去重、多 PR 并发非抢占入队与队列满处理。
- **本地真实环境验证：**
  - 使用真实临时 git 仓库与 linked worktree（模拟 clean PR 分支缺 upstream / detached HEAD / dirty main checkout），实跑编译后的 `dist` `qwen autofix-pr prepare --auto-workspace --autonomous`，对照改前（`--in-place` 3/3 拒止）与改后（3/3 成功落点）。
  - 隔离启动真实 `qwen serve` Daemon，并发调用 `POST /workspaces/:workspace/sessions/:sessionId/autofix-pr/start`（含短时双击去重与未信任工作区拒止），验证非抢占 HTTP 200 受理与幂等语义。
- **仓库门禁：** `npm run build`、`npm run typecheck`、变更文件 ESLint 与 Prettier、TS 文件体积棘轮检查及全部受影响单测均通过。
