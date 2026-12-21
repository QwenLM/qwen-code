# Daemon Status Issue Navigation, Update Status Row, and Metrics Chart Grouping

[English](daemon-status-issue-nav-and-metrics-filter.md) | [简体中文](daemon-status-issue-nav-and-metrics-filter.zh-CN.md)

- **Status**: Implemented
- **Date**: 2026-12-17
- **Scope**: `packages/web-shell` (Daemon Status dialog UI, accessible section anchors, diagnostics session filter, metrics chart groups, overview update status row, i18n catalogs)

## Problem Statement

The Daemon Status dialog reports backend issues as raw English rollup rows with no path to the screen that can resolve them. Operators reading an error such as a pending permission warning, degraded logging, workspace preflight failure, connection capacity pressure, or ACP channel outage must manually guess which tab and card to inspect.

Three adjacent gaps make triage slower, especially on mobile:

1. Issue rows are read-only diagnostics text; only channel worker issues carry an action, and every other code is a dead end.
2. The Overview "Daemon" card shows the running version but not whether an update is available, already staged, or unsupported, even though the workspace client already exposes the update status API.
3. The Metrics tab renders all 12 synchronized charts at once. On a narrow viewport or during an incident, finding memory, latency, or connection charts requires scrolling through unrelated charts.

## Goals

1. Turn every actionable backend issue code into a precise in-app navigation target with a localized, compact action button while preserving the original issue message for grep/export.
2. Add a one-shot update status row to the Overview Daemon card that reports up-to-date, available, preparing, ready, restarting, manual, and unsupported states without adding background polling.
3. Add a lightweight, mutually exclusive chart grouping filter (All, Latency & overload, Resources & memory, Connections & throughput) to Metrics while keeping the shared crosshair, touch pin, and aligned timestamps intact.
4. Keep all new UI copy in all five locale catalogs and keep the transcript build stubbed.

## Non-Goals (Scope Boundaries)

To avoid overlapping concurrent Daemon Status work:

- Do not modify `/daemon/status` backend routes or protocol types.
- Do not touch disk cleanup, logs/startup card internals, SSE admission copy, workspace diagnostics selectors, or multi-workspace diagnostics routing.
- Do not change `SvgLineChart` uncontrolled behavior or `UsageDashboardTab`.
- Do not add a new polling loop for update status; the sidebar `UpdateControl` remains the single restart entry point.

## Proposed Solution

### 1. Issue Navigation Map and Section Anchors

- Add a pure mapping module that maps known issue codes to a target tab, a stable `data-daemon-section` anchor, an optional diagnostics session filter, and an optional metrics group, plus a localized action label key.
  - `pending_permissions` → Diagnostics tab, Sessions card, filter `pending_permissions`.
  - `session_capacity_high` / `total_session_capacity_high` → Diagnostics tab, Sessions card, filter `all`.
  - `daemon_log_degraded` → Diagnostics tab, Logs & startup card.
  - `preflight_error` / `mcp_budget_exhausted` / `mcp_budget_warning` / `workspace_status_unavailable` → Diagnostics tab, Workspace diagnostics card.
  - `connection_capacity_high` / `rate_limit_hits` → Metrics tab, `connections` group.
  - `system_overloaded` → Metrics tab, `latency` group.
  - `daemon_memory_pressure` / `daemon_host_memory_high` / `daemon_host_memory_critical` → Overview tab, Memory card.
  - `acp_channel_down` / `acp_channel_quarantined` / `native_scanner_unavailable` / `daemon_runtime_failed` / `daemon_runtime_starting` → Overview tab, Runtime card.
  - Channel worker codes (`channel_worker_exited`, `channel_worker_partial_connect`, `channel_restore_failed`) remain mapped to the existing `ChannelRecoveryAction` retry button and have no navigation button.
  - Unknown codes render no action, keeping forward compatibility with newer daemons.
- Extend the shared card primitive with an optional section anchor attribute and place anchors on the Runtime, Memory, Logs & startup, Sessions, Workspace diagnostics, and Metrics surfaces.
- Add the `pending_permissions` diagnostics session filter (`pendingPermissionCount > 0`) with counts and a localized chip label. `DiagnosticsSessionControls` accepts a keyed external filter request prop so an issue jump can preselect a filter without breaking manual chip clicks.
- When an issue action is clicked, switch tabs, queue any filter/group request, then after the target tab commits locate the anchor and call `scrollIntoView` smoothly. If a diagnostics card is still waiting on the full report, the pending scroll waits for that load to settle before locating the anchor; a confirmed missing anchor drops the pending scroll silently. Once the pending scroll finishes or is dropped, the consumed filter/group request is cleared so a later remount of the panel starts from the user's manual choice instead of replaying the jump.

### 2. Overview Update Status Row

- Add a standalone row component rendered under the Overview Daemon version row. It is enabled only when not in `connectionsOnly` mode and the workspace client exposes `daemonUpdateStatus` and `prepareDaemonUpdate`.
- Query once on mount (using the daemon's cached status) and on explicit "Check now" clicks (passing `refresh=true` to bypass the route cache); never install an interval or background poll, and guard the mount check against StrictMode's effect replay.
- Render localized compact states: checking, up-to-date (with version), available (with version; installable states offer "Prepare update"), manual update required, installing/preparing, ready (hint to restart from the sidebar), restarting, unavailable, and check-failed.
- Calling `prepareDaemonUpdate` is guarded against concurrent clicks and stale generation results. A rejected check or unsupported daemon degrades to muted status text instead of escalating into a page-level alert.
- Guard every async completion against unmount and client changes so no state update lands after the component is gone.

### 3. Metrics Chart Grouping

- Add a pure group configuration module with four groups: `all` (12 charts), `latency` (concurrency, event-loop lag, API latency, prompt latency, LLM API latency), `resources` (CPU, memory, token burn), and `connections` (requests, model API health, connections, IPC pipe).
- Render a compact, horizontally scrollable chip bar with per-group chart counts next to the synchronized timeline bar. Chips do not wrap; coarse-pointer targets use a 44px minimum height.
- Filter only the chart cards currently rendered. The underlying bucket timestamps, `series` memoization, shared synced index, tooltip source, and touch-pin timestamp logic remain untouched.
- When switching groups hides the chart that owns the active selection (`sourceId`), clear the selection through the existing `clearSelection` path. When the source chart remains visible, preserve the current hover comparison or touch pin; the group chip bar is inside the outside-tap exemption surface so tapping a chip does not drop a touch pin.

## Design Decisions and Rationale

- Navigation metadata lives in a pure module so tests can pin every code-to-target mapping without mounting the dialog.
- Anchors are attributes on the existing card DOM rather than new wrapper elements, avoiding grid/layout changes and preserving focus and scroll behavior.
- External session-filter and metrics-group requests use a monotonically increasing `key`, so initial mount applies the requested value and later requests apply once without fighting manual user interaction.
- The update row only prepares or checks; restarting remains in the sidebar control where unreachable-daemon and timeout handling already live.
- Group filtering clears hidden selections rather than keeping an invisible source, preventing a stuck "Comparing" bar or dangling tooltip after the source chart unmounts.

## Constraints and Risks

- All strings added to the daemon status and daemon ops catalogs must exist in English, Simplified Chinese, Traditional Chinese, Russian, and Arabic, with zh-TW free of Simplified-only glyphs.
- The transcript bundle must remain insulated because the catalog modules are already replaced by their empty stubs in `TRANSCRIPT_STUBS`.
- Older daemons that lack the update routes return an error or unavailable status; the row must remain compact and non-blocking.
- No background update polling may be introduced, so a staged update becomes visible after the row remounts or the user clicks check.

## Validation Plan

- Unit tests for the issue navigation map and metrics group partition (exact 12-chart coverage, no duplicates or omissions).
- Component tests for the update status row: one-shot query, no polling, duplicate-click guard, manual and unsupported degradation, and unmount safety.
- Dialog tests for issue jumps (tab, session filter, anchors and scrolling), metrics group chips, chart filtering, selection preservation/clearing, and update row mounting.
- Existing test suites for diagnostics session controls, daemon status contracts, i18n parity, RTL code direction, build, typecheck, Prettier, lint, and test-file size gates.
- Real-browser desktop and 390px mobile screenshots covering issue buttons, update row states, group chips, and synchronized cursors.

## Acceptance Criteria

- Every actionable issue code renders a localized jump button that lands on the correct tab, card, and filter/group, while keeping the raw message and channel recovery actions unchanged.
- The Overview Daemon card displays update state from a single on-demand query and never polls in the background.
- The Metrics tab exposes All/Latency/Resources/Connections chips with counts 12/5/3/4 and renders exactly the matching charts while preserving cursor alignment and clearing only hidden selections.
- All five locales are complete, design docs are reciprocal, tests pass, and the transcript build stays stub-backed.
