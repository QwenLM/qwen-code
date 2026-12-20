# PR automation lifecycle

[English](pr-link-lifecycle.md) | [简体中文](pr-link-lifecycle.zh-CN.md)

## Problem and scope

The dialog matches Autofix prompts for display. That match cannot authorize a write. Autofix rotates a task token in its state file. Verify uses a session-bound recurring gate. Its claim alone does not identify a session.

## Proposal

- Add opt-in controls to the Web Shell watch dialog. Use `POST /scheduled-tasks/:id/pr-lifecycle` or its workspace-qualified variant. Link only an existing enabled task. Pause disables it. Resume restores the same schedule. Stop disables and unlinks it. Keep the transcript, claims and files. Do not cancel admitted turns or change Channel permissions.
- In the scheduled task route, check the selected trusted runtime, session, clone, host, repository, PR and task revision. Check the generated Autofix gate and token or the Verify script and cursor. Reject ambiguous ownership, archive and takeover. Commit under the cron lock. Never create a task or grant repair or reply rights.
- Use only fresh successful detail views in `pr-watch-observation.ts`. Disable linked tasks on confirmed closure or merge. Require manual resume after reopening. Ignore cached listings and failed views. Keep the existing drain as the event path. Use a short renewable scheduling lease for covered bindings. Limit polling to once per 15 minutes during coverage. Expiry restores normal polling without rewriting cron.

## Ownership and recovery

The route requires a live session bound to the PR. Verify requires the `verify` role, the main checkout, its cursor and its pre-existing claim. Autofix requires a matching `fix` or untyped PR binding plus its state file and rotating token. Both kinds reject competing Verify, Autofix or sessionless `autofix-pr snapshot` gates on the same PR, and reject clone-wide cross-kind ownership files (`autofix-pr-<pr>-state.json` or `verify-pr-watch-<pr>.owner.json`). Open a dormant session before resuming it. Other cron edits detach the link. Controls affect the schedule only. Independent event subscriptions and Autofix state remain intact. With `requireBoundWatch` enabled, pausing the last active Verify watch for this session and PR also makes the Verify binding ineligible for Channel delivery until a watch is active again.

Only a single registered workspace with a matching drain winner can renew the six-minute lease. Verify requires head and state events. Autofix also requires failure and conflict events and a complete stable comment sample. Pending delivery restores normal polling. PR Watch saves the time it detects a comment change with the sample, even on manual refresh. Autofix requires a gate delivery strictly after that time to renew, even after a restart or a missed lifecycle update. A quiet gate can skip the PR query while a fix is running. A failed detail read cannot renew the lease.

## Validation and limits

Test both task kinds, stale requests, isolation, lease expiry and terminal state. Compare the global CLI with a local bundle in disposable homes. Verify controls in a browser. Missing evidence must leave tasks unchanged. No automatic migration, claim cleanup or cross-workspace fan-out. Open question: whether future gate versions should carry explicit host metadata.
