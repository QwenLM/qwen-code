# PR watch activity

[English](2026-12-12-watch-activity.md) | [简体中文](2026-12-12-watch-activity.zh-CN.md)

## Gap and scope

Check time and push count cannot explain a quiet watch. Show recorded transitions, not a reconstructed history. Do not change scheduling, chat, GitHub traffic, workspace routing or management actions.

## Design

- Keep optional `activity` on v1 watch state, not the durable reply ledger. Keep the last 12 events in insertion order plus the last fix outcome. Rebuild only allowlisted kinds and canonical UTC timestamps on read; retain a valid `lastFix` even when all event entries fail validation. Never copy reports, logs, paths, instructions or comment text into activity. Invalid activity cannot invalidate a watch.
- In `commands/autofix-pr`, piggyback on schedule (including resume), successful push, new human items and retained cleanup. Rebuilding the same watch preserves activity; full removal drops it. Scheduling records intent, not proof the cron fired.
- Use the owning gate's existing transition cursor for CI failures, reviews/comments, abandoned fixes and PR termination. Coalesce types per report. No activity write on empty checks. Recheck ownership under the watch lock. Extra gate and marker writes are best effort: contention or I/O failure can leave gaps but must not block delivery or a claim.
- Core passes only the background agent status to `fix-end`. Outcomes are recorded only on the tool-claimed path (where the authoritative background-fix registry lives); a shell-invoked `fix-end` without `--outcome` intentionally leaves `fixStarted` without fabricating an outcome. Record marker creation and claim outcomes separately from pushes. Completion does not prove tests passed. A missing snapshot or abandoned attempt is not success. No inferred foreground agent outcomes.
- Project via both `status` readers and existing daemon clone cache. Append localized expandable activity to `AutofixPrWatchSummary`, newest first, distinguishing event time from last check. No new timer. Legacy watches without activity show the original summary.

## Acceptance

Exercise isolated CLI writes, quiet checks, bounds, malformed input, clone listing, and desktop/mobile disclosure. Confirm no raw failure detail crosses the new boundary and deletion leaves no activity. No open decisions.
