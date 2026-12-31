# Storage for durable scheduled tasks

[English](durable-cron-storage.md) | [简体中文](durable-cron-storage.zh-CN.md)

## Location

To survive cleanup and backups that omit `tmp/`, store `scheduled_tasks.json` and its optional `.deletions` file under `<runtime>/cron/<project-hash>/`. Keep `Storage.getRuntimeBaseDir()` for workspace and `QWEN_RUNTIME_DIR` overrides. Keeping `getProjectHash(projectRoot)` avoids collisions between paths such as `a/b` and `a-b` under `sanitizeCwd`.

Both locks and write staging stay in `tmp/<project-hash>/`. A writer checks its unique lock token before committing and releasing the lock. If cleanup removes or replaces the lock, an interrupted write can fail and must be retried. If a separate mount prevents atomic rename (`EXDEV`), retry staging beside the destination.

## Upgrade

Stop older writers and keep `tmp/` until each project has loaded once. On first access, recheck the destination under the existing update lock. A new schedule, even `[]`, wins to prevent deleted jobs from returning. Otherwise validate the old schedule, copy the missing deletion state first, then publish the original task bytes. Remove each source after its write succeeds. This order lets a retry reuse the deletion state. If publication succeeds but the source survives a crash, the next locked access validates the durable schedule before removing the obsolete pair. It never merges deletion history from an older backup into a published schedule. A malformed schedule stays at its source for repair.

## Verification

With a custom runtime and two projects, verify first-access deletion, concurrent updates, interrupted migration, lock replacement and `EXDEV`. After removing `tmp/` and restarting at the same project path, verify task isolation, run history, deletion generations and lock reacquisition.
