# Daemon Status Sharding & Quarantine Diagnostics

[English](daemon-status-sharding-quarantine-diagnostics.md) | [简体中文](daemon-status-sharding-quarantine-diagnostics.zh-CN.md)

## Status

Implemented in the Web Shell daemon status surface. Read-only diagnostics only.

## Problem

The daemon status payload already exposes ACP channel quarantine records, shard
child counts, ACP mount summaries, admission-in-flight counters, pre-attach
frame buffers, and memory pressure child commitments, but the Web Shell surfaced
only a fraction of them. Operators diagnosing high-concurrency degradation could
not see which workspace channels were quarantined, how ACP children and
connections were distributed across workspace mounts, or whether the pre-attach
buffer was failing its guards. Full workspace diagnostics could also describe
only the primary workspace, with no supported way to inspect another trusted
workspace's MCP, skills, tools, providers, environment, preflight, hooks, and
extensions sections.

## Goals

- Surface existing high-concurrency and isolation fields in the Overview and
  Diagnostics tabs without making older daemon payloads fail.
- Allow `GET /daemon/status?detail=full&workspace=<id|path>` to collect the
  eight workspace diagnostic sections from the selected workspace runtime.
- Keep the Web Shell compatible with older daemons that do not understand the
  `workspace` query parameter or lack the additive payload fields.

## Non-goals

- No write actions such as stopping a workspace runtime.
- No changes to cleanup, disk space, logging/startup, SSE admission copy, or
  metrics charts; those belong to sibling slices.

## Backend design

### Route ownership classification

`GET /daemon/status?detail=full&workspace=<selector>` is **selected-runtime
scoped** for the eight `full.workspace` sections and **process-global** for the
aggregated runtime transport, quarantine, `full.sessions`, and ACP mount
summaries that already describe the daemon as a whole. The default request
without `workspace` stays **legacy-primary scoped** and byte-compatible with
existing behavior.

### Selection and fail-closed semantics

The selector is a workspace id or absolute path resolved against the workspace
registry, excluding internal workspaces. Resolution is fail-closed and never
falls back to the primary runtime:

- `detail` other than `full` with `workspace` present → `400`
  `workspace_requires_full_detail`.
- Empty, whitespace-only, or repeated non-string selector → `400`
  `invalid_workspace`.
- Unknown, removed, or internal workspace → `404` `workspace_not_found`.
- Untrusted workspace → `403` `untrusted_workspace`.
- Non-active workspace (`draining`, `transitioning`, `blocked`, or a retained
  removed entry) → `409` `workspace_not_active` with the entry state; a
  removed workspace no longer present in the registry → `404`
  `workspace_not_found`.
- Active trusted workspace → `200`, with `full.workspaceTarget` describing the
  selected workspace (`id`, `cwd`, optional `displayName`, `primary`).

On success, all eight workspace diagnostic sections read the selected runtime's
workspace service, bridge, `workspaceCwd`, and runtime environment metadata for
hook evaluation. Primary bridge or workspace service calls are not mixed into a
non-primary response. The bootstrap status route has no workspace registry yet,
so a `workspace` selector during the cold window returns `503`
`workspace_runtime_unavailable` with `Retry-After` rather than answering with
primary diagnostics.

### Transport and SDK

The status route carries the optional `workspace` query parameter through
`parseDaemonStatusQuery`. The TypeScript SDK adds `workspace` to
`DaemonStatusRequestOptions`, appends it only for `detail=full`, and adds
`workspaceTarget` plus `runtime.sessions.admissionInFlight` to report types.
Callers that do not select a workspace send no `workspace` parameter, which
remains compatible with older daemons.

## Web Shell design

### Overview

- The runtime card renders a quarantine block when `quarantinedCount > 0` or
  `quarantined` is non-empty, showing each channel's workspace tail with full
  path title, reason, drain deadline, exit-unverified marker, and execution
  engine.
- The runtime card shows admissions in flight when reported and greater than
  zero.
- The memory card shows `committedAcpChildren` when present.
- The limits card shows `maxSessionsPerChild` when present.
- The transport card shows a compact pre-attach buffer summary (used/peak
  frames and bytes) with warning highlighting for non-zero guard failures.

### Diagnostics

- A dedicated ACP mounts and sharding card lists each mount's workspace,
  primary badge, active ACP children, connections, WS streams, and guard
  failures, plus a backlog summary for connections holding buffered frames. When
  `acpMounts` is absent from an older daemon, the card degrades to the
  connection count and any backlog connections.
- When the report lists multiple workspaces, the Workspace Diagnostics card
  renders a workspace selector. The primary workspace is the default and sends
  no `workspace` parameter. Trusted secondary workspaces send
  `detail=full&workspace=<id>`; untrusted workspaces are disabled with a reason.
  The card shows a loading state while switching, the target workspace path, and
  a friendly notice when an older daemon rejects or ignores the parameter. A
  response without a matching `workspaceTarget` is not presented as the selected
  workspace's diagnostics. While a request is in flight, a retained full
  response whose target metadata belongs to a different selection is ignored
  for both the target label and the diagnostics export. If the summary report
  is unavailable, an explicit selection is still requested and is validated
  against the workspace list as soon as one arrives, clearing the selection if
  it became untrusted or gone.

### Diagnostics export

The clipboard export adds quarantine details, admission-in-flight,
committed child count, `maxSessionsPerChild`, pre-attach high-water/guard
failure counters, ACP mount entries, backlog connections, and the selected
workspace target, with workspace identifiers and paths passed through existing
diagnostic redaction.

## Risks and mitigations

- **Cross-workspace data leakage**: target diagnostics are resolved from the
  selected runtime only; tests spy on primary bridge/service methods to prove
  they are not called for a secondary target.
- **Silent primary fallback**: every rejected selector state returns an explicit
  4xx error and the bootstrap route returns 503.
- **Old daemon mismatch**: the primary path sends no new query parameter, and
  the selector detects missing `workspaceTarget` or HTTP 400 to explain that
  per-workspace diagnostics are unsupported.

## Validation

- Backend unit tests cover query parsing, target runtime diagnostics, every
  fail-closed workspace state, bootstrap fail-closed behavior, and default
  compatibility.
- Frontend unit tests cover quarantine details, pre-attach summary, memory and
  limits additions, the ACP mounts card with and without `acpMounts`, workspace
  selector behavior, loading/error/unsupported states, and export additions.
- Locale parity tests cover `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`.
- Browser screenshots cover the desktop and mobile diagnostics surfaces.
