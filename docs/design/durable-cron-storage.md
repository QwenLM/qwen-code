# Storage for durable scheduled tasks

[English](durable-cron-storage.md) | [简体中文](durable-cron-storage.zh-CN.md)

## Location

To survive cleanup and backups that omit `tmp/`, store `scheduled_tasks.json` and its optional `.deletions` file under `<runtime>/cron/<project-hash>/`. Keep `Storage.getRuntimeBaseDir()` for workspace and `QWEN_RUNTIME_DIR` overrides. Keeping `getProjectHash(projectRoot)` avoids collisions between paths such as `a/b` and `a-b` under `sanitizeCwd`.

Both locks and write staging stay in `tmp/<project-hash>/`. Each lock has a unique token that can be checked even on a filesystem that reports inode zero. A writer checks its token before committing and releasing the lock. If cleanup removes or replaces the lock, an interrupted write can fail and must be retried. If a separate mount prevents atomic rename (`EXDEV`), retry staging beside the destination.

Before dispatching an unbound task, the scheduler checks its ownership token. If it cannot verify the token, it skips the fire without advancing the slot and resumes probing for ownership. On shutdown it checks the token again after pending writes finish. This releases its own lock after a transient read failure while leaving a successor's lock intact. Session-bound tasks still run in their own session.

## Upgrade

Stop older writers before upgrading. Keep each project's `tmp/<project-hash>/` directory in place because other features still use it. On first access, recheck the destination under the existing update lock. A new schedule, even `[]`, wins to prevent deleted jobs from returning. Otherwise validate the old schedule, copy the missing deletion state first, then publish the original task bytes. Remove each source after its write succeeds.

Before the schedule is published, a retry can reuse a byte-identical copy of the old deletion history. If the two histories differ, keep the durable entries, start a new incarnation and set `historyLost` so earlier observations cannot authorize a restore. Save the original history as `scheduled_tasks.json.<id>.superseded.deletions` in its original directory. If the destination cannot be verified or the conflicting destination cannot be parsed, leave both histories in place for repair.

A malformed schedule blocks migration until repaired. Leave links, non-regular files and legacy files whose identity cannot be verified in place for manual recovery. If the schedule is skipped, leave its deletion history untouched. If the legacy schedule is readable but its deletion history is unsafe, keep both files in place and reject writes until the history is repaired. Publishing a new schedule would prevent the repaired history from being imported. Warn once per skipped path per process. Reads recheck both sources so a repair can take effect without a restart, and skip taking the update lock while either source remains unsafe.

If a crash leaves the legacy pair in place after publication, the next locked access validates the durable schedule. Remove the obsolete files only if both are strictly older than the published schedule. A matching timestamp can hide a conflicting write on filesystems with coarse timestamps. If either timestamp is equal or later, keep the pair under a unique `scheduled_tasks.json.<id>.superseded` name and the matching `.deletions` suffix in the original directory. Timestamps only guide cleanup. The published schedule always wins and old deletion history is never merged into it.

## Verification

In an isolated test runtime with two projects, verify first-access deletion, concurrent updates, interrupted migration, lock replacement, skipped sources and repair, conflicting legacy writes with equal or later timestamps, and `EXDEV`. With two live sessions, simulate loss of the temporary directory and check that only the current lock owner dispatches unbound tasks, including buffered fires. Restart at the same project path without `tmp/` and verify task isolation, run history, deletion generations and lock reacquisition.
