# Experimental Goal Stages

[English](2026-12-23-experimental-goal-stages.md) | [简体中文](2026-12-23-experimental-goal-stages.zh-CN.md)

## Overview

- **Feature toggle**: `experimental.goalStages` (`boolean`, default `false`, `requiresRestart: true`, `category: 'Experimental'`, `showInDialog: true`)
- **Status**: Proposed and implemented behind an opt-in experimental toggle (Phase 1)
- **Scope**: Standalone daemon (`qwen serve`), Core task/goal runtime, TypeScript SDK (`@qwen-code/sdk/daemon`), and Web Shell

This design introduces **Experimental Goal Stages**, a persistent, session-scoped stage tracking and visualization capability for cross-day, multi-stage autonomous long-running tasks. It reuses the existing durable filesystem task store and Web Shell workflow surfaces without relying on deprecated or default-off `todo_write`, while coexisting losslessly with `experimental.sessionWorkflow` and `experimental.agentTeam`.

## Problem Statement

Long-running autonomous Goals in `qwen serve` and the Web Shell frequently span multiple context compactions, browser disconnects, and daemon or container restarts. Today:

1. **Ephemeral progress tracking**: `todo_write` is deprecated/default-off and lives inside the conversation transcript rather than a structured, durable per-session store. After compactions or restarts, stage conclusions, artifact links, and pending human decisions can drift or require full transcript re-reading.
2. **Fragmented long-running UX**: Users monitoring multi-stage Goals in Web Shell need a single place to see coarse stages, inspect per-stage conclusions and clickable deliverables, spot pending human confirmations, and pause, resume, or confirm continuation without breaking the existing `experimental.sessionWorkflow` experience.

## Goals and Opt-In Boundary

### Goals

- Provide durable, session-scoped stage tracking for multi-stage autonomous Goals in standalone `qwen serve` + Web Shell without depending on `todo_write`.
- Preserve stage status, summaries, deliverable references (`artifactIds`), and human confirmation prompts (`pendingAction`) across context compactions and daemon restarts.
- Reuse existing durable task tools (`task_create`, `task_update`, `task_list`) and existing Web Shell workflow surfaces (`SessionWorkflowInspector`, `SessionWorkflowCockpit`) with minimal new abstractions.
- Coexist losslessly with both `experimental.sessionWorkflow` and `experimental.agentTeam`.

### Opt-In Boundary

When `experimental.goalStages` is `false` (the default):

- **Core**: `isGoalStagesEnabled()` returns `false`. Task tools are not registered for non-team sessions, `resolveTaskScope()` falls back to team-only resolution, `getCoreSystemPrompt()` omits Goal Stages guidance, and both `getCoreSystemPrompt()` and `renderGoalContinuationPrompt()` produce byte-for-byte identical output.
- **ACP & CLI**: Goal continuation callers (`Session.ts`, `nonInteractiveCli.ts`, `use-llm-stream.ts`) do not read stage files or pass `goalStages` hints.
- **Serve & SDK**: No stage directories or files are created. The read-only `GET /session/:id/goal-stages` endpoint returns `{ stages: [] }` for a live owned session without stage files and `404` for unknown sessions.
- **Web Shell**: `goalStagesEnabled` is `false`; no goal-stage polling occurs, `GoalStatusStrip` renders identically, and `experimental.sessionWorkflow` remains completely untouched.

## Architecture

```mermaid
flowchart LR
  subgraph Core["Core (packages/core)"]
    TS["resolveTaskScope()"]
    Tools["task_create / task_update / task_list"]
    Disk["~/.qwen/tasks/goal-<sanitizedSessionId>/<id>.json"]
    Prompt["renderGoalContinuationPrompt()"]
    Tools --> TS --> Disk
    Disk -->|"readGoalStages()"| Prompt
  end

  subgraph Serve["Daemon & SDK (packages/serve, packages/sdk-typescript)"]
    Route["GET /session/:id/goal-stages\nPOST /session/:id/goal-stages/ack\n(live-session-owner)"]
    SDK["DaemonClient.sessionGoalStages() / acknowledgeSessionGoalStage()\nDaemonSessionClient.goalStages() / acknowledgeGoalStage()"]
    Disk <-->|"readGoalStages() /\nacknowledgeGoalStagePendingAction()"| Route <--> SDK
  end

  subgraph WebShell["Web Shell (packages/web-shell)"]
    Adapter["goal-stages-adapter.ts\ngoal-stages-timeline.ts"]
    InlineCard["GoalStagesInlineCard\n(GoalStageFlowGraph)"]
    Inspector["SessionWorkflowInspector\n(Overview / Log / Graph / Members)"]
    Cockpit["SessionWorkflowCockpit"]
    Strip["GoalStatusStrip"]
    SDK --> Adapter --> InlineCard
    Adapter --> Inspector
    Adapter --> Cockpit
    InlineCard -->|"Select Stage / Confirm"| Inspector
    Strip -->|"Open Stages"| Inspector
  end
```

### 1. Settings and Feature Gate

- **`packages/settings/src/config/settings-schema-experimental.ts`** (re-exported via `packages/cli/src/config/settingsSchema.ts`): Adds `experimental.goalStages` adjacent to `experimental.sessionWorkflow`:
  - `type`: `'boolean'`
  - `label`: `'Goal Stages Workflow'`
  - `category`: `'Experimental'`
  - `requiresRestart`: `true`
  - `default`: `false`
  - `showInDialog`: `true`
- **Configuration plumbing**:
  - `packages/serve/src/support/config/config.ts` (re-exported via `packages/cli/src/config/config.ts`) forwards `goalStagesEnabled: settings.experimental?.goalStages === true` into `ConfigParameters`, and forces `goalStagesEnabled = false` in restricted modes (`agentHostReadOnly` and `sshWorkspace`).
  - `packages/core/src/config/config.ts` stores `goalStagesEnabled` and exposes `isGoalStagesEnabled(): boolean` (which also returns `false` in `shellExecutionSandbox`).
  - `packages/web-shell/client/settings.ts` maps `'setting:goal-stages'` to `'experimental.goalStages'`, with matching localized labels and descriptions across Web Shell i18n catalogs.

### 2. Durable Session-Scoped Stage Storage and Task Tools

Instead of introducing a parallel storage engine or reviving `todo_write`, Goal Stages reuses the existing durable filesystem task storage under `~/.qwen/tasks/` via `packages/core/src/agents/team/goal-stages.ts`:

- **Storage path**: `~/.qwen/tasks/goal-<sanitizedSessionId>/<id>.json` (`GOAL_STAGES_LIST_PREFIX = 'goal-'`). `getGoalStagesListName(sessionId)` sanitizes the session ID with `sanitizeName(sessionId)`, throws if the sanitized result is empty, and returns `goal-<sanitized>`.
- **Tool registration**: `Config` registers `task_create`, `task_update`, and `task_list` when `this.isAgentTeamEnabled() || (this.isGoalStagesEnabled() && !options?.forSubAgent)`, avoiding duplicate registration when both toggles are enabled. Subagents do not inherit top-level Goal Stage registration unless team mode is active.
- **Scope resolution (`resolveTaskScope(config)`)**:
  1. Checks `resolveActiveTeamName(config.getTeamContext()?.teamName)` first. If an active team exists, returns `{ listName: teamName, kind: 'team' }`. **Team mode always takes precedence.**
  2. Otherwise, if `config.isGoalStagesEnabled?.() === true && !isTeammate()` and `config.getSessionId?.()` sanitizes to a non-empty name, returns `{ listName: getGoalStagesListName(sessionId), kind: 'goal-stages' }`.
  3. Otherwise returns `undefined`, preserving the existing `'No active team. Create a team first.'` error behavior.
- **Permission policy**:
  - In `team` mode, `TaskCreateInvocation.getDefaultPermission()` and `TaskUpdateInvocation.getDefaultPermission()` continue returning `'ask'`, preserving the team prompt-injection boundary where background teammates can auto-claim tasks.
  - In single-session `goal-stages` mode (`resolveTaskScope(this.config)?.kind === 'goal-stages'`), there is no background teammate auto-claiming prompt sink, so default permission is `'allow'` to support uninterrupted autonomous bookkeeping.
- **Creation-time dependencies (`task_create` `blockedBy`)**: `TaskCreateParams` (`packages/core/src/tools/task-create.ts`) accepts an optional `blockedBy?: string[]` parameter so models can link dependent stages in a single call instead of relying on a follow-up `task_update`. Each upstream ID is validated with `assertValidTaskId`, deduplicated, persisted on the created task, and mirrored into `blocks` on existing upstream tasks (while preserving the `'ask'`/`'allow'` permission boundary).
- **Read helpers, bidirectional edge normalization, and durable acknowledgement**:
  - `readGoalStages(sessionId)` returns `[]` when `sanitizeName(sessionId)` is empty or the directory does not exist; otherwise it reads via `listTasks()`, projects each `SwarmTask` through `toGoalStageItem()`, and synthesizes bidirectional `blocks`/`blockedBy` edges across the loaded stage list (deduplicated, order-preserving, valid non-self IDs only) so one-sided persisted links never drop downstream DAG edges.
  - `acknowledgeGoalStagePendingAction(sessionId, options?: AcknowledgeGoalStageOptions)` durably clears `metadata.pendingAction` on disk (`{ metadata: { pendingAction: null } }`) for either a single validated `stageId` (`assertValidTaskId`) or all stages in the session when `stageId` is omitted, guarded by an optional `expectedPendingAction` compare-and-clear check so a newer `pendingAction` is never clobbered, and returns the refreshed `readGoalStages(sessionId)` list.

### 3. Standard Stage Metadata Schema

Stages reuse `SwarmTask.metadata` with three optional, normalized keys extracted by `extractGoalStageMetadata(metadata)`:

| Key             | Type       | Normalization & Semantics                                                                 |
| --------------- | ---------- | ----------------------------------------------------------------------------------------- |
| `summary`       | `string`   | Trimmed non-empty stage conclusion recorded when progressing or completing a stage.       |
| `artifactIds`   | `string[]` | Non-empty artifact IDs produced by this stage, used to link clickable stage deliverables. |
| `pendingAction` | `string`   | Trimmed non-empty human decision or confirmation needed before continuing a blocked Goal. |

`GoalStageItem` exposes standard task fields (`id`, `subject`, `description`, `activeForm?`, `status`, `blocks`, `blockedBy`, `metadata?`) alongside the normalized `summary?`, `artifactIds?`, and `pendingAction?` fields.

### 4. First-Turn System Prompt and Goal Continuation Context Injection

To ensure models decompose multi-stage Goals upfront on turn 1 AND preserve multi-day stage state across context compactions and daemon restarts, Goal Stages provides two strictly opt-in prompt hooks:

- **First-turn system prompt guidance (`packages/core/src/core/prompts.ts`)**:
  - `PromptToolSurface` accepts an optional `goalStagesEnabled?: boolean` flag populated from `Boolean(config.isGoalStagesEnabled?.())` for main sessions only (never subagents).
  - In `getToolGuidanceSection()`, only when `surface?.goalStagesEnabled === true` and `surface?.mainSession !== false`, appends one concise **Goal Stages** bullet right after `taskManagementToolGuidance` instructing the model to decompose multi-stage or long-running Goal work into 3–8 coarse stages upfront via `task_create` (with `blockedBy`), record outcomes via `task_update` (`metadata: { summary, artifactIds }` with exact artifact IDs), and keep a stage `in_progress` with `metadata.pendingAction` before calling `update_goal(status="blocked")`.
  - When `goalStagesEnabled` is omitted or `false`, `getCoreSystemPrompt()` remains byte-for-byte identical to baseline.
- **Goal continuation and recovery context (`packages/core/src/goals/goal-continuation-prompt.ts`)**: `GoalContinuationHints` accepts an optional field:

```ts
goalStages?: {
  enabled: boolean;
  stages: readonly GoalStageItem[];
};
```

Because `GoalContinuationPromptInput` and `GoalContinuationTurn` inherit from `GoalContinuationHints`, all continuation paths share one contract:

- **When `goalStages?.enabled === true`**:
  - When `stages.length > 0`, `renderGoalContinuationPrompt` serializes a compact stage array (`id`, `subject`, `status`, `blockedBy`, `summary`, `artifactIds`, `pendingAction`) into `<goal_stages_data>...</goal_stages_data>` using `escapeJsonTagCharacters(JSON.stringify(...))`, explicitly framed as untrusted task data consistent with `<goal_runtime_data>`.
  - Appends concise standing guidance:
    - **No stages yet (`stages.length === 0`)**: Instructs the model to decompose multi-stage work into 3–8 coarse stages via `task_create` (passing `blockedBy` directly on `task_create` or `addBlockedBy` via `task_update` so the DAG connects cleanly), record `metadata: { summary, artifactIds }` using the exact artifact IDs returned by the `artifact` tool as stages finish, and keep a stage `in_progress` (not `completed`) with `metadata: { pendingAction }` set before calling `update_goal(status="blocked")` when human review or approval is required.
    - **Existing stages (`stages.length > 0`)**: Instructs the model to continue from the current incomplete stage using persisted summaries and artifact IDs, mark completed stages with `task_update` (`status: "completed"`, `metadata: { summary, artifactIds }` with exact artifact IDs), and keep a stage `in_progress` with `metadata.pendingAction` set before blocking on a human decision.
- **When `goalStages` is omitted or `enabled !== true`**: Output is byte-for-byte identical to existing behavior.
- **Complete caller wiring**: All three production callers of `buildGoalContinuationParts` / `renderGoalContinuationTurn` conditionally read `readGoalStages(sessionId)` and attach `goalStages: { enabled: true, stages }` when `config.isGoalStagesEnabled?.()` is true:
  1. `packages/cli/src/acp-integration/session/Session.ts` (`#drainGoalQueueExclusive`)
  2. `packages/cli/src/nonInteractiveCli.ts`
  3. `packages/cli/src/ui/hooks/use-llm-stream.ts`

### 5. Daemon Routes and TypeScript SDK

- **HTTP Read Route**: `GET /session/:id/goal-stages` in `packages/serve/src/routes/session.ts`
  - **Route ownership**: `live-session-owner` scoped, wrapped with `withOwnerReadSession('GET /session/:id/goal-stages', ...)`, matching `GET /session/:id/goal`. Before reading disk via `readGoalStages(sessionId)`, the handler validates live ownership through `runtime.bridge.getSessionSummary(sessionId)` so unknown or unloaded sessions consistently return `404` (including in single-workspace daemons) and never fall back to another runtime.
  - **Telemetry registration**: Registered in `packages/serve/src/server/telemetry.ts` (`legacySessionTelemetryRoutes`) as `{ method: 'GET', path: '/session/:id/goal-stages', attribution: 'handler_resolved', route: 'GET /session/:id/goal-stages' }`.
  - **Response**: HTTP `200` JSON `{ stages: DaemonSessionGoalStage[] }` read from disk via `readGoalStages(sessionId)` (imported from `@qwen-code/qwen-code-core/agents/team/goal-stages.js`), projecting `{ id, subject, description, activeForm?, status, blocks, blockedBy, summary?, artifactIds?, pendingAction? }` and omitting undefined optional properties via a shared `serializeGoalStages()` helper.
- **HTTP Acknowledgement Route**: `POST /session/:id/goal-stages/ack` in `packages/serve/src/routes/session.ts`
  - **Route ownership**: `live-session-owner` mutable route, wrapped with `mutate({ strict: true })` and `withOwnerMutableSession('POST /session/:id/goal-stages/ack', ...)`. Validates the optional JSON body `{ stageId?, pendingAction? }` with a strict Zod schema (returning HTTP `400` `invalid_goal_stage_ack_request` on malformed input), checks live session ownership via `runtime.bridge.getSessionSummary(sessionId)` before mutating disk (returning `404` for unknown/unloaded sessions even in single-workspace daemons), calls `acknowledgeGoalStagePendingAction(sessionId, ...)`, and returns HTTP `200` `{ stages: DaemonSessionGoalStage[] }`.
  - **Telemetry registration**: Registered in `packages/serve/src/server/telemetry.ts` (`legacySessionTelemetryRoutes`) as `{ method: 'POST', path: '/session/:id/goal-stages/ack', attribution: 'handler_resolved', route: 'POST /session/:id/goal-stages/ack' }`.
- **TypeScript SDK (`@qwen-code/sdk/daemon`)**:
  - Exports `DaemonSessionGoalStageStatus`, `DaemonSessionGoalStage`, `DaemonSessionGoalStagesResponse`, and `DaemonSessionGoalStageAckRequest`.
  - Adds `DaemonClient.sessionGoalStages(sessionId: string, clientId?: string): Promise<DaemonSessionGoalStagesResponse>` and `DaemonClient.acknowledgeSessionGoalStage(sessionId: string, request?: DaemonSessionGoalStageAckRequest, clientId?: string): Promise<DaemonSessionGoalStagesResponse>`.
  - Adds `DaemonSessionClient.goalStages(): Promise<DaemonSessionGoalStagesResponse>` and `DaemonSessionClient.acknowledgeGoalStage(request?: DaemonSessionGoalStageAckRequest): Promise<DaemonSessionGoalStagesResponse>`.
- **Backward compatibility**: Web Shell's `sessionActions.getGoalStages()` returns `{ stages: [] }` and `sessionActions.acknowledgeGoalStage()` returns `undefined` gracefully on `404` or unsupported older daemons so upgrading Web Shell never breaks against older daemon builds.

### 6. Web Shell Visualization and Controls

Web Shell renders Goal Stages through a pure adapter and bespoke flow graph (`GoalStageFlowGraph`) while reusing `SessionWorkflowInspector` and `SessionWorkflowCockpit` without altering `experimental.sessionWorkflow` or `PlanExecutionView` when `experimental.goalStages` is disabled:

- **Adapter, Confirmation Lifecycle, and Projection (`goal-stages-adapter.ts`, `session-workflow-model.ts`)**:
  - Synthesizes bidirectional `blocks`/`blockedBy` dependencies across the stage list (deduplicated, valid stage IDs only, no self-loops) so `TodoItem.blockedBy` always retains upstream edges even when persisted JSON only recorded one side.
  - Maps `readonly DaemonSessionGoalStage[]` to `TodoItem[]` (`{ id, content: stage.subject, status: stage.status, blockedBy }`), `ReadonlyMap<string, GoalStageDetail>` (`{ description, summary?, artifactIds, pendingAction? }`), and `pendingActionStageIds`.
  - Surfaces any stage with a non-empty `pendingAction` in `pendingActionStageIds` whenever the overall Goal is not `complete` (`goalStatus !== 'complete'`), even if the model already marked that stage `completed`, so human confirmation prompts are never silently swallowed.
  - Provides pure confirmation lifecycle helpers: `stripAcknowledgedPendingActions()` and `pruneAcknowledgedPendingActions()` enable 0ms optimistic banner/attention dismissal in the exact render frame a user clicks **Confirm & Continue** (while preserving any subsequent distinct `pendingAction`), and `shouldAutoResumeGoalAfterConfirmation({ beforeGoal, afterGoal, stages })` determines whether to safely invoke `runGoalControl('resume')` once the confirmation turn settles (only when `goalId` and `revision` remained unchanged, `afterGoal.status` is still `blocked` or `paused`, at least one stage is incomplete, and no stage carries a new `pendingAction`).
  - Propagates `pendingActionTodoIds` into `buildSessionWorkflowProjection()` (`session-workflow-model.ts`) so `GoalStagesInlineCard`, `SessionWorkflowInspector`, `PlanExecutionView`, and fullscreen `SessionWorkflowCockpit` consistently reflect `attention` status rather than a false green `Completed` state.
  - Provides `matchStageArtifacts()` to resolve `stageDetail.artifactIds` against session `artifacts` by exact `artifact.id`, `artifactDisplayName(artifact)`, `artifact.title`, `artifact.workspacePath` basename, or delimited filename tokens inside titles/display names (trimmed, case-insensitive, deduplicated by `artifact.id`), ensuring clickable deliverables appear even if the model writes a filename or title.
- **Inline Flowchart & Stage Confirmation Card (`GoalStagesInlineCard.tsx`)**:
  - Rendered directly in the main Chat pane (`mainView === 'chat'`) only when `usingGoalStages && goalStages.length > 0`.
  - **Header**: Shows stage progress badge (e.g., `1/2`), Goal status pill (switching to live active/running status when `isTurnRunning` is true), collapse/expand toggle (expanded by default when stages exist), ghost/secondary **Pause / Resume** (hiding **Continue** while a turn is actively running), and **Expand dependency graph** (fullscreen cockpit).
  - **Inline flowchart**: Embeds the bespoke `GoalStageFlowGraph` component (`GoalStageFlowGraph.tsx` + `.module.css`, reusing `layerPlanTodos` for topological layering, curved cubic-bezier SVG connectors with status-coded arrowheads, and matte stage cards with Lucide status icons and artifact pills) inside a bounded architectural dot-grid scrollable container so the horizontal stage DAG, arrows, and node statuses sit front-and-center directly in Chat; clicking a node opens and syncs the right-hand `SessionWorkflowInspector`. `PlanExecutionView` remains untouched for legacy `experimental.sessionWorkflow` and fullscreen `SessionWorkflowCockpit`.
  - **Stage authorization banner**: Whenever an unacknowledged stage has `pendingAction` (while Goal is not `complete`) or an unacknowledged Goal `blocked` state exists (and `!isTurnRunning`), displays a warm-amber editorial banner with `3px` accent rail, the `pendingAction` text (or Goal `lastReason`), clickable stage deliverable chip(s) that open in `ArtifactPanel`, and the primary **Confirm & Continue** button (kept visible even when the flowchart is collapsed).
- **Tabbed Inspector & Precision Mission Telemetry Polish (`SessionWorkflowInspector.tsx`, `goal-stages-timeline.ts`)**:
  - Accepts an optional `goalContext?: SessionWorkflowGoalContext` containing `snapshot`, `busy`, `isTurnRunning`, `blockedBannerAcknowledged`, `hasPendingApproval`, `onPause`, `onResume`, `onConfirmContinue`, `stageDetails`, `stages`, and session `messages`. When `goalContext` is omitted, legacy `experimental.sessionWorkflow` rendering is 100% unchanged.
  - Applies a frameless **AGY Swarm / Precision Mission Telemetry** layout in Goal 4-tab mode (`!canvasMode`): single primary CTA hierarchy (translucent ghost/secondary **Pause / Continue** controls in headers; `var(--primary)` reserved exclusively for **Confirm & Continue** in an inline balanced action footer), hairline `color-mix` borders with subtle top rim sheen, unified warm-amber Spotlight Attention card without nested box-inside-box borders, and an architectural 16px dot-grid DAG backdrop across `.graphTabCanvas`, `GoalStagesInlineCard`, and `SessionWorkflowCockpit`.
  - Renders a slim header (pulsing live status indicator synchronized with `isTurnRunning`, ghost **Pause / Continue** control, and fullscreen graph button) with an underline tab bar (`role="tablist"`):
    - **`Overview` (default)**: Frameless scannable layout with (a) a compact `GOAL` card clamping long objectives with a `Show full` / `Collapse` toggle, (b) a unified pinned `Needs attention` / `Running` spotlight card (surfacing unacknowledged `pendingAction` stages even when marked `completed` while Goal is not `complete`, unacknowledged Goal `blocked`/`paused`/`hasPendingApproval` with clickable deliverable chips and inline **Confirm & Continue**, or the active running stage; never showing a false green `Completed` summary while attention remains), (c) a single-line AGY telemetry progress capsule featuring an 18px SVG circular progress ring, tabular `{completed}/{total}` count, right-aligned micro-dot status readout, and 2px bottom hairline `role="progressbar"` (eliminating duplicate headings), (d) standalone expandable `Stages` cards directly under a bare canvas heading with mini progress bars, status-tinted 22px numbered step badges, `2px` left accent rail selection, rotating chevrons, and an inline detail drawer (`Stage summary`, `2px` amber-railed `Pending action` callout, clickable `Stage deliverables` immediately below summary, clickable `Depends on` / `Unblocks` links, and linked subagents), and (e) a collapsible `Session deliverables` footer. When a Goal exists before any stage is created (`todos.length === 0`), still renders the Goal objective, status, and Pause/Continue controls cleanly.
    - **`Log <count>`**: Editorial searchable chronological event stream built by `buildGoalStageLogEntries()` (`client/components/workflow/goal-stages-timeline.ts`) from session `messages` (`task_create`, `task_update`, `artifact`, `update_goal`, subagent tools) with synthetic stage/deliverable/pendingAction fallback when transcripts are compacted or sparse, displaying `:focus-within` search glow, monospace `#seq · HH:MM` metadata, ringed actor/kind pills, clickable stage/artifact jumps, and a bottom-right sticky glassmorphic `↓ Latest` pill (`backdrop-filter: blur(10px)`).
    - **`Graph`**: Client-side timeline replay built by `buildGoalStageTimelineFrames()` driving an embedded `GoalStageFlowGraph` over the dot-grid canvas (with centered single-node replay framing), paired with a frameless top timeline scrubber (`|<`, `<`, `▶ / ⏸` auto-play, `>`, custom slim range scrubber, pulsing clickable `• Live` jump pill), bottom line-swatch legend, and fullscreen flowchart trigger.
    - **`Members <count>`**: Shown when subagent activity exists, grouped into `WORKING` vs `STANDING BY` with avatar initials, status dot, latest activity, and click-through to `onOpenSubagent`.
- **App wiring, Confirmation Persistence, Cockpit, Status Strip, and Transcript Bundle Isolation**:
  - `App.tsx` reads `goalStagesEnabled` from `workspaceSettings` (`experimental.goalStages`), fetches `sessionActions.getGoalStages()` on connect, reconnect, `goalSnapshot` changes, and completed `task_create`/`task_update` tool calls (guarded by `sessionOwnerGuard` against stale session switches), and renders a stage progress / attention badge on the top-bar `Workflow` button when `usingGoalStages` is active.
  - On **Confirm & Continue** (`handleGoalStageConfirmContinue`), `App.tsx` (1) applies 0ms optimistic local acknowledgment so inline and inspector banners dismiss immediately, (2) persists clearing on disk via `sessionActions.acknowledgeGoalStage(...)`, (3) submits the confirmation prompt while passing `isTurnRunning: streamingState !== 'idle' || sessionHasActivePrompt` and `blockedBannerAcknowledged` into `workflowGoalContext`, and (4) refreshes Goal and stages after `sendPrompt` settles, invoking `runGoalControl('resume')` only if `shouldAutoResumeGoalAfterConfirmation(...)` returns `true` (all fenced by `sessionOwnerGuard`).
  - Computes `usingGoalStages = goalStagesEnabled && (goalStages.length > 0 || Boolean(goalSnapshot?.goal))` and `workflowSurfaceEnabled = sessionWorkflowEnabled || usingGoalStages`. When `usingGoalStages` is `false`, the existing `sessionWorkflowTodos` path is untouched.
  - `GoalStatusStrip.tsx` adds an optional `onOpenStages` button (wired only when `goalStagesEnabled` is true) to jump directly to the Stage Progress inspector.
  - `SessionWorkflowCockpit.tsx` supports an optional `showStepDetails` prop (default `false`; wired to `!artifactPanelOpen` in cockpit view) so narrow viewports still expose selected-stage details.
  - All `workflow.goal.*` i18n strings across all 5 locales live in `client/components/workflow/goal-stages-messages.ts` with a transcript-only stub (`goal-stages-messages.transcript-stub.ts`) aliased in `packages/web-shell/vite.lib.config.ts`, keeping `packages/web-shell/dist/transcript.js` at **0 bytes added**.

### 7. Persistence and Level-B Recovery

Standalone `qwen serve` provides **Level-B recovery** for cross-day Goal Stages sessions:

1. **Browser detach / tab close**: Closing or refreshing Web Shell does not stop the ACP child process; stages and Goal turns continue running and writing to `~/.qwen`. Reconnecting refreshes both `GET /session/:id/goal` and `GET /session/:id/goal-stages`.
2. **Daemon or container restart**: As long as `~/.qwen` (or the configured `QWEN_HOME` / `QWEN_RUNTIME_DIR`) is persisted on disk, the logical session transcript (`goal_state` records), stage files (`~/.qwen/tasks/goal-<sanitizedSessionId>/<id>.json`), and recorded artifacts survive restart.
3. **Session reopen**: Reopening the session in Web Shell restores the Goal snapshot and reads persisted stages from disk via `GET /session/:id/goal-stages`, immediately repopulating the Stage Progress panel. Existing `activateRestoredWork()` resumes Goal continuation, and `#drainGoalQueueExclusive` injects `<goal_stages_data>` so the model continues from the exact unfinished stage with prior conclusions and deliverable IDs intact.

## Design Decisions and Rationale

| Decision                                                           | Rationale                                                                                                                                                       |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reuse `~/.qwen/tasks/` via `task_create`/`update`/`list`           | Avoids a second task store and avoids reviving deprecated/default-off `todo_write`; inherits atomic file persistence and dependency fields.                     |
| Default `'allow'` permission only in `goal-stages` mode            | Single-session stage updates have no background teammate auto-claiming prompt sink; team mode keeps `'ask'` to preserve its security boundary.                  |
| Team mode takes strict precedence in `resolveTaskScope()`          | Prevents dual-enabled (`agentTeam` + `goalStages`) sessions from splitting task state across two directories.                                                   |
| `live-session-owner` scope for `/session/:id/goal-stages` & `/ack` | Matches `GET /session/:id/goal` ownership semantics and enforces explicit live session ownership (`getSessionSummary`) without fallback to the primary runtime. |
| Adapt into `SessionWorkflowInspector` / `Cockpit`                  | Delivers consistent UX with `experimental.sessionWorkflow` while isolating Goal-specific chrome behind optional `goalContext`.                                  |

## Out of Scope / Phase 2

The following items are explicitly deferred beyond Phase 1:

- **External job monitor auto-wake**: Automatically waking dormant sessions from external scheduler/CI/job completion signals without user reconnection.
- **DingTalk push notifications**: Outbound DingTalk notifications when a stage finishes, enters `pendingAction`, or completes the Goal.
- **Managed Agent server parity**: Persisting and serving Goal Stages through `packages/managed-agent-server` (Java/MySQL multi-tenant runtime).

## Risks and Mitigations

- **Prompt injection via persisted task content**: Stage fields injected into `<goal_stages_data>` pass through `escapeJsonTagCharacters()` and are explicitly framed as untrusted data, matching `<goal_runtime_data>`.
- **Regression to `experimental.sessionWorkflow` or `agentTeam`**: Guarded by `experimental.goalStages` (default `false`), team-first precedence in `resolveTaskScope()`, and optional `goalContext` in `SessionWorkflowInspector`.
- **Stale cross-session updates in Web Shell**: Async `getGoalStages()` fetches are fenced by `sessionOwnerGuard` so responses from a previously viewed session cannot overwrite the active session's stages.
- **Version skew between Web Shell and daemon**: `sessionActions.getGoalStages()` treats `404` / unsupported endpoint errors as `{ stages: [] }`.

## Validation Plan and Acceptance Criteria

### Validation Plan

1. **Build and typecheck**: `npm run build && npm run typecheck`.
2. **Core unit tests** (`packages/core`):
   - `goal-stages.test.ts`: list name sanitization, metadata normalization, `readGoalStages` bidirectional `blocks`/`blockedBy` edge synthesis, `acknowledgeGoalStagePendingAction` (single stage, all stages, `expectedPendingAction` mismatch, invalid `stageId`, missing session), and `resolveTaskScope` precedence (`team` > `goal-stages` > `undefined`, teammate guard).
   - `prompts.test.ts`: first-turn **Goal Stages** guidance present when `goalStagesEnabled: true` (main session only) and byte-for-byte identical baseline when omitted or `false`.
   - `task-create.test.ts`, `task-update.test.ts`, `task-list.test.ts`: `goal-stages` scope execution, optional `blockedBy` on `task_create` with reciprocal `blocks` mirroring, `'allow'` permission in `goal-stages` mode vs `'ask'` in `team` mode, unchanged error when disabled.
   - `goal-continuation-prompt.test.ts`: `<goal_stages_data>` serialization/escaping, empty-stage vs populated-stage guidance (including `blockedBy`, keeping blocked stages `in_progress` with `pendingAction`, and exact artifact IDs), byte-for-byte identity when disabled.
   - `tool-surface-budget.test.ts`: default tool surface unaffected when `experimental.goalStages` is `false`.
3. **CLI, Serve & SDK unit tests** (`packages/cli`, `packages/serve`, `packages/sdk-typescript`):
   - `packages/cli`: `settings-docs-sync.test.ts`, `settingsSchema.test.ts`, and `config.test.ts` for `experimental.goalStages` schema/doc alignment and restricted-mode gating.
   - `packages/serve`: `session-goal-stages.test.ts` and `session-route-table.test.ts` for `GET /session/:id/goal-stages` and `POST /session/:id/goal-stages/ack` (empty stages, persisted metadata, single/all ack, `expectedPendingAction` mismatch, invalid payload `400`, telemetry/route registration, and single-/multi-workspace ownership + `404` enforcement).
   - `packages/sdk-typescript`: `DaemonClient.test.ts` and `DaemonSessionClient.test.ts` for `sessionGoalStages()`, `acknowledgeSessionGoalStage()`, `DaemonSessionClient.goalStages()`, and `DaemonSessionClient.acknowledgeGoalStage()`.
4. **Web Shell unit tests** (`packages/web-shell`):
   - `settings.test.ts` and `i18n.test.ts`: settings alias and cross-locale key parity (plus 0-byte `transcript.js` leakage check via `packages/web-templates` build).
   - `goal-stages-adapter.test.ts` (including bidirectional `blocks` synthesis, `completed + pendingAction` surfacing while Goal is not `complete`, ID/title/basename/delimited-filename artifact matching, `stripAcknowledgedPendingActions`, `pruneAcknowledgedPendingActions`, and `shouldAutoResumeGoalAfterConfirmation`), `goal-stages-timeline.test.ts` (`buildGoalStageLogEntries` and `buildGoalStageTimelineFrames`), `session-workflow-model.test.ts` (`pendingActionTodoIds` projection), `GoalStageFlowGraph.test.tsx`, `GoalStagesInlineCard.test.tsx` (including `isTurnRunning` and `blockedBannerAcknowledged`), `SessionWorkflowInspector.test.tsx` (covering `Overview` / `Log` / `Graph` replay / `Members` tabs, live running status sync, and unchanged legacy mode), `SessionWorkflowInspector.css.test.ts`, `SessionWorkflowCockpit.test.tsx`, `SessionWorkflowCockpit.css.test.ts`, `session-workflow-surfaces.test.tsx`, `GoalStatusStrip.test.tsx`.
5. **Standalone `qwen serve` end-to-end verification**:
   - Verify `GET /workspace/settings` reports `experimental.goalStages` (`default: false`, `effective: true` when enabled).
   - Persist stages under `~/.qwen/tasks/goal-<sanitizedSessionId>/` and verify `GET /session/:id/goal-stages` returns `summary`, `artifactIds`, and `pendingAction`, and returns `404` for an unknown session.
   - Restart `qwen serve` against the same persisted state and confirm stages and Goal state remain readable via `GET /session/:id/goal-stages` and `GET /session/:id/goal` after session reload.

### Acceptance Criteria

- With `experimental.goalStages: false`, Core, ACP, Serve, SDK, and Web Shell exhibit zero behavioral or visual regressions.
- With `experimental.goalStages: true`, single-session Goals can create and update durable stages without team creation and without confirmation prompts for stage bookkeeping, while active team sessions retain `'ask'` permission and team storage isolation.
- First-turn main-session system prompts and Goal continuation prompts inject opt-in Goal Stages decomposition guidance and escaped `<goal_stages_data>` across ACP, non-interactive CLI, and interactive CLI callers when enabled, while remaining byte-for-byte identical when disabled.
- `GET /session/:id/goal-stages` and `POST /session/:id/goal-stages/ack` enforce `live-session-owner` scope and support reading and durably clearing stage `pendingAction` via both HTTP and `@qwen-code/sdk/daemon`.
- Web Shell displays an inline main-chat flowchart & authorization card (`GoalStagesInlineCard`) alongside a 4-tab right-hand inspector (`Overview`, searchable `Log`, timeline-replay `Graph`, and `Members`) and fullscreen cockpit with Precision Mission Telemetry polish, 0ms optimistic confirmation dismissal + durable disk ack, live `isTurnRunning` status sync, safe post-confirmation auto-resume, clickable stage-scoped Artifacts, and clean completion state while preserving `experimental.sessionWorkflow` when disabled or inactive.
- Persisted stages and Goal state survive daemon restart and restore cleanly when reopening the session.
