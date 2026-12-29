# Event Inbox session actions

[English](event-inbox-s1.md) | [简体中文](event-inbox-s1.zh-CN.md)

## Problem and scope

The inbox acts on individual event snapshots. Several events can represent one session. Cleanup should cover only loaded, filtered events, without duplicating the role filter, changing acknowledgement storage or implementing undo. No daemon changes or worktree cleanup requests.

## Decisions

- In `components/event-inbox`, `EventInboxPanel` supplies the final visible list and current catalog. Offer merged PR archive and idle memory release, or select events for archive, release, stop and local acknowledgement. Acknowledge only eligible events; deduplicate remote targets by owner and session.
- `EventInboxSidePane` offers safe archive, single delete via More only without a worktree (daemon deletion can clean it up), and restore or archive for removed worktrees. Hand a restored client to the existing session opener, otherwise detach it.
- Confirm remote operations with a fixed target list. Recheck before each request against current cards and trust, excluding busy, blocked and queued sessions from cleanup. Stop requires cancellable work. Reject ambiguous live controls. Follow Session Overview routing, chunk archives by owner and request `requireIdle` on workspace archive/delete. Standalone and live controls have no equivalent atomic flag; state may still change after dispatch.
- Keep per-target failures for explicit retry, not successful siblings. Refresh affected catalogs and preserve current-session removal handling.

## Acceptance

Unit tests cover guards, routing, partial errors and confirmation drift. Isolated Chromium with a fixture daemon checks filtering, confirmation and selection. No open protocol decisions.
