# Bounded Managed delegation lookup (U2)

[English](managed-delegation-lookup.md) | [简体中文](managed-delegation-lookup.zh-CN.md)

## Scope

P11a only checks the first 50 Session summaries. Resolve destinations on the current task page and selected detail without changing grouping, SHA evidence, navigation or the provider API. Task visibility alone never grants Session access.

## Decisions and limits

- Share one serial `listSessions` scan across unique Workspace/Session pairs. Request `unarchived` pages of 50, stop on complete coverage, exhaustion or three pages. Keep only exact matches. A missing target beyond the budget stays unavailable; never probe details or merge sidebar data.
- Publish atomically. Discard the scan on error, a repeated Session ID, a repeated cursor, an empty page with a next cursor or a page larger than the requested limit. Exclude archived and deleted rows. Opaque cursors cannot prove snapshot isolation: undetectable skips may leave a target unavailable. The server remains authoritative; revocation between reads is not pushed.
- Invalidate on provider, client, source, catalog revision, destination set or manual refresh changes. Abort when hidden and restart from page one on return. Ignore obsolete responses even if cancellation is ignored. No new polling.
- If the destination button had focus when the tab was hidden, keep focus in the panel during the lookup. Restore it only if the same destination is still authorized and the user has not moved focus.

## Acceptance

Verify rows 50, 51 and 101, exact navigation, bounded misses, duplicate and drifting pages, revocation, archived targets, foreground refresh and late responses after a scope switch. In production Chromium, open row 150 by desktop keyboard and mobile touch and verify the destination URL after reload. Row 151 must not trigger page four, expose context or navigate.

In both the dialog and side panel, switch tabs while the destination button has focus. After revalidation, Enter should open the destination without another Tab. Check that moving focus during the lookup or losing access cancels restoration.
