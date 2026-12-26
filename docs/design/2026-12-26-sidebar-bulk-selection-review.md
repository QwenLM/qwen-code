# Web Shell Sidebar Bulk Selection Review

[简体中文](2026-12-26-sidebar-bulk-selection-review.zh-CN.md) | English

## Status

Proposed for the first implementation slice on December 26, 2026.

## Problem statement

Entering sidebar selection mode replaces the normal session row with a minimal checkbox row. The replacement keeps only the session label and tree shape, so users lose the PR badge, PR attention signals, runtime state, worktree/branch context, and other cues needed to decide which sessions to keep, archive, or delete.

The sidebar already has the required session data and rendering primitives. The gap is specific to the selection-mode presentation and the bulk-delete confirmation.

## Goals

- Keep the selection control accessible without removing the session information needed for triage.
- Show the session's runtime status and PR summary in selection mode, including narrow layouts.
- Keep PR links and selection interaction independent; do not nest interactive elements.
- Show a compact per-session review list in the bulk-delete confirmation, including the current session, runtime/worktree risk, and PR summary where available.
- Preserve the existing latest-state deletion recheck and daemon idle guard.

## Scope boundaries

- Do not add a daemon route or change session/PR payloads.
- Do not add PR filtering or a new batch-management page in this slice.
- Do not change deletion eligibility or silently delete sessions that are currently skipped.
- Do not make a bound PR block deletion; surface the association for review instead.

## Current implementation

- `SelectableSessionRow.tsx` renders a full-width checkbox button containing only a check circle, session label, and an empty metadata slot.
- `WebShellSidebar.tsx` returns `SelectableSessionRow` before the normal row builds `deriveSidebarRowStatus`, `SessionPrBadge`, `SessionRowMeta`, and related markers.
- Bulk deletion already re-reads the latest catalog entries and re-applies `canBulkDeleteSession` before executing requests.
- The bulk-delete dialog currently summarizes counts and child/worktree/current-session effects but does not list the selected sessions.

## Proposed solution

### Selection row

Change `SelectableSessionRow` to render a non-button row with:

1. A dedicated checkbox button for selection.
2. The normal session title and tree controls.
3. A compact, non-actionable runtime status presentation derived from `deriveSidebarRowStatus` and `SessionStatusIcon`.
4. The existing `SessionPrBadge` in a compact, accessible form.
5. A short worktree/branch marker and other non-actionable decision cues that fit the existing row layout.

The row itself remains selectable when the user clicks its non-interactive surface, but PR badges and tree controls must stop propagation so they retain their own behavior. The checkbox receives the accessible name and `aria-checked` state.

Selection-mode rendering will pass the same derived status and PR inputs already available in the normal row path rather than duplicating status semantics.

### Bulk-delete review

Add a compact review section to the existing `bulkDeleteCandidate` dialog. It will group:

- sessions currently included in the deletion request;
- selected sessions that are expected to be skipped because they are not currently deletable.

Each row will show the session label, PR badge/summary if present, runtime status, and worktree/current-session cue. The dialog remains bounded and scrollable for larger selections. The existing child-session impact section and confirmation actions remain unchanged.

The review is informational. `confirmBulkDelete` continues to re-read latest state and re-check eligibility immediately before sending requests.

## Design decisions and rationale

- **Reuse existing primitives:** `SessionPrBadge`, `deriveSidebarRowStatus`, and `SessionStatusIcon` already encode product semantics and accessibility labels. A second PR/status vocabulary would drift.
- **Separate interactive elements:** a checkbox button cannot contain an anchor, PR button, or tree toggle. The row must be a container with sibling controls.
- **Compact by default:** selection mode is a batch workflow, not a full session details view. The row exposes enough to classify a session and leaves deep PR details to the existing badge tooltip/details surface.
- **Review before destructive action:** the confirmation dialog should answer “which sessions are affected and why” without changing the existing safety gate.
- **No new backend work:** all information is already present in `DaemonSessionSummary` and the current sidebar catalog.

## Constraints and risks

- Existing mobile row CSS assumes a single row button and may need explicit narrow-layout rules for the new container.
- PR badges are interactive; event propagation must not toggle the session accidentally.
- A live status can change between rendering the review and confirming deletion. The latest-state recheck remains authoritative.
- A selected session can be eligible for pin/archive but not deletion. The review must distinguish selected sessions from sessions that will actually be deleted.

## Validation plan

- Add focused component tests for selection-mode visibility of runtime status, PR badge, worktree context, and accessible checkbox behavior.
- Add bulk-delete tests for included/skipped session review content and preservation of current-session/worktree warnings.
- Run the existing focused Web Shell sidebar test files.
- Run Web Shell typecheck and build; run the sidebar E2E selection test against the local build if the workspace build is available.

## Acceptance criteria

1. Entering selection mode does not hide a bound session PR badge.
2. Running, waiting-for-input, retrying, error, and background-work cues remain discoverable in selection mode.
3. Worktree/branch context remains distinguishable when present.
4. PR and tree controls do not toggle the checkbox accidentally.
5. Bulk-delete confirmation lists the affected session names and relevant PR/runtime/worktree cues.
6. Existing idle-guard, current-session, child-session, and skipped-session behavior remains unchanged.
7. No new backend route or session payload field is required.

## Open questions

- A later slice may add PR-attention filters and select presets. They are intentionally not part of this implementation slice.
