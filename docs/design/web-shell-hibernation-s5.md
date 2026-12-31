# Web Shell: snapshot restore failures (S5)

[English](web-shell-hibernation-s5.md) | [简体中文](web-shell-hibernation-s5.zh-CN.md)

## Problem and scope

`SessionOverviewPanel` displays raw exceptions and reports a failed catalog refresh as a failed restore. The S1 manual restore callback in `App.tsx` also routes failures through generic reporting. Change only error presentation and the failure-stage handoff needed to choose it; leave ordinary load handling, sending, history, S3, capabilities and daemon behavior alone.

## Design and constraints

Add `formatWorktreeRestoreFailure(t, error)` to `client/daemon/session/worktree-restore-error.ts`. Match SDK `DaemonHttpError` status and structured code from `POST /session/:id/worktree-restore` and its load step. Use independent `worktreeRestore.*` keys in all six catalogs. Distinguish busy, capacity, unsupported, changed session/workspace and integrity problems. A 409 `worktree_restore_unavailable` covers multiple snapshot and ownership checks; do not infer corruption, path conflicts or missing commits from text. For unknown failures recommend checking connection and session state first: disk restoration may precede a failed load. Never display raw payloads.

After a client is returned, use a separate opening failure message and retain detach on failed handoff. `restoreWorktreeSession` propagates the original rejection without dispatching a load notice or marking it handled. The retained restore path carries whether a failure happened while restoring or while loading the returned client so the latter uses the localized opening failure message. The overview requires the catalog refresh to reject on its own failure in both workspace-locked and unlocked primary views, and hides only that refresh error's duplicate list alert so unrelated catalog errors keep their own notice. Only the caller knows the target: the overview uses its alert, Inbox uses batch results, and S1/S3 share one toast for the current visit. Skip aborts, turn errors and already handled failures. For overload the retained callback uses the localized warning for the 15-second refusal state too. Ordinary load notices never depend on the selected session. No retry, overwrite, ordinary open, workspace fallback, history or draft mutation. No new service capabilities. More precise diagnostics require distinct server codes; none are assumed.

## Acceptance and verification

Test status/code pairs, malformed input, all locales and the overview alert. Confirm one request, no open on rejection, busy release and detach after refresh failure, one localized alert without raw catalog text for a failed refresh in both locked and unlocked overviews, preserved unrelated catalog errors, and opening-failure guidance after a returned retained client. Compare the installed CLI and local bundle in an isolated temporary repository with simulated restore errors. Check desktop and narrow viewports.
