# Managed Agent Bidirectional Chat-Trajectory Navigation

[English](2026-12-18-managed-trajectory-navigation.md) | [简体中文](2026-12-18-managed-trajectory-navigation.zh-CN.md)

Status: Implemented

## Problem statement

Web Shell already reuses the shared `TrajectoryPanel` for Managed Agent sessions (`ManagedRightPanel` -> `ManagedTrajectoryView`), but bidirectional navigation between chat messages and trajectory rows only worked in Daemon mode:

1. `ManagedTrajectoryView` did not forward a `TrajectoryNavigation` handle to `TrajectoryPanel`, so trajectory detail views offered no "Show in chat" action.
2. `ManagedSessionsPage` did not pass `transcriptRef`, `trajectorySessionId`, or `trajectoryOpenFromChat` into `ChatSurface` / `MessageList`, so Managed chat tool cards and assistant replies rendered no "Show in trajectory" button.
3. Managed chat messages (`managed-session-messages.ts`) lacked `sourceRecordIds` and `segmentId`, stored the synthetic key `${turnId}:${itemId}` in `tool.callId` while keeping the model tool id in `tool.toolCallId`, and `managed-trajectory.ts` did not stamp `_meta.qwenTranscript` on tool frames.
4. Managed server `EventIdentity` assigns all assistant text and reasoning parts within a turn to one `itemId` (`item_<turnId>_assistant`) and distinguishes parts separated by tools using `contentPartId` / `part.partId`. Without carrying `contentPartId` into both chat and trajectory projections, multi-part turns could not uniquely match either direction.

## Goals and non-goals

Goals:

- Enable chat -> trajectory jumps from Managed tool cards and assistant message footers across Unified Web Shell, standalone Managed mode (`qwen serve --managed`), and embedded `ManagedAgentWebShell`.
- Enable trajectory -> chat "Show in chat" jumps for Managed user, assistant, thinking (including compact-mode folded thoughts), and tool rows, including auto-expanding collapsed turns and handling docked fullscreen vs. floating drawer layout restoration.
- Preserve exact occurrence disambiguation for repeated tool call ids across turns and multi-part assistant/thinking bubbles within one turn.
- Prevent keep-alive reactivation races where a hidden Managed trajectory tab refreshes after a new turn completes while simultaneously receiving a chat jump target.
- Keep `managed-host` strictly free of `@qwen-code/sdk/*` daemon value imports and avoid inflating the document export bundle.

Non-goals:

- Per-request token/attempt usage expansion or P4 Trends parity (handled separately).
- Tool input/output payload rendering inside `TrajectoryDetail` (handled separately).
- Server-side schema or OpenAPI changes.

## Design

### 1. Cross-projection identity alignment

- **Authoritative `contentPartId` propagation (`java-managed-agent-event-projector.ts`)**:
  - `projectJavaAgentEvent` forwards top-level `event.contentPartId` into `data.contentPartId` (after spreading `event.data`), so live SSE deltas match `EventIdentity`.
  - `projectJavaAgentItem` forwards `part.partId` into `data.contentPartId` for `output_text` and `reasoning` parts so replayed items match live deltas.
- **Chat message identity (`messageTypes.ts`, `managed-session-messages.ts`, `compactToolGroups.ts`)**:
  - Add optional `segmentId?: string` to `DaemonMessageMeta` and `DaemonToolGroupMessage['thoughts']`.
  - Stamp immutable `sourceRecordIds` from `data.itemId` on `user`, `assistant`, `thinking`, `tool_group`, and each `ACPToolCall`, and stamp `segmentId` from `data.contentPartId` on `assistant` and `thinking` (clearing `segmentId` if two different parts ever merge into one bubble).
  - Preserve `segmentId` when `compactToolGroups` folds `thinking` entries into a `tool_group`.
  - Clone `sourceRecordIds` in `snapshotManagedMessages` so incremental appends never mutate earlier snapshots.
- **Trajectory tool record identity (`managed-trajectory.ts`)**:
  - Stamp `_meta: transcriptIdentity(data)` on `toolFrame` so Managed `ToolCallBlock` rows carry `sourceRecordIds: [itemId]` for occurrence disambiguation.
- **Bidirectional matching (`trajectory-links.ts`, `ToolGroup.tsx`, `MessageItem.tsx`, `AssistantMessage.tsx`)**:
  - Extend `ChatTarget` with optional `segmentId?: string` on the records variant and check segment agreement when both sides supply `segmentId`.
  - `ToolGroup` emits `callId: tool.toolCallId?.trim() || tool.callId` inline (adding no new imports to the document-export closure). The Managed event projector, chat message projector, and trajectory frame builder trim `toolCallId` at their boundaries, and both link matchers compare trimmed ids.
  - `chatTarget` matches tools by `tool.callId === callId || tool.toolCallId === callId`, enforces per-tool `sameOccurrence(tool.sourceRecordIds ?? message.sourceRecordIds, row.block.sourceRecordIds)`, and returns the **chat-side `tool.callId`** so `MessageList.scrollToMessage` reveals and flashes the exact tool row without altering `MessageList`.
- **Repeated tool call ids in the shared reducer (`packages/sdk-protocol/src/ui/transcript.ts`)**:
  - A Managed model may reuse the same provider `toolCallId` across turns, and the reducer previously keyed tool blocks solely by `toolCallId`, collapsing two occurrences into one row.
  - `tool.update` now resolves its target block by `segmentId` (the persisted item id stamped on every Managed tool frame): a mapped block carrying a different non-empty `segmentId` cannot receive the update, so the reducer updates the block with the matching `segmentId` or creates a new block. Daemon tool frames omit `segmentId` (one call's create and result frames legitimately carry different record ids), so they keep the bare call-id mapping unchanged.
  - Turn cancellation walks every retained tool block rather than the call-id map, so all in-flight occurrences settle.

### 2. Navigation hook and right-panel bridge

- Extract shared `locateTrajectoryRowInChat` in `trajectory-navigation.ts` so Daemon and Managed share identical session-guard, layout-restore/drawer-close, `requestAnimationFrame`, and compact folded-thought fallback behavior.
- Add `useManagedTrajectoryNavigation` (`client/trajectory/use-managed-trajectory-navigation.ts`), free of daemon imports, keyed by `${provider.storageKey}\0${sessionId}` for cross-provider isolation:
  - Exposes `trajectorySessionId`, `openFromChat`, and `trajectoryNavigation` only when `sessionId`, `canOpenTrajectory`, and `interactive` hold.
  - Clears pending jumps when the panel closes, `interactive` becomes false, or the `(provider, sessionId)` owner changes.
- Forward `trajectoryNavigation` through `ManagedRightPanel` -> `managedTrajectoryContribution` -> `ManagedTrajectoryView`, where `ManagedTrajectoryView` binds its own `loadPage` into `TrajectoryNavigation` (satisfying `TrajectoryPanel`'s `chat?.loader === loadPage` identity check). Closing an active Trajectory tab also calls `trajectoryNavigation.consume()` inside `ManagedRightPanel.closeTab`, since unmounting the panel body skips the `active` transition cleanup and reopening a Trajectory tab later must not replay an obsolete target.
- In `ManagedSessionsPage`, wire `transcriptRef={messageListRef}`, `trajectorySessionId`, and `trajectoryOpenFromChat` into `ChatSurface`, and pass `trajectoryNavigation` into `ManagedRightPanel`.

### 3. Keep-alive reactivation coordination

- When `ManagedTrajectoryView` transitions `active: false -> true`, it bumps `refreshRevision` synchronously before commit via previous-prop state tracking so `TrajectoryPanel` sees `refreshPending` on the same commit as the arriving `navigation.target`.
- In `TrajectoryPanel`, if `navigation.target` is not found in the currently retained rows while `status === 'loading' || refreshPending`, consumption is deferred until the refresh settles instead of prematurely reporting "not found". If the target is already present in the current rows, or if the panel is viewing an older historical page (`windowMode !== 'latest'`), no wait occurs.
- When `ManagedTrajectoryView` transitions `active: true -> false`, any unspent jump for the current session is consumed immediately so returning to the tab later never replays a stale jump.

## Constraints and risks

- **Zero-daemon boundary**: Verified via `client/chat-core/boundary.test.ts`; `use-managed-trajectory-navigation.ts` and `trajectory-navigation.ts` contain zero daemon value imports.
- **Document export bundle budget**: `ToolGroup.tsx`, `MessageItem.tsx`, and `AssistantMessage.tsx` introduce no new runtime imports; `TrajectoryLink` remains stubbed by `TrajectoryLink.transcript-stub.tsx`.
- **File-size ratchet**: Navigation state lives in `use-managed-trajectory-navigation.ts`, keeping net additions in `ManagedSessionsPage.tsx` well below the 80-line yellow threshold.
- **Known scope boundary**: Clicking a running tool before its turn settles or locating a historical row outside the currently loaded chat/trajectory window still displays the existing honest "cannot uniquely locate" notice, matching Daemon behavior.

## Validation plan and acceptance criteria

- Unit tests (`trajectory-links.test.ts`, `java-managed-agent-event-projector.test.ts`, `compactToolGroups.test.ts`, `ToolGroup.trajectory-link.test.tsx`, `sdk-typescript/test/unit/transcript-repeated-tool-calls.test.ts`): Managed `toolCallId` -> chat `callId` mapping, whitespace-padded id matching, cross-turn duplicate `callId` disambiguation, same-item multi-part `segmentId` disambiguation (including folded thoughts), live/replay `contentPartId` parity, reducer separation of repeated call ids by `segmentId` (and union of Daemon call/result records), cancellation of every in-flight occurrence, and the summary-only trajectory link target.
- Integration & DOM tests (`use-managed-trajectory-navigation.test.tsx`, `projectTrajectoryWindow.test.ts`, `ManagedTrajectoryView.test.tsx`, `ManagedRightPanel.test.tsx`): hook gating/cleanup, docked vs. drawer locate, folded thought retry, keep-alive reactivation refresh race, Tab-close cancellation of an unspent jump, repeated call ids projected to distinct rows and links, and end-to-end `ManagedSessionsPage` -> `ManagedRightPanel` -> `ManagedTrajectoryView` -> `MessageList` bidirectional jumps including auto-expanding collapsed turns.
- Regression checks: `ManagedSessionsPage.test.tsx`, `ManagedRightPanel.test.tsx`, `TrajectoryPanel.test.tsx`, `AppTrajectoryLocate.test.tsx`, `boundary.test.ts`, `ts-file-size-ratchet.mjs`, `web-shell` build/typecheck/managed-host build, `web-templates` export budget build, and lint/format checks all pass.
