# Web Shell Live Agent Team Panel

[English](2026-12-24-web-shell-agent-team-panel.md) | [简体中文](2026-12-24-web-shell-agent-team-panel.zh-CN.md)

## Problem Statement

When a conversation creates an Agent Team and spawns parallel teammates in Web Shell, users have no dedicated way to drill into that specific team from its creation result without scrolling through raw transcripts or inspecting individual tool calls. Users need a session-scoped right-hand panel that tracks task ownership, progress, blockers, verification status, and member activity live while staying in the conversation.

## Scope Boundaries

### First release (implemented in this change)

- **Conversation entry point**: Completed `team_create` results in Web Shell render an **Open team** button that opens or focuses a session-scoped right-hand panel tab.
- **Overview tab**: Displays team tasks, owners, completion progress, and unresolved blockers. When the runtime exposes separate submission and verification states on tasks, both are shown separately and a worker submission is never treated as a verification pass.
- **Members tab**: Displays the lead and teammates, their live working/idle/terminal state and current activity, and an **Open conversation** action whenever the runtime exposes a member session ID or an openable subagent conversation in the current session.
- **Refresh, reopen, and disconnect resilience**:
  - Repeated clicks on the same team creation result focus the existing tab rather than duplicating tabs.
  - A new team created later with the same name carries a distinct `createdAt` / `toolCallId` identity and never reuses stale state from an earlier team.
  - Closing the panel only closes UI state and never stops or mutates the team.
  - When the daemon connection drops, the panel stays mounted, retains the last loaded view, marks it as stale, and refreshes automatically upon reconnect.

### Out of scope (deferred to follow-up work)

- Shared Board view and replayable interaction graph (waiting for an ordered, user-visible team event stream).
- New orchestration modes or mutating controls from the panel.

## Proposed Solution

### 1. Core team creation identity and live snapshot (`packages/core`)

- `TeamResultDisplay` (`packages/core/src/tools/tools.ts`, `packages/core/src/tools/team-create.ts`) includes optional `createdAt` from the created `TeamFile`, allowing clients to distinguish same-name team recreations even across reloads.
- `TeamManager` (`packages/core/src/agents/team/TeamManager.ts`) tracks per-teammate `currentActivities` on tool call/result events, keeps `member.isActive` synchronized on status transitions, and exposes `getLiveMemberStates()`.
- `packages/core/src/agents/team/team-snapshot.ts` provides shared serialization (`buildTeamSnapshot`, `readSessionTeamSnapshot`, `extractTaskVerificationFields`) used by both ACP and `qwen serve`:
  - Enforces strict session ownership (`leadSessionId === sessionId`) so one session can never read another session's team.
  - Enforces `createdAt` matching when supplied, returning `state: 'replaced'` when the same session created a newer team with the same name and `state: 'ended'` when the team is no longer active.
  - Extracts optional `submissionState` and `verificationState` (plus optional summaries) from `SwarmTask.metadata` without ever inferring a verification pass from submission or task completion.

### 2. ACP status and daemon route (`packages/acp-bridge`, `packages/cli`, `packages/serve`, `packages/sdk-typescript`)

- **ACP status method**: `qwen/status/session/team` (`SERVE_STATUS_EXT_METHODS.sessionTeam`) reads live `TeamManager` state and task files directly from the owning ACP `Session`, plus live lead prompt activity.
- **Daemon route**: `GET /session/:id/team?teamName=<name>&createdAt=<ms>`
  - **Ownership class**: `live-session-owner` (`withOwnerReadSession`). Unknown, unloaded, or cross-workspace sessions fail closed without falling back to the primary runtime.
  - Queries `runtime.bridge.getSessionTeamStatus` when supported, falling back cleanly to `readSessionTeamSnapshot` against persisted team/task files when running against an older ACP child or fallback test bridge.
- **SDK**: `DaemonClient.sessionTeam(sessionId, query, clientId)` and `DaemonSessionClient.team(query)` expose typed `DaemonSessionTeamResponse`.

### 3. Web Shell panel and entry point (`packages/web-shell`)

- `ToolGroup.tsx` surfaces an **Open team** action on completed `team_create` results in interactive mode (excluded from `--mode transcript` static HTML exports) via `TurnOutputOpenRequest` (`kind: 'team'`).
- `ArtifactPanel.tsx` adds a session-scoped `kind: 'team'` tab backed by `AgentTeamPanel.tsx`.
- `App.tsx` keys the tab by `(sessionId, teamName, teamCreatedAt, toolCallId)`, retains mounted `team` tabs across same-session disconnects (so the last view remains visible and marked stale until reconnect), and clears/restores tabs strictly per session.
- All `team.*` copy is localized across all six shipped Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ja`, `ru`, `ar`) behind a transcript build stub (`team-messages.transcript-stub.ts`).

## Design Decisions and Risks

- **Hybrid live ACP + persisted disk read**: Reading live state through `qwen/status/session/team` avoids writing `config.json` on every tool call while still surfacing live working/idle/current-activity state; falling back to persisted files preserves compatibility with older ACP workers and post-restart sessions.
- **Member conversation opening**: Current in-process `TeamManager` teammates do not allocate standalone child `Session` IDs by default. The Members tab opens a `SessionPanel` when `member.sessionId` is present and opens `SubagentDetail` when a matching openable subagent tool call exists in the lead session; where neither exists, it omits the action rather than rendering a dead control.
- **Submission vs. verification separation**: When `submissionState === 'submitted'` is present without an explicit `verificationState`, the UI renders both `Submitted` and `Unverified` badges and excludes the task from the verified count.

## Validation Plan and Acceptance Criteria

- Core unit tests (`packages/core/src/agents/team/team-snapshot.test.ts`, `packages/core/src/tools/team-create.test.ts`) verify live snapshot assembly, `createdAt` emission, session isolation, same-name replacement detection, and separate submission/verification extraction.
- Serve route tests (`packages/serve/src/routes/session-team.test.ts`, `session-route-table.test.ts`) verify live bridge passthrough, disk fallback, session/workspace ownership enforcement, and query validation.
- SDK tests (`packages/sdk-typescript/test/unit/DaemonClient.test.ts`) verify URL encoding and query serialization.
- Web Shell tests (`packages/web-shell/client/components/team/AgentTeamPanel.test.tsx`, `i18n.team.test.ts`) verify the **Open team** entry point, tab deduplication, same-name reset, Overview/Members views, disconnect stale preservation + reconnect refresh, close non-mutation, and 6-locale parity.
