# Share Process-Wide Skill Directory Watchers Across Live Sessions

> Languages: English (this document) | [中文](share-skill-directory-watchers.zh-CN.md)

## Background & Problem

Every live session constructs its own `SkillManager` inside `Config.initialize()` and invokes `startWatching()`, which previously spawned a dedicated set of `chokidar` `FSWatcher` instances per session for the workspace and user skill directories (depth 2).

In a monorepo with ~60 project skills, a single session watches ~81 directories. When a daemon / ACP worker retains 8–16 concurrent or detached sessions for the same workspace, duplicate per-session watchers multiply OS file-watch handles to **648–1,296+ watches** for the exact same two skill roots. This adds unnecessary work during session open and close, consumes Linux `inotify` watch quotas, and amplifies synchronous macOS `FSEvents` stream teardown during session eviction/shutdown.

Additionally, if `stopWatching()` was called while `startWatching()` was still awaiting `ensureUserSkillsDir()` or `refreshCache()`, `startWatching()` resumed and created watchers anyway, leaking OS handles.

## Design Decisions

1. **Process-wide reference-counted watcher pool keyed by canonical directory path.**
   - `packages/core/src/skills/shared-skill-watcher.ts` maintains a process-level `Map<string, SharedWatcherEntry>` keyed by `path.resolve(watchPath)`.
   - The first `SkillManager` subscribing to a skill directory creates the single `chokidar` watcher (preserving the exact `ignoreInitial`, `ignored`, and `depth` options) and registers one `'all'` fan-out listener and one `'error'` listener.
   - Subsequent sessions watching the same directory attach an in-memory callback in O(1) without spawning additional `chokidar` / `fs.watch` handles.
   - Releasing a lease removes only that session's callback; `closeFileWatcher()` is called only when the last subscriber releases its lease, preserving `prepareFileWatchersForProcessExit()` behavior on macOS.
   - Fan-out iterates over a snapshot of listeners with per-listener error isolation so an error or unsubscribe inside one session cannot disrupt other sessions.

2. **Guard async `startWatching()` / `scheduleRefresh()` against concurrent `stopWatching()`.**
   - `SkillManager` tracks a monotonic `watchGeneration` counter alongside `watchStarted`.
   - If `stopWatching()` runs while `startWatching()` or a debounced `refreshCache()` is in flight, the continuation aborts before acquiring new watcher leases.

## Constraints & Non-Goals

- Does not change skill discovery precedence, cache invalidation semantics, or `WATCHER_MAX_DEPTH`.
- Does not touch daemon session retention policies (handled separately by #21414).
- Does not change the macOS exit fast-path in `file-watcher-cleanup.ts`.

## Acceptance Criteria

1. Multiple concurrent `SkillManager` instances in the same workspace share one native watcher per unique skill directory (constant handle count regardless of retained session count).
2. Releasing intermediate leases does not close the shared native watcher; releasing the final lease closes it cleanly and clears the pool entry so future sessions can re-acquire cleanly.
3. Calling `stopWatching()` while `startWatching()` is still awaiting async setup leaves zero leaked watchers.
4. Existing `skill-manager.test.ts` watcher tests (including macOS `prepareFileWatchersForProcessExit()` and `chokidar` option assertions) continue to pass unchanged.
