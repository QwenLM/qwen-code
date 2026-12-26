# Offline Managed H2 backup

[English](backup-managed-h2.md) | [简体中文](backup-managed-h2.zh-CN.md)

## Boundary

The backup engine streams bytes but cannot decide whether an H2 store is offline or which keys belong with it. `packages/serve/src/backup/managed.ts` adapts the storage doctor to the engine. No CLI, scheduling, OSS, live database, MySQL or workspace backup is included.

## Contract

- Stop the service first. Export holds the launcher lock, checks H2 locks and loopback listeners (`javaPort`, `harnessPort` and `internalPort` when present, both before and after streaming), rejects interrupted resets and checks source identity and changes before completion. The checks cannot exclude arbitrary external writers.
- `exportManagedBackupStream` emits only `managed/{database/managed.mv.db,state.json,storage-meta.json,backup-manifest.json}` with source `managed`. The doctor copies a private portable snapshot, reads the database in 1 MiB chunks and removes the snapshot on completion or cancellation. The total limit is 1 TiB (256 MiB for buffered helpers). State includes keys: protect temporary storage and use the encrypted engine.
- Pass the entire unfiltered restore stream to `importManagedBackupStream` with an existing private empty directory outside every Git worktree whose canonical path contains no `;`. Under the launcher lock and before staging any backup bytes, restore runs the launcher's Git/H2 path checks and sets directory mode to `0700`. Control JSON is decoded with fatal UTF-8 and `ignoreBOM: true` so a BOM is rejected by `JSON.parse` just as at launcher startup. Restore then requires all four unique files, complete iterators, matching lengths and SHA-256, and valid state and H2 metadata before promoting the staged backup and reusing doctor rollback. Validation failures clean staging; a commit failure can leave recovery copies under `backups`. Allow disk for both the backup and restored database. This is not crash-atomic publication.

## Acceptance and follow-up

`managed.test.ts` must round-trip synthetic bytes and keys through the engine, stream beyond the buffered limit, reject busy stores (including `internalPort` listeners started before or during export), unsafe restore targets, BOM or corrupted controls and late failures, release locks on interruption and roll back live files after a metadata failure. Run the doctor, state and engine suites alongside it. Local Linux container verification also boots a real `managed-local` Spring Boot service on an H2 store, exports it offline through the encrypted engine, restores it, and boots a second service to `db=UP` on the restored store. Reading business encrypted records through authenticated service APIs and running on macOS/Windows remain follow-up checks before CLI integration.
