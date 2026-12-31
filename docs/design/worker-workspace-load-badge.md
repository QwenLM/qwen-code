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
- Sessions or turns at their limit: the badge text adds a localized `(Busy)` suffix. Draining, offline, and revoked state still take precedence.
- The sidebar, header, workspace selector and filter menus render the host and status separately. Long names truncate first. Narrow layouts and the compact selector button use icons for draining, offline and revoked nodes and retain the localized text for assistive technology. Busy stays visible as text. The selector trigger's accessible name includes the selected host and any status suffix even when the node is idle.
- Sidebar rows with a status keep actions in normal layout flow so they never cover the badge, allow wrapping based on natural content size, and give the workspace label a minimum width. Header badges adapt to the chat header container width rather than the viewport width: compact headers hide the redundant dot/server icons and show non-busy states as icons with assistive text. Narrow row containers also switch inline non-busy statuses to icons. Text spans truncate with ellipsis rather than hard-clipping mid-character. The desktop and touch filters include the status in the accessible option name, and filter search matches the status suffix.
- When there are bound workspaces (or the initial workspaces lookup failed transiently) and the gateway supplies capacity limits, the visible page refreshes nodes every 10 seconds and on return to the foreground. Polling skips pending requests and does not reload workspace paths once the workspace list has loaded. A transient node failure clears active counts and preserves node identity and limits for retries; background polls do not raise dialog error banners. A failed `/workspaces` lookup retries on background polls only for transient failures (5xx, timeouts, 408, 429, network errors); permanent 4xx responses stop retrying. When `/workspaces` reports unsupported, already-loaded workspace metadata is preserved and retry polling stops. Optimistically bound workspaces are merged into `/workspaces` snapshots until a snapshot confirms them (or after 60 seconds), so a stale post-bind snapshot cannot drop the workspace and halt capacity polling.
- Inline badges expose the detail through `title`; header badges expose it through the tooltip and `aria-label`.

## Decisions

- **Badge, not the local load pill.** The pill answers "can this daemon admit another local session"; a worker badge answers "which host runs this workspace and how busy is it". Mixing them would make both ambiguous.
- **Show load only when there is load.** Idle nodes keep the existing compact badge, so adding capacity does not lengthen every remote tooltip. The maximum appears together with the first active session or turn.
- **Visible saturation.** A hover-only warning would be unreachable on touch. Saturation is visible in the badge text; exact counts are progressive detail.
- **No fabricated capacity.** Missing fields are omitted rather than rendered as `0/0`, so a gateway that does not report capacity cannot imply an idle or full node.

## Constraints and risks

- The bundled worker gateway currently returns no capacity, so this slice is a no-op there until the worker heartbeat or gateway reports it. That follow-up needs a protocol change and is out of scope.
- Capacity fields are trusted only after integer and range checks in the resolver.
- Remote workers may share a node; occupancy is per node, not per workspace.

## Validation

- Unit tests cover idle, active, saturated, draining precedence, all six locales, tooltip text, and the header accessible name.
- A real Chromium harness at 280 px and 360 px confirms a long node name truncates before the busy suffix in light and dark themes.
- Real gateway verification requires a node that reports capacity; otherwise confirm the badge is unchanged.
- Check the desktop picker and touch drawer with a long name, and a Russian draining node beside the session phase at 320 and 390 px.
- Change occupancy from full to idle and back without remounting. Verify that hidden tabs and gateways without capacity produce no periodic requests.

## Acceptance

- A gateway reporting zero active work produces no new badge text or tooltip segment.
- Active work exposes sessions and turns in the tooltip and accessible name.
- A saturated node shows a visible localized busy suffix, unless a stronger node state applies.
- Existing worker workspace identity, path, and navigation behavior remain unchanged.

## Open questions

- Whether to add a direct entry from the badge to the Remote Compute Nodes card.
- Whether the worker heartbeat should report host load ratio and memory/disk in addition to session and turn occupancy.
