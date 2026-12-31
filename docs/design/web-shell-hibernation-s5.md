# Web Shell: snapshot restore failures (S5)

[English](web-shell-hibernation-s5.md) | [简体中文](web-shell-hibernation-s5.zh-CN.md)

## Problem and scope

`SessionOverviewPanel` displays raw exceptions and reports a failed catalog refresh as a failed restore. The S1 manual restore callback in `App.tsx` also routes failures through generic reporting. Change only error presentation and the failure-stage handoff needed to choose it. Leave ordinary load handling, sending, history, S3, capabilities and daemon behavior alone.

## Design and constraints

Add `formatWorktreeRestoreFailure(t, error)` to `client/daemon/session/worktree-restore-error.ts`. Match SDK `DaemonHttpError` status and structured code from `POST /session/:id/worktree-restore` and its load step. Use independent `worktreeRestore.*` keys in all six catalogs. Distinguish busy, capacity, unsupported, changed session/workspace and integrity problems. A 409 `worktree_restore_unavailable` covers multiple snapshot and ownership checks; do not infer corruption, path conflicts or missing commits from text. For unknown failures recommend checking connection and session state first: disk restoration may precede a failed load. Never display raw payloads.

The retained conversation distinguishes restore, open and send failures. A missing or unavailable snapshot detected before restoration uses the snapshot availability message. A failure loading a returned client uses the opening failure message. Once that client has connected, a failed submission uses the existing localized send error and leaves the draft intact.

The overview waits for the restored session’s workspace catalog to refresh. This applies to locked workspaces and to both primary and secondary workspaces in the combined overview. A failure in that catalog prevents opening and detaches the client once. The list, monitor cards and parent dialog show a single localized opening error. Retrying the catalog refresh in the dialog clears the notice without repeating the restore. Unrelated catalog errors keep their own notices and do not block opening.

`restoreWorktreeSession` propagates the original rejection without dispatching a load notice or marking it handled. The overview uses its alert, Inbox uses batch results, and S1/S3 share one toast for the current visit. Skip aborts, turn errors and already handled failures. For overload the retained callback uses the localized warning for the 15-second refusal state too. Ordinary load notices never depend on the selected session. Do not retry restoration, overwrite data, fall back to an ordinary open or another workspace, or change history or drafts. More precise diagnostics require distinct server codes.

## Acceptance and verification

Test status/code pairs, malformed input and all locales. Confirm one request, no open on rejection, busy release and a single detach after a failed catalog refresh. Check locked, primary and secondary workspaces, switching to monitor cards, retrying in the parent dialog and an unrelated workspace failure. Verify distinct guidance for open and send failures. Compare the installed CLI and local bundle in an isolated temporary repository with simulated restore errors on desktop and narrow viewports.
