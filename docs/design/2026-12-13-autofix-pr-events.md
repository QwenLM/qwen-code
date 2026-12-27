# Separate Autofix PR completions for Triage Finalize

[English](2026-12-13-autofix-pr-events.md) | [简体中文](2026-12-13-autofix-pr-events.zh-CN.md)

## Trigger and trust boundary

#16070 isolated concurrency groups. Finalize still starts on every Autofix completion because the job checks the source event after GitHub creates the run. Dropping Autofix outright could strand an approval if a label run finishes last.

Move only `pull_request` label events to `Qwen Autofix PR`, which calls the same revision of Autofix with read-only contents permission and the caller's existing secrets. Forks retain their existing restrictions. Watch the caller through completion. Keep the approval gate, concurrency, other triggers and dispatch path unchanged.

## Compatibility and acceptance

Reusable jobs gain an `autofix / ` prefix and a separate run history. Include both histories in busy checks and recognize the original job names when filtering the loop's own feedback. A failed lookup must still defer work.

After rollout, verify that a comment completion creates no Finalize run, label changes still reach takeover routing, and a last-finishing PR run can settle deferred approval. Check that an active review prevents duplicate dispatch. Other mixed-event workflows can still cause skips.
