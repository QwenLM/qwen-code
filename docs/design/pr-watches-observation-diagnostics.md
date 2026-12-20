# PR watch observation diagnostics in Web Shell

[English](pr-watches-observation-diagnostics.md) | [简体中文](pr-watches-observation-diagnostics.zh-CN.md)

## Problem and scope

The PR Watches page reads per-worktree `autofix-pr` status files and fleet snapshots, so engine-level observation state in the daemon's native `pr-watch` store is invisible. When the observation state machine is waiting on unconfirmed checks, holding pending events, or failing to read a state file, users cannot tell from Web Shell whether the watcher is healthy.

This design exposes a read-only, low-noise diagnostic projection. It does not add a new top-level page, change watch execution, write to the watch store, or expose paths, PIDs, credentials, or raw JSON.

## Design

- **Daemon projection.** Add a read-only listing over valid `pr-watch-ui/<hash>/*.json` (or the shared `pr-watch` directory when drain is enabled) that reuses the store's uid, symlink, regular-file and size checks. Missing stores return an empty snapshot without creating directories; corrupt, misplaced and unreadable files are counted separately. Results are bounded and report truncation.
- **Per-PR fields.** Return each PR's canonical `host/repo#number` key, `observedAt`, `detailObservedAt`, the evaluator flags needed to explain a wait (`awaitingBaseline`, `checksPending`, `checksAwaitedSince`), whether an ended watch baseline exists, and pending-event count plus distinct transition kinds. State, checks status and conflict flags are intentionally omitted until the surface consumes them, keeping the wire contract small. The endpoint remains read-only and never takes a mutex.
- **Ownership.** Expose `GET /autofix-pr/watch-diagnostics` as a process-global read route because the store belongs to the daemon rather than one workspace runtime. A missing provider returns an empty snapshot; an internal failure returns an unavailable snapshot without leaking error details. The Web Shell fetches it only while the PR Watches page is open and on manual refresh, not from the ambient sidebar polling loop.
- **Presentation.** Render nothing when there are no issues. Otherwise show one compact summary line (`pending events`, `awaiting checks`, `state file issues` or `store unavailable`) that expands into a read-only per-PR list. Abnormal watch rows get a small icon badge with an accessible label, and expanded row details repeat the diagnostic facts without increasing collapsed row height.

## Validation and acceptance

Use daemon unit tests for empty/missing directories, projection fields, corrupt/misplaced/symlink files, truncation, unavailable directories, route fail-closed behavior and bearer-auth mounting. Use Web Shell tests for key normalization, summary counting, hidden clean state, expanded details, row badge/details and localized labels. Confirm at desktop and mobile widths that normal pages add no space and abnormal summaries do not overflow horizontally.
