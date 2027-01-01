# Mobile Session PR Decision View

[English](2026-12-10-mobile-session-pr-decision-view.md) | [简体中文](2026-12-10-mobile-session-pr-decision-view.zh-CN.md)

**Status:** Implemented (#19820)
**Date:** 2026-12-10

## Problem and current state

A user opens the Daemon Web UI on a phone to inspect the PR produced by a session. The daemon host can reach GitHub quickly, but opening GitHub on the phone is slow. The Web Shell therefore needs to be a self-contained read-only decision view, not merely a link to GitHub.

The existing PR attention snapshot already exposes lifecycle, conflicts, aggregate checks, failing-check names, review decisions, unresolved review threads, comments, head SHA, merge-gate status, and observation timestamps. The shared `SessionDetailsContent` presents the details in both the desktop popover and the mobile `SessionActionSheet`. Three gaps remain:

1. `checks: pending` is only an aggregate flag. A user cannot see which checks are still unfinished, and the detailed list suppresses pending information whenever any check is failing.
2. The short head SHA is shown only for an unacknowledged remote update, so an ordinary snapshot does not make it clear which commit the status describes.
3. Full-detail observation normally follows the five-minute sweep. There is no user-initiated way to refresh one already-bound PR through the daemon; refreshing the Web Shell catalog only rereads the old sidecar.

The current aggregate rule remains useful: any failing check makes the aggregate `failing`, otherwise any unfinished check makes it `pending`. That rule must remain the gate for `ready_to_merge`; it is not, by itself, a complete presentation model.

## Goals

1. Let a phone user answer: what is the main blocker, what can I do next, which checks failed or remain unfinished, which commit does this describe, and how old is the information?
2. Show failing and unfinished checks together in detailed views while keeping the existing aggregate and merge-readiness semantics.
3. Add pending-check names and an exact deduplicated total using the existing GitHub view, without another GitHub API request.
4. Add an explicit daemon-side refresh for one already-bound GitHub PR and publish its successfully committed snapshot through the existing session catalog.
5. Reuse the shared desktop/mobile details component and the existing watch ownership, host allowlist, workspace runtime, sidecar, and cache-invalidation protocols.

## Non-goals

- No rerun, retry, approve, merge, autofix, prompt admission, or other GitHub mutation.
- No embedded CI logs, general GitHub browser, arbitrary repository or URL fetch proxy, or automatic visible-only polling in this slice.
- No change to the default five-minute sweep, GitLab/Aone observation, unread-comment acknowledgement, or PR watch prompt-delivery semantics.
- No second merge-readiness or PR-status decision engine.
- No automatic refresh when the configured session-PR refresh kill switch disables the feature.

## Proposed behavior

### 1. Mobile decision details

Keep the compact badge recognizable, including its current failing-over-pending compact presentation. Put the complete decision information in the shared `SessionDetailsContent` used by desktop and mobile.

- In `variant="sheet"` only, place one primary conclusion between each PR heading and its complete attention-detail list. A small selector chooses among the already described items in this display-priority order: conflict, failing CI, changes requested, unresolved threads, behind, merge blocked, pending CI, review required, ready to merge, approved. It does not recompute any status or merge gate. The desktop popover does not gain an extra primary card, and all secondary items remain visible in both variants.
- A typical pending-only view reads “Checks pending (3)” and names up to five unfinished checks.
- A mixed view reads “CI failing (2)” as the primary conclusion and also shows “Checks pending (3)” with the unfinished-check names. The user can start fixing the failures while the other checks finish.
- Always include the short PR head SHA in the detail metadata whenever `activity.headSha` exists. Reuse the existing remote-head label; the separate “remote commits updated” signal remains acknowledgement-based and is not shown for every snapshot.
- Keep `observedAt` beside the head metadata. This is snapshot freshness, not a claim that CI is running at render time. Existing comment freshness remains separate.
- Opening GitHub remains an optional full-details fallback, never a prerequisite for the basic decision.

### 2. Pending-check observation

Extend the existing read-only activity contract with:

- `pendingChecks?: string[]`: bounded display names, using the same sanitization and five-name sidecar/watch cap as failing checks;
- `pendingChecksTotal?: number`: when present, the exact number of distinct latest effective rollup entries that are unfinished, including unnamed entries and entries beyond the display-name cap. It is omitted when it equals the display-name count; consumers use the greater of the two counts, not zero for a missing total.

Generate these fields in `parseGhPrView()` from the same `latestRollupEntries()` result that produces `checks`, `failingChecks`, and `failingChecksTotal`. Do not rescan the raw rollup: doing so would double-count reruns and could let an old attempt masquerade as the current one. Preserve the existing label order, label deduplication, unnamed-total rule, and twenty-name raw-view cap.

Persist pending fields independently of the aggregate `checks` value. Therefore a fresh observation may contain both failing and pending details while `checks` remains `failing`. A later full observation with no pending entries clears both fields. Passing, failing, terminal-PR, legacy-snapshot, and partial/failed-observation behavior otherwise follows the existing failing-check rules.

Propagate the fields through the watch state validator/projection, sidecar activity validation and equality check, catalog projection, ACP types, SDK types and runtime guards, and Web Shell `PrAttentionState`. A pending-only field change must count as an activity change and advance the catalog; an older watch projection must not overwrite a newer sidecar.

The frontend distinguishes two concepts:

- `hasPendingCi` remains the aggregate gate (`activity.checks === 'pending'`) used by merge readiness and compact presentation;
- pending detail visibility uses `hasPendingCi || pendingChecksCount > 0`, so mixed failing-plus-pending snapshots display both rows. Legacy snapshots without counts still display the existing generic pending row.

### 3. Single-bound-PR refresh

Add a workspace-qualified mutation:

`POST /workspaces/:workspace/session/:id/prs/:number/refresh`

The route is selected-runtime scoped and strict-mutation authenticated. It accepts no URL or environment override. It resolves the session and PR from the selected trusted runtime and its current persisted/live binding; a number that is absent or belongs to another binding is not a network target. Unknown, untrusted, draining, removed, replaced-generation, or ambiguous runtimes fail closed and never fall back to the primary runtime.

The route delegates to the existing session-PR refresh coordinator through an app-locals late binding, preserving the pre-listen bundle boundary. The coordinator, not the HTTP handler, performs the observation and publication:

1. Resolve the current watch dependencies and allowed hosts from the selected runtime. A refused host causes no `gh` spawn.
2. Enter the same watch-owner lifecycle as periodic observation. Ownership blocked, coordinator unavailable, or the refresh kill switch produces a retryable unavailable result; there is no direct-`gh` fallback.
3. Coalesce concurrent manual refresh of the same selected runtime/session/PR binding. Serialize it with an in-progress periodic tick; keep other bindings and per-session commit boundaries independent, without adding a multi-PR fan-out.
4. Reuse `observeWorkspacePrBindings()`, its per-PR mutex, canonical host/number checks, and slow-observation rollback guard. Only this PR receives a fresh full-detail view; the global sweep, other bindings, and prompt-transition drain are not triggered.
5. Reuse `watchProjectionForBinding()` and commit only the selected session’s state/activity through `updateSessionPrStates()` inside the existing archive shared lane. Recheck runtime generation and canonical binding before commit.
6. Invalidate active/archived session-list caches and call `markSessionCatalogChanged()` only after a successful sidecar commit. Reread the sidecar and return the committed `DaemonSessionPrInfo`; never label an in-memory or stale view as refreshed.
   A complete terminal observation removes historical open-PR activity through an explicit `null` projection; a lifecycle-only update that omits activity still preserves it.

7. If the view fails or cannot produce a fresh observation, return the existing retryable failure mapping and current `observedAt` without advancing freshness. Explicit manual refresh bypasses periodic failure backoff so recovery is immediate when upstream heals, and clears that PR’s backoff streak upon success. Preserve comment fields only when the comment/thread query was omitted or failed; an authoritative empty comment/thread observation clears prior values even within the same millisecond. Never splice previous CI or pending fields into a new view.
8. Verify the committed binding on readback. An already-closed snapshot with no activity is an idempotent no-op, not a failed commit; it does not invalidate the catalog. After timer disposal, reject new manual refreshes as unavailable without changing the existing tick/drain and graceful `stopWatch()` lifecycle.

The refresh coordinator participates in `stopWatch()`, runtime-generation disposal, and the existing owner-record lifecycle. `QWEN_SESSION_PR_REFRESH_MINUTES=0` remains a feature kill switch for both periodic and manual refresh in this slice; it does not silently start a timer.

### 4. Web Shell refresh interaction

Add `WorkspaceDaemonClient.refreshSessionPr(sessionId, number)` beside the existing workspace-qualified session metadata methods. It calls the new route and validates the returned PR with the SDK runtime guards.

`SessionDetailsContent` accepts a per-PR refresh callback and refresh state. `SessionDetailsTooltip` and `SessionActionSheet` use the same implementation. The shared refresh-action factory wires this callback into all three Web Shell detail entry points — the sidebar (desktop hover popover and mobile action sheet), the chat pane header tooltip, and the sessions overview details popover — using each host’s selected workspace client and catalog controller:

- call `workspaceByCwd(session.workspaceCwd).refreshSessionPr(...)` only for a trusted workspace-bound session whose daemon advertises the dedicated `session_pr_refresh` capability (installed dynamically only when the refresh coordinator is active, independent of `workspace_qualified_rest_core`); standalone rows, untrusted/unregistered workspaces, read-only panes, daemons with PR refresh disabled, and older daemons advertising `workspace_qualified_rest_core` without `session_pr_refresh` do not receive this action;
- disable the clicked PR’s refresh control while its request is in flight and expose an accessible busy label;
- apply the committed PR returned by the daemon immediately in the open detail view while also reconciling that workspace’s session catalog (yielding automatically once catalog state catches up or advances), so a slow or failing catalog re-fetch never leaves the open view stuck on the pre-refresh snapshot;
- keep the sheet/popover open on failure, retain the old snapshot and original timestamp, and surface a concise error through the existing notification pattern.

The browser never receives GitHub credentials and never calls GitHub directly. No automatic retry or background polling is introduced by the button.

## Main integration points

| Layer                   | Existing extension points                                                                                                                                                                                             |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub parsing          | `packages/core/src/utils/github-prs.ts`: `latestRollupEntries()`, `parseGhPrView()`, `rollupEntryLabel()`                                                                                                             |
| Sidecar contract        | `packages/core/src/services/session-pr-service.ts`: activity validation, `sameActivity()`, `toSessionPrInfo()`                                                                                                        |
| Watch observation/store | `packages/cli/src/serve/server/pr-watch-observation.ts`, `pr-watch-store.ts`                                                                                                                                          |
| Refresh coordinator     | `packages/cli/src/serve/server/session-pr-refresh.ts`, `pr-watch-deps.ts`, and the app-locals late binding in `run-qwen-serve.ts`                                                                                     |
| HTTP route              | `packages/cli/src/serve/routes/session-pr-refresh-route.ts` wired from `session.ts` with `resolveWorkspaceRuntimeFromParam()`, trusted-runtime helpers, and strict mutation auth                                      |
| SDK                     | `packages/sdk-typescript/src/daemon/types.ts`, `session-pr.ts`, `DaemonClient.ts`                                                                                                                                     |
| ACP/live catalog        | `packages/acp-bridge/src/bridgeTypes.ts`, `session-control-plane.ts`; activity stays server-derived and is not added to volatile live-state                                                                           |
| Web Shell               | `prAttention.ts`, `SessionPrBadge.tsx`, `pr-attention-messages.ts`, `session-pr-refresh.ts`, `SessionDetailsTooltip.tsx`, `SessionActionSheet.tsx`, `WebShellSidebar.tsx`, `ChatPane.tsx`, `SessionOverviewPanel.tsx` |
| Tests                   | Collocated core/CLI/SDK/Web Shell unit tests and `web-shell.pr-attention-signals.spec.ts` plus focused route/coordinator tests                                                                                        |

## Constraints and failure semantics

- Treat check names and returned URLs as untrusted input; retain existing sanitization and canonical binding checks.
- Preserve regular-file/ownership checks and atomic watch/sidecar writes.
- A stale or failed manual request cannot make an old observation look fresh, regress a head, clear pending fields, or revoke another watcher’s owner record.
- Pending-only changes must invalidate the catalog; no field may be declared but silently dropped by a response builder, equality check, or runtime guard.
- The service remains fail-closed across workspace and host boundaries. There is no legacy-primary fallback.
- Keep pending-check icons static. An in-flight refresh control may indicate request progress, but it does not imply that GitHub checks are advancing in real time.
- Preserve the scoped Web Shell portal root, mobile Sheet scrolling, touch targets, keyboard operation, and aria labels.

## Validation plan

1. Core/watch/sidecar/SDK tests cover re-run deduplication, failing-plus-pending combinations, unnamed entries, name caps, clearing, legacy snapshots, malformed fields, and pending-only equality changes.
2. Route/coordinator tests cover selected-trusted-runtime success, primary-explicit selection, unknown/untrusted/draining/replaced runtimes, unbound or cross-repository numbers, refused hosts, blocked owners, single-flight requests, slow-view rollback, commit-before-invalidation, fresh response timestamps, and the refresh kill switch.
3. Web Shell tests cover primary-detail ordering, simultaneous failing/pending rows, always-present head metadata, long names and omitted counts, busy/error refresh states, mobile Sheet scrolling and keyboard/touch operation, and closed/merged suppression.
4. Run the PR-attention Playwright scenario at desktop and mobile viewports. Capture production-build Chromium and WebKit mobile evidence, including a mixed failing-plus-pending snapshot and a successful manual refresh.
5. Dry-run the isolated rig against the globally installed `qwen` CLI before implementation to record the missing details and absent refresh route. Verify the local `dist/cli.js` afterward with fake bounded `gh` fixtures; no real PR or GitHub mutation is needed.
6. Run focused package tests, `npm run build`, `npm run typecheck`, `npm run bundle`, formatting/lint checks, and a full-diff self-audit.

## Acceptance criteria

- A mixed observation can truthfully show two failed checks and three other unfinished checks without duplicate re-run attempts or changing the aggregate failing result.
- At a phone viewport, the primary conclusion, both check categories, pending names/count, short head SHA, and snapshot age are usable without GitHub and without horizontal page overflow.
- A successful manual refresh changes a fixture from pending to failing, advances `observedAt`, updates only the selected binding, and becomes visible through the ordinary catalog path.
- Failed, stale, refused, unbound, unavailable, or disabled refreshes do not claim success or overwrite newer information, and produce no prompt/autofix/GitHub mutation.
- Existing merge readiness, comment acknowledgement, terminal-PR suppression, watch transition delivery, GitLab/Aone behavior, and default refresh cadence remain unchanged.

## Open questions

No product decision is open for this slice. Automatic visible-only polling, richer running/queued/expected subdivision, CI-log viewing, and remote GitHub actions are deliberately excluded until a separate need is established.
