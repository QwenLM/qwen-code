# Web Shell session source filtering

[English](web-shell-session-source-filter.md) | [简体中文](web-shell-session-source-filter.zh-CN.md)

## Problem

Web Shell sessions are currently created without source metadata, and every
session-list request is unfiltered. This lets sessions created by other
features, such as scheduled tasks, appear in Web Shell. Existing Web Shell
sessions also have no source metadata, so an exact source filter would hide
historical data.

## Design

- Create every new Web Shell session with `sourceType: 'default'`.
- Use `sourceType: 'default'` for the Sidebar Tasks catalog, Session Overview,
  and workspace total, running, and attention counts.
- The public daemon `sourceType=default` filter includes `sourceType: 'default'`,
  sessions without `sourceType`, and `qwen-live` sessions. Other source filters
  remain exact matches. An explicit `sourceId` further restricts the selected
  catalog by exact identifier.
- The Sidebar groups scheduled-task run sessions (`sourceType: 'default'` and
  a `scheduled_task_run:` sourceId) into dedicated sections. Bound controller
  sessions use `sourceType: 'scheduled_task'` and stay outside the default catalog.
  The opt-in `scheduled_task` option in the Sidebar's Session source switch
  lists exactly those bound controller sessions (exact source filter); the
  default `Tasks` tab is unchanged for daemons with session source metadata.
  On a daemon without that metadata, the bound controller session stays
  listed on the default `Tasks` tab, but is now grouped under its task
  instead of standing as an independent row. In the shipped rail layout the
  Session source switch does not render (the rail's dedicated Channels entry
  replaces the source tabs); there the `scheduled_task` list is reachable
  through the archived panel's type filter, and rail-layout reachability of
  the switch itself is tracked by #16379.
- The Split View picker reads the default catalog plus a separate
  `sourceType: 'scheduled_task'` catalog, merges both, and narrows client-side to
  `isSplitViewSessionSource` plus `qwen-live` — offering default, legacy,
  sub-session, scheduled-task, and live sessions while excluding channel,
  side-task, and standalone ones. It never issues an unfiltered read: the daemon
  clamps every list to 100 rows, so a single unfiltered page lets newer excluded
  rows hide the eligible sessions behind them. The other-workspace fan-out uses
  the same two-read split.
- Support the source filter with organized session views so filtering does not
  disable grouping, pinning, or archived-session behavior.
- Bind organized pagination cursors to the source filter that produced them.

## Compatibility

Older sessions remain visible because missing source metadata is included in
the `default` filter. The broader catalog applies consistently to the Sidebar
Tasks view, Session Overview, Split View picker, and workspace counts, including
attention counts for `qwen-live` sessions. Persisted source metadata, scheduled-task
eligibility, the exact `channel` filter, and the internal Conversations filter
remain unchanged. Callers that omit `sourceType` retain the unfiltered behavior.

Web Shell hides delete and archive actions for `qwen-live` sidebar rows and
excludes them from the permanent-deletion picker. Session Overview disables
single and batch delete/archive for these tasks. Users can still open these
tasks and explicitly release their runtime through the Release dialog.
This is a UI policy, not an authorization boundary: client-declared source
metadata does not grant daemon mutation protection. Explicit REST and ACP
close, delete, and archive keep their existing behavior, including protection
for sessions owned by an active built-in Live call. External clients remain
responsible for their task lifecycle; those API calls can terminate their work.

## Standalone Sessions

Session Overview lists standalone (no-workspace) conversations alongside
workspace sessions, merged from the standalone client catalog behind the
`standalone_sessions_v1` capability. A standalone row's catalog
`workspaceCwd` is the daemon's internal Conversations root, not a product
workspace, so the panel routes its rename, export, archive, and delete
actions to the standalone client routes; workspace-qualified calls would
target the Conversations workspace and bypass the standalone lifecycle
(working directory, deletion journal, live-runtime guard). That internal
root is never displayed as a project: the row's workspace label, its
tooltip, the Details popover, and the workspace-filter facet for the
Conversations runtime all read "No workspace", as the sidebar does. A
host-locked shell hides the standalone catalog, matching the sidebar's
scope gate.
