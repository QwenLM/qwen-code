# Local runtime resources

[English](local-runtime-resources.md) | [简体中文](local-runtime-resources.zh-CN.md)

Status: implemented on the feature branch; not merged.

## Problem and scope

The local Managed runtime previously exposed only eight process samples in the
service status panel. They could not be matched to workspaces or Sessions and
could not be reclaimed from the UI. Local Runtime Workers are long-lived local
processes; personal Workers and remote compute nodes are separate concepts and
keep their own pairing controls.

This change adds runtime inventory and safe on-demand release. It does not add
automatic idle eviction, a resident Worker cap, or a new permanent navigation
item. Workspace-isolated shared bindings and unsupported providers remain
read-only.

## Design

### Inventory and ownership

`GET /managed/local/resources` is authenticated on the front door and forwards
to the loopback internal service with the Harness bearer token. The server
returns all bindings in the local installation, with `id`, workspace identity,
public Sessions, lifecycle state (`idle`, `busy`, `unknown`, `retired`), last
activity and, for verified local process bindings, PID. Session titles include a
fallback through the Session isolation key when the Runtime Session row has not
been created yet.

The broker uses the local provisioner's existing registration store for both
inventory and release. It verifies the exact request and handle each time.
Unverified bindings have no PID. Owner-only Sessions must match the local
actor, which a shared fixture checks against the Serve launcher and both SQL
predicates. The response never exposes private provision handles.

The UI paginates and sorts on the client, aggregates memory by unique PID,
marks shared processes, hides retired entries by default and
supports search, workspace grouping, Session links and a degraded read-only view
for older services. It follows the existing Web Shell responsive and six-locale
conventions.

### Release fence and reconstruction

Local `idle` entries offer release and may join bulk batches. External-workspace
(`external: true`) items whose broker binding passes `isIdleBinding` carry
`state: 'unknown'`, `canReleaseExternal: true` and no `pid`/`rssBytes`; the panel
labels them with `resources.remoteIdle` (`Idle (remote)` in all six catalogs) so
they read as idle while remaining visibly distinct from local rows matched by
`Release all matching idle`. Non-idle external items without `canReleaseExternal`
render read-only as `Unknown` with no release action and are never added to
workspace or bulk batches. Releasing an external row opens its own
`resources.remoteRelease` preview without an RSS estimate. On confirm, the client
sends a single-element `ids: ["external/<binding>:<generation>"]` request (the
server rejects any multi-id batch containing an `external/` id with 400), and
displays outcome lines from the target's own `item.id` without the `external/`
wire prefix while looking results up by the exact wire id. The Serve front door
accepts 1 to 1,024 distinct binding identities, bounds release bodies to 128 KiB, and returns
structured JSON errors for malformed JSON (400) or oversized bodies (413). The
loopback Java route behind it relies on the authenticated proxy and does not
impose a separate body-size limit. The UI reports completed results and treats
missing outcomes as unknown.

For local entries, server release requires a READY, non-draining Session-isolated
`local-process` binding with a verified local PID and matching lease; external
idle release goes through `RuntimeHarnessLifecycle.releaseIdleBinding`, which
strips the `external/` prefix, re-checks `isIdleBinding` for an external-workspace
binding and rejects non-external targets carrying the prefix. Under the
Session root and binding locks, the database rechecks that the workspace and
Session are active, every existing Session head is OPEN with no pending wake,
and there are no active Turns, unsettled tool executions or terminal holds,
pending operations, queued/claimed messages, staged work or non-released Runtime
Sessions. The binding is atomically marked draining and then stopped through
the existing durable drain protocol. Session history and workspace files are
retained; the next Turn provisions a fresh binding.

For a shared physical Worker pool, release unregisters only the binding's
context. The physical process is trimmed only after the pool records zero
remaining placements; a still-busy sibling keeps the process alive. A recovered
detached Worker uses its `closeIfEmpty` unregister protocol. Client input never
addresses a PID directly.

## Risks and limits

Inventory idleness is advisory; the authoritative recheck happens in the drain
transaction. Unknown, busy and shared-workspace local resources are skipped; for
external-workspace items inventory `state` stays `unknown` and idleness comes from
the broker's `isIdleBinding` check (`canReleaseExternal`), while non-idle external
items remain read-only. The memory estimate uses sampled RSS and excludes a process that remains occupied by
another binding. The server processes the batch sequentially with a shared
50-second wait budget so it can return partial results before the front door's
60-second timeout. When the budget expires, the server stops submitting new
drains. An admitted drain may still finish. Synchronous checks can delay the
response. Automatic cleanup and cross-provider release remain out of scope.

## Verification and acceptance

Acceptance requires the focused Web Shell, Serve, Broker, persistence and
physical-worker-pool tests, both Checkstyle variants, MySQL idle-drain
integration tests, the TypeScript file-size gate, and real browser checks at
desktop, tablet and phone sizes. Real service scenarios must cover two
workplaces sharing one pooled Worker, release of one idle sibling while the
other is busy, successful release of all idle bindings, process exit after the
last placement, and a subsequent Turn rebuilding a new generation without
closing the Session or workspace.
