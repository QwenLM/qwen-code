# D30a: Checkout-specific Git operation hints

[English](managed-git-d30a-projection.md) | [简体中文](managed-git-d30a-projection.zh-CN.md)

## Problem and scope

D23 describes commands but discovery cannot tell WebShell which operations the current actor may request. D30a adds optional `gitOperations` to WebShell responses only. Read or inspect access never implies write access. No new routes, provider implementation, storage changes or command dispatch.

## Projection

`WorkspaceDiscoveryController` asks `WorkspaceGitCapabilities` about the tenant, actor, active Workspace and default cwd. `ManagedAgentService` clears previous hints for Session lists and details. Only a ready worktree matching an ACTIVE (non-deleted, non-CLOSED/ARCHIVED/DELETING) Session, tenant binding, Workspace and cwd qualifies for a fresh lookup. Without a provider or grants the field is omitted. Never substitute the primary checkout.

The provider must return distinct operations from the ten OpenAPI values. Discovery still sanitizes provider lists: `null` or empty lists are omitted, and unknown values (including `clone`), `null` elements and duplicates are removed and provider exceptions degrade to omitted hints, so malformed hints or a failing provider never break core discovery responses. Lists are defensively copied on construction. UI #22926 matches the Workspace cwd and intersects Session list and detail hints. `switchBranch` is advertised only for workspace defaults after explicit opt-in; Clone is not advertised. Future providers must verify ownership and execution support; command handlers must authorize each request again. Provider calls are uncached per request and bounded per page (at most `limit` items; a default Workspace already present in page items reuses its snapshot and is not queried twice). Providers returning slow I/O for large pages should stay lightweight.

## Acceptance

Check missing providers, stale hints, draining Workspaces, mismatched cwd and unchanged public responses with `WorkspaceGitProjectionTest`. Compare all routes to D23, preserve main contracts, increase the version, stay below 1 MiB and regenerate WebShell types. Java verification belongs to D34; this slice does not demonstrate production writes.
