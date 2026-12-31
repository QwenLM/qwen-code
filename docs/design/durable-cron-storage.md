# Storage for durable scheduled tasks

[English](durable-cron-storage.md) | [简体中文](durable-cron-storage.zh-CN.md)

## Location

To survive cleanup and backups that omit `tmp/`, store `scheduled_tasks.json` and its optional `.deletions` file under `<runtime>/cron/<project-hash>/`. Keep `Storage.getRuntimeBaseDir()` for workspace and `QWEN_RUNTIME_DIR` overrides. Keeping `getProjectHash(projectRoot)` avoids collisions between paths such as `a/b` and `a-b` under `sanitizeCwd`.

Both locks and write staging stay in `tmp/<project-hash>/`. Each lock has a unique token that can be checked even on a filesystem that reports inode zero. A writer checks its token before committing and releasing the lock. If cleanup removes or replaces the lock, an interrupted write can fail and must be retried. If a separate mount prevents atomic rename (`EXDEV`), retry staging beside the destination.

Before dispatching an unbound task, the scheduler checks its ownership token. If the lock has disappeared or changed, the scheduler skips the fire without advancing the slot and resumes probing for ownership. Session-bound tasks still run in their own session.

## Upgrade

Stop older writers and keep `tmp/` until each project has loaded once. On first access, recheck the destination under the existing update lock. A new schedule, even `[]`, wins to prevent deleted jobs from returning. Otherwise validate the old schedule, copy the missing deletion state first, then publish the original task bytes. Remove each source after its write succeeds. This order lets a retry reuse the deletion state. A malformed schedule stays at its source and blocks migration until repaired. Links, non-regular files and legacy files whose identity cannot be verified are left in place for manual recovery. A skipped schedule leaves its deletion history untouched.

If publication succeeds but the source survives a crash, the next locked access validates the durable schedule before removing the obsolete pair. If either legacy file has a later modification time than the published schedule, an older process may still be writing. Keep that pair under a unique `scheduled_tasks.json.<id>.superseded` name and the matching `.deletions` suffix in the original directory. Review these files before clearing `tmp/`. Timestamps only guide cleanup. The published schedule always wins and old deletion history is never merged into it.

## Verification

With a custom runtime and two projects, verify first-access deletion, concurrent updates, interrupted migration, lock replacement, skipped sources, newer legacy writes and `EXDEV`. With two live sessions, remove the temporary directory, allow takeover and check for a single dispatch. After removing `tmp/` and restarting at the same project path, verify task isolation, run history, deletion generations and lock reacquisition.
