# Worker workspace load badge

[English](worker-workspace-load-badge.md) | [简体中文](worker-workspace-load-badge.zh-CN.md)

## Problem

In Local Managed Agent, a workspace can execute on a remote Personal Worker node. The sidebar resource pill describes the local daemon only, so a remote workspace gives no visible signal about how busy its execution host is before a user starts another session.

## Current state

`PersonalWorkerWorkspaceMeta` resolves the node name, node state, and remote path for a workspace. Worker gateway node records may also carry optional capacity fields: `activeSessions`, `maxSessions`, `activeTurns`, and `maxTurns`. The bundled gateway does not report capacity today, while external gateways may. The local daemon load pill is an admission signal for this daemon and is not a worker metric.

## Scope

- Read the optional capacity fields already returned by the Personal Worker catalog.
- Show occupancy on the existing remote workspace badge and its tooltip.
- Do not change the worker protocol, daemon load admission, or compute-node management.
- Do not aggregate multiple workers into one load number.

## Behavior

- With no capacity data or no active work, the badge adds no load indicator.
- Active sessions or turns: the badge tooltip and accessible name add `n/m sessions · n/m turns` for the dimensions the node reports.
- Sessions or turns at their limit: the badge text adds a localized `(Busy)` suffix. Draining, unknown, offline, and revoked state still take precedence.
- The sidebar, header, workspace selector and filter menus render the host and status separately. Long names truncate first. Narrow layouts and the compact selector button use icons for draining, unknown, offline and revoked nodes and retain the localized text for assistive technology. Busy stays visible as text. The selector trigger's accessible name includes the selected host and any status suffix even when the node is idle.
- Sidebar rows with a status keep actions in normal layout flow so they never cover the badge, allow wrapping based on natural content size, and give the workspace label a minimum width. Header badges adapt to the chat header container width rather than the viewport width: compact headers hide the redundant dot/server icons and show non-busy states as icons with assistive text. Narrow row containers also switch inline non-busy statuses to icons. Text spans truncate with ellipsis rather than hard-clipping mid-character. The desktop and touch filters include the status in the accessible option name, and filter search matches the status suffix.
- Polling and reachability freshness:
  - When there are confirmed no bound workspaces (and no pending transient initial `/nodes` or `/workspaces` recovery), the catalog is disabled or unsupported, the initial `/nodes` lookup fails with a permanent 4xx error (401/403, excluding 408/429), or the tab is hidden, the catalog makes no periodic background requests and does not poll on visibility changes.
  - When the initial `/nodes` lookup fails transiently before `/workspaces` has ever been confirmed (so bound workspaces are unknown rather than confirmed empty), the visible page retries boundedly (up to 3 total attempts) and re-probes on return to the foreground; once `/nodes` recovers, it completes the initial `/workspaces` lookup (settling to silent if empty, or to bound watching if workspaces exist).
  - When there are bound workspaces and the gateway supplies capacity limits, the visible page refreshes `/nodes` every 10 seconds and on return to the foreground. Without capacity limits, fast 10-second capacity polling does not run; instead, the visible page refreshes `/nodes` every 30 seconds and on return to the foreground so a bound project does not freeze on a stale online state. Polling skips overlapping in-flight requests and does not reload `/workspaces` once the workspace list has loaded.
  - On a node lookup failure (excluding 404/405/501 unsupported, which cleanly disables worker support), the catalog keeps loaded workspaces, node identity, and capacity limits, clears stale active counts, and marks non-revoked nodes as `UNKNOWN` (`online: false`, `onlineState: 'UNKNOWN'`) while preserving the previous confirmed state as `lastKnownNodeState` in workspace metadata. Badges show a neutral unknown indicator and localized `(Unknown)` status, tooltips show both status unavailability and the last-known state, and target pickers treat `UNKNOWN` nodes as non-selectable instead of encouraging dispatch to a stale online node. Explicitly `REVOKED` nodes remain `REVOKED`. Background poll failures do not raise dialog error banners.
  - Consecutive transient `/nodes` failures stop automatic timer polling after 3 failed attempts. Consecutive transient `/workspaces` failures stop `/workspaces` retries after 3 attempts and stop timer polling only when no workspaces are known yet; a workspace already loaded keeps its `/nodes` reachability poll. Permanent 4xx failures (other than 408/429) stop periodic retries immediately (and when no workspaces have been loaded yet, also stop visibility-triggered retries). Returning the page to visibility or invoking manual `refresh()` probes again with a fresh retry budget when recovery is still eligible. When `/workspaces` reports unsupported, already-loaded workspace metadata is preserved and retry polling stops. Optimistically bound workspaces are merged into `/workspaces` snapshots until a snapshot confirms them (or after 60 seconds), so a stale post-bind snapshot cannot drop the workspace and halt polling.
- Inline badges expose the detail through `title`; header badges expose it through the tooltip and `aria-label`.

## Decisions

- **Badge, not the local load pill.** The pill answers "can this daemon admit another local session"; a worker badge answers "which host runs this workspace and how busy is it". Mixing them would make both ambiguous.
- **Show load only when there is load.** Idle nodes keep the existing compact badge, so adding capacity does not lengthen every remote tooltip. The maximum appears together with the first active session or turn.
- **Visible saturation.** A hover-only warning would be unreachable on touch. Saturation is visible in the badge text; exact counts are progressive detail.
- **No fabricated capacity.** Missing fields are omitted rather than rendered as `0/0`, so a gateway that does not report capacity cannot imply an idle or full node.

## Constraints and risks

- Gateways without capacity data still report reachability. Do not infer occupancy from reachability.
- In both the inline picker and the separate binding dialog, keep the selected worker and directory when a refresh loses the node or fails. Disable probing and creation until the same worker is confirmed again or the user chooses a different target. A manual refresh must never select the local host or a spare worker. Hosts without a supported catalog retain their independent binding flow.
- Capacity fields are trusted only after integer and range checks in the resolver.
- Remote workers may share a node; occupancy is per node, not per workspace.

## Validation

- Unit tests cover idle, active, saturated, draining precedence, all six locales, tooltip text, and the header accessible name.
- A real Chromium harness at 280 px and 360 px confirms a long node name truncates before the busy suffix in light and dark themes.
- Without capacity, verify that the badge refreshes reachability every 30 seconds while visible and shows no occupancy. Remove a node or deny access with each form open. Check manual refresh and keyboard submission, then restore the node and verify the submitted worker ID and directory.
- Check the desktop picker and touch drawer with a long name, and a Russian draining node beside the session phase at 320 and 390 px.
- Change occupancy from full to idle and back without remounting. Verify that hidden tabs, disabled/unsupported catalogs, confirmed-empty catalogs, and initial permanent 4xx failures produce no periodic or visibility requests; gateways without capacity drop from 10-second capacity polling to 30-second reachability checks; transient node lookup failures transition non-revoked nodes to `UNKNOWN` with last-known state instead of freezing on `ONLINE`; and an initial transient `/nodes` failure re-probes boundedly and on visibility return to complete the first `/workspaces` lookup once `/nodes` recovers.

## Acceptance

- A gateway reporting zero active work produces no new badge text or tooltip segment.
- Active work exposes sessions and turns in the tooltip and accessible name.
- A saturated node shows a visible localized busy suffix, unless a stronger node state applies.
- Existing worker workspace identity, path, and navigation behavior remain unchanged.

## Open questions

- Whether to add a direct entry from the badge to the Remote Compute Nodes card.
- Whether the worker heartbeat should report host load ratio and memory/disk in addition to session and turn occupancy.
