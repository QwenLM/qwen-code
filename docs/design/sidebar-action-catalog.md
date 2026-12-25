# Sidebar action catalog

[English](sidebar-action-catalog.md) | [简体中文](sidebar-action-catalog.zh-CN.md)

## Problem and scope

Visible sidebar rows omit collapsed children, unopened workspaces and later pages. S3 supplies summaries for the current daemon only. It does not render UI, classify actions, deduplicate PRs, poll GitHub or request individual PRs.

## Contract

`useSessionActionCatalog` in `packages/web-shell/client/components/sidebar/use-session-action-catalog.ts` accepts `enabled`, `client`, `scopeKey` (host and authorization generation), the authorized `workspaces` before display filtering, optional `lockedWorkspaceCwd`, and `includeStandalone` (caller checks capability and navigation permission). Only trusted absolute workspace paths are eligible. Pass `organizationEnabled` and `sortBy` to match Activity's `organized/all` query and ordering. Use a separate client per daemon and authorization context: the shared cache is client-scoped. A mounted hook that observes a `scopeKey` change on the same client stops reusing that client's heads. A lock also excludes standalone sessions. Supply only current-scope `sessions` and `standaloneSessions` as authoritative sidebar snapshots. Their absence does not prove deletion: they may cover only a prefix.

The result contains `entries`, `loading` and `partial`. Navigate by each entry's `session` and `workspaceCwd`; an absent owner means standalone, never its private working directory. Identity is owner plus session ID. Treat an empty list as final only when neither flag is set and the view is enabled.

## Reads and consistency

Use the qualified workspace route for every workspace page, including cached heads and retries. Never carry a legacy cursor into a qualified walk. When enabled, reuse compatible fresh (1,500 ms) or in-flight workspace heads from the shared catalog, then use the SDK for missing active pages (100 rows). Follow opaque cursors serially per source with at most four sources in flight including standalone. Do not apply family, source or visibility filters. Preserve successful pages on failure. Report `partial` for errors, ownership mismatches, truncation, live merge failures or cursor cycles.

Abort on cleanup and hide results from a different generation during render. Overlay current sidebar summaries on the walk; newer activity wins and current inputs win ties, including archive changes. A newly started, fully completed walk uses the request-start sidebar snapshot only to drop unchanged rows that the authoritative list excluded; sessions added or updated during the walk are kept, and truncated, failed or cache-reused reads keep uncovered rows. This is not an atomic snapshot. Qualified workspace heads notify the catalog with their query options: compatible heads apply incrementally, while heads from filtered, grouped or differently sorted queries trigger a targeted unfiltered rescan of that workspace. Increment `refreshKey` after membership changes or to retry; there is no timer or independent live feed for tail pages.

## Acceptance

Run `npm test -- components/sidebar/use-session-action-catalog.test.ts` in `packages/web-shell`. Verify disabled silence, scope and lock isolation, cached heads, child and standalone pagination, bounded concurrency, partial results, superseded responses and concurrent updates. Consumer wiring and navigation checks belong to integration.
