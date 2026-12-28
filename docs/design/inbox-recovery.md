# Event Inbox: recovery and watch decisions

[English](inbox-recovery.md) | [简体中文](inbox-recovery.zh-CN.md)

## Problem and scope

Restart interruptions live in the sidebar and watch decisions on a separate page. Surface actionable snapshots in the Inbox list, not in local Done history: acknowledging a transition cannot settle daemon work. No ordinary PR menu, new route, poller or automatic dispatch.

## Design

`EventInboxPanel` scopes `InboxRecovery` to trusted ordinary workspace paths within the host and filter. Reuse `RestartRecoveryPanel` with confirmation, scans of 20 workspaces and actions of 10 sessions. Keep tool confirmation separate, show individual failures and require dismiss capability for durable dismissal. Scope changes must stop subsequent batches. The sidebar is an independent snapshot.

Read workspace lists from `AutofixPrContext`, grouping by canonical host/repository/PR. Exclude ended, closed and unscheduled history. Show human decisions, merged leftovers and checks overdue by more than two intervals using daemon time, never inferring a hang from `checkedRecently` alone. Fresh fixes suppress overdue alerts. Reuse the watch summary and owner-session commands. Require a recent successful snapshot, a permitted matching session and no conflicting work; otherwise explain read-only mode. Refresh explicitly or through existing shared watch polling.

## Acceptance and limits

Unit tests cover timing, history, duplicate and permission boundaries. Isolated browser tests exercise the inbox, confirmation, partial settlement and watch details. Loaded session pages cannot prove ownership outside the catalog; dispatch is not proof of completion. No open protocol questions.
