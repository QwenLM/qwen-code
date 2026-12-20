# Share Stat-Validated Chats Directory Index Cache in Core `SessionService`

> Languages: English (this document) | [中文](core-shared-chats-dir-index-cache.zh-CN.md)

## Background & Problem

`SessionService.findSessionIdIgnoringCase()` is called across 25+ daemon and CLI hot paths — including every `POST /session/:id/load`, `POST /session` admission check, execution-engine selection, standalone session lookup, archive coordination, sub-session creation, and worktree route handling. Previously, only two ACP child call sites in `packages/cli/src/acp-integration/session-load-helpers.ts` had a stat-validated directory index cache; every daemon-side and core-side caller still ran raw uncached `fs.promises.readdir()` scans over both `chats/` and `chats/archive/` on every call.

On a workspace with ~12,600 files in `chats/`, a single uncached lookup took **~13.7 ms** (and 8 concurrent lookups took **~63.4 ms** because each ran its own full `readdir` + lowercasing scan).

## Design Decisions

1. **Promote the single bounded `chats/` directory index cache into core (`packages/core/src/services/session-dir-index-cache.ts`).**
   - Preserves the exact calibrated dual byte-budget LRU (16 MiB shared class + 64 MiB oversized class, 32-entry global cap, single directories >64 MiB served uncached) and Git-style racily-clean guards (`50 ms` fresh-write fence + `1,000 ms` coarse-tick fill check) from `session-load-helpers.ts`.
   - Adds single-flight **in-flight `readdir` coalescing** keyed by `${dirPath}\0${sig}` once the directory has settled past the `1,000 ms` coarse-tick window, so concurrent cold lookups against the same unchanged directory share one `fs.promises.readdir()` without allowing a same-tick mutation to hide behind an earlier in-flight scan. Records `filledAtMs` before `readdir` begins, prevents a slower earlier read from overwriting a newer cached directory state, and guards cache writes with a reset-generation counter so `clearChatsDirIndexCacheForTesting()` cannot be repopulated by a pre-reset flight.
   - Deduplicates `packages/cli/src/acp-integration/session-load-helpers.ts` to delegate directly to the core module (eliminating ~140 lines of duplicate cache logic).

2. **Accelerate `SessionService.findSessionIdIgnoringCase()` directly while preserving every conflict and occupancy invariant.**
   - `lookupCachedSessionIdInChatsDirs()` runs inside `SessionService.findSessionIdIgnoringCase()` with a small (~12 net lines) hookup in `sessionService.ts`.
   - Short-circuits **only** when:
     - `SESSION_FILE_PATTERN` cannot match `sessionId` (immediate `undefined`),
     - an unambiguous single candidate exists across `active` + `archived` and `getSessionLocation()` confirms `'active'` or `'archived'`, or
     - zero candidates exist in a settled, stat-indexed `activeDir` (with `archivedDir` settled or missing).
   - Missing `activeDir`, racily-clean/uncacheable directories, unreadable heads, and multi-candidate or active+archived conflicts all fall through to the authoritative scan in `findSessionIdIgnoringCase()`, preserving `SessionIdCaseConflictError`, alias collapse on case-insensitive filesystems, and unreadable-transcript occupancy semantics.

## Constraints & Non-Goals

- Does not weaken case-conflict detection, unreadable-transcript occupancy protection, or racily-clean timestamp guards.
- Does not touch transcript-index disk caching or abort plumbing (handled separately by #21416).
- Keeps net line growth in `packages/core/src/services/sessionService.ts` well below the `+30` TS file-size ratchet ceiling.

## Acceptance Criteria

1. Repeated hits and settled misses on `SessionService.findSessionIdIgnoringCase()` reuse the stat-validated index without issuing additional `readdir()` calls.
2. Concurrent cold lookups against the same `(dirPath, sig)` coalesce onto a single `fs.promises.readdir()`.
3. Directory mutations (mtime/ctime change or racily-clean window), case conflicts, active+archived conflicts, and unreadable-transcript occupancy behave identically to the uncached scan.
4. Existing `sessionService.test.ts`, `session-load-helpers.test.ts`, and `session-load-helpers.byte-budget-classes.test.ts` suites all pass unchanged.
