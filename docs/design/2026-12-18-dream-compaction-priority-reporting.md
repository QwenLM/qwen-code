# Dream Compaction Prioritization, Safe Archiving, and Reporting

[English](2026-12-18-dream-compaction-priority-reporting.md) | [简体中文](2026-12-18-dream-compaction-priority-reporting.zh-CN.md)

## Problem Statement

As a project or user memory library grows past hundreds of Markdown topic files, long troubleshooting histories accumulate inside topic bodies and active topics overflow the generated `MEMORY.md` index budget. Although existing Dream prompts already suggest reviewing bodies over roughly 1,200 characters and strongly compressing or splitting bodies over 2,400 characters, the runtime neither prioritized the largest or index-omitted files for the agent nor reported whether a Dream run actually reduced body size or improved index coverage.

## Current State

- `dreamAgentPlanner.ts` and `user-dream-agent-planner.ts` scan active topic files only for a keyword-vocabulary snapshot and do not surface oversized or index-omitted files as a bounded worklist.
- `indexer.ts` enforces line and character budgets when generating `MEMORY.md`, but does not expose dropped topic paths or before/after index metrics to Dream.
- `dream-operations.ts` supports `delete`, `dedupe`, and `split`, but lacks an exclusive, recoverable `archive` operation into `archive/`.
- `dream.ts` and `user-dream.ts` reject invalid rewrites before running operations, but leave failed invalid rewrites on disk and report only raw entry counts plus truncated LLM text.
- `MemoryManager.scheduleDream` gates automatic Project Dream only on session count and cooldown, without using oversized bodies, active topic growth, or index omissions, and lacks project-level failure backoff and retry limits.

## Goals and Scope

### In Scope

1. **Prioritize attention-needing files**: Compute library compaction metrics (`activeTopics`, `totalBodyChars`, `indexChars`, `omittedTopics`, `oversizedTopics`, `hardOversizedTopics`) and feed a bounded priority batch (`DREAM_PRIORITY_BATCH_LIMIT = 12`) to Project Dream and User Dream agents.
2. **Compaction-aware scheduling with anti-thrash guards**: Allow automatic Project Dream and User Dream to schedule work on `index_omissions`, `oversized_bodies`, or `topic_growth` while respecting Dream enable settings, cooldowns, failure backoff (`1h`), consecutive retry limits (`3`), and a library content fingerprint that suppresses repeated runs on unchanged oversized files.
3. **Condense safely and recoverably**:
   - Strengthen Dream prompt instructions to strip repeated explanations and incidental logs while preserving conclusions, applicability, exceptions, evidence, and unresolved conflicts, and never discarding facts due to age or length alone.
   - Add an optional `archive` list to `.dream-operations.json` that writes collision-safe, symlink-checked exclusive backups under `archive/` and re-verifies both source and backup before unlinking, rolling back created backups on pre-unlink failure.
   - Protect `pinned/` from modification, selection, deletion, and archiving, and restore original files — including a protected file the run removed — if a Dream rewrite fails validation or throws mid-run (without overwriting edits that land after the failed snapshot). `archive/` is excluded from candidate selection and rejected as a manifest target, but the memory scanners never enumerate it, so the snapshot diff cannot police an unreported agent write there; that path relies on the write permissions the dream agent is denied.
4. **Aggregate-only reporting**: Compute and return a structured `DreamCompactionReport` and deterministic `systemMessage` showing before/after counts for active topics, body characters, index size, and omitted topics, plus shortened, merged, archived, and deferred counts — with no file names or memory text exposed. A post-run library scan that fails is reported as unavailable instead of as a zero-topic library, and neither a fingerprint nor a topic count from an unsuccessful measurement is persisted.

### Out of Scope

- Replacing the full directory safety snapshot or introducing SQLite/Git baselines (tracked separately by #21233).
- Changing private index usage ranking or cold-age read ledgers (tracked separately by #21231 and #21232).
- Modifying conversation-history catalog snapshot diffing (tracked separately by #21247).
- Enumerating `archive/` in a second pre/post snapshot so the rollback can also police unreported writes there; that needs a way to tell manifest-created backups from agent-created files, so it is left as follow-up.

## Proposed Solution

### 1. Shared Index Measurement (`index-budget.ts`, `indexer.ts`)

Add `trimIndexToBudgetWithIndices` in `index-budget.ts` and `buildManagedAutoMemoryIndexDetailed` in `indexer.ts` so Dream reuses the exact index-assembly and budget-trimming logic used to write `MEMORY.md`, obtaining exact `indexChars` and `omittedPaths` (scan-cap omissions plus budget-dropped entries) without duplicating budget math.

### 2. Compaction Analysis, Prioritization, and Reporting (`dream-compaction.ts`)

- `analyzeDreamCompaction` scans active documents, measures the generated index, computes a deterministic SHA-256 `fingerprint` of active documents and omission states, excludes `pinned/` and `archive/` from writable compaction candidates, and ranks candidates by priority (`hard_oversized` > 2,400 chars, `oversized` > 1,200 chars, and `omitted_from_index`), capped at `DREAM_PRIORITY_BATCH_LIMIT = 12`.
- `evaluateDreamCompactionPressure` suppresses triggering whenever `plan.fingerprint === lastDreamLibraryFingerprint`; otherwise triggers on `index_omissions`, `oversized_bodies` (1+ hard-oversized or 3+ soft-oversized), or `topic_growth` (+10 active topics since last Dream).
- `renderDreamPriorityPromptSection` formats the bounded candidate batch and deferred count for the Dream agent prompt.
- `buildDreamCompactionReport` and `formatDreamCompactionSummary` produce aggregate-only before/after metrics and action counts (`shortened`, `merged`, `archived`, `deferred`).

### 3. Recoverable Archiving and Rewrite Rollback (`dream-operations.ts`, `dream.ts`, `user-dream.ts`)

- `.dream-operations.json` accepts optional `archive?: string[]`. Paths are normalized and checked against `pinned/`, `archive/`, `MEMORY.md`, traversal, symlinks, and pre-dream snapshots.
- Each archived source is written exclusively (`wx` + `fsync`) under `archive/`, appending a timestamp+random suffix on filename collision so existing archived files are never overwritten; a write or sync failure removes the partially written file so `archive/` never keeps a corrupt entry that looks recoverable.
- After the awaited pre-delete callback and immediately before unlinking, every source and archive backup is re-verified for path safety and exact content match; any pre-unlink failure preserves all originals and removes only backups created during that attempt whose source still exists, so a backup is never deleted once its source has disappeared.
- If a Dream rewrite produces an invalid document, modifies or removes a `pinned/` file, or throws mid-run after writing an invalid file, `restoreFailedDreamChanges` restores the pre-dream file (recreating a removed protected file, or removing a newly created invalid file) only if on-disk bytes still match the failed snapshot, protecting writes that land after it. Snapshots enumerate through `listTrustedMemoryMarkdownFiles`, which skips the top-level `archive/` directory, so this rollback covers `pinned/` and writable topics only. A protected file changed during the run is reverted even though its author is unknown: no runtime writer may touch `pinned/`, and reverting is the only way to keep the pre-run bytes of a rule that steers later sessions.
- `analyzeDreamCompactionSafe` keeps its empty-library fallback for callers that need a plan object (prompts and scheduling), while the post-run report and the metadata it persists measure through `measureDreamCompaction`, which returns nothing when the scan fails so an unmeasured library is never recorded as a genuine zero.

### 4. Scheduling Integration (`types.ts`, `manager.ts`, `user-dream.ts`)

- Extend `AutoMemoryMetadata` and `UserAutoMemoryMetadata` with optional backward-compatible fields (`lastDreamLibraryFingerprint`, `lastDreamActiveTopicCount`, failure attempt/count/fingerprint fields, and `UserAutoMemoryMetadata.compactionReason`). Keeping compaction-pressure triggers in `compactionReason` rather than widening `pendingReason` ensures older releases reading the shared `~/.qwen/user-memory-meta.json` never reject it as corrupted and reset cooldown or mutation counters.
- `MemoryManager.scheduleDream` enforces Dream settings, `same_session`, `min_hours`, `failure_backoff` (`1h`), and `retry_limit` (`3` consecutive failures on an unchanged fingerprint), while allowing compaction pressure to schedule bounded background runs before `minSessions` is reached. Compaction-driven runs bypass the empty `dream-baseline` delta skip so pre-existing oversized or index-omitted libraries on upgraded instances are still compacted and fingerprinted.
- `MemoryManager.scheduleUserDream` and `user-dream.ts` apply the same compaction triggers, anti-thrash fingerprint check, and retry limit.

## Design Decisions and Trade-offs

- **Exact index reuse over approximate heuristics**: Measuring index omissions through `buildManagedAutoMemoryIndexDetailed` ensures reported `indexChars` and `omittedTopics` always match the rebuilt `MEMORY.md`.
- **Fingerprint-based anti-thrash over mtime-only checks**: Hashing active document content and omission state prevents unchanged oversized files from triggering repeated background runs across turns or cooldown cycles, even if mtimes change.
- **Aggregate-only `systemMessage` instead of raw LLM prose**: Formatting `systemMessage` deterministically from `DreamCompactionReport` guarantees exact before/after counts and avoids leaking file names or private memory text into UI/ACP outputs.
- **`deferredEntries` equals remaining post-run attention candidates**: Reporting `afterPlan.totalCandidates` keeps the summary aligned with the resulting files and rebuilt index whether candidates were deferred by batch limit or intentionally left untouched by the agent.

## Constraints and Risks

- **Compatibility with sibling memory PRs (#21232, #21233) and older releases**: All new metadata fields (`compactionReason`, fingerprints, retry counters) and manifest fields (`archive`) are optional and backward-compatible so existing files and older releases reading shared metadata continue to work without schema migration or state reset. Note that top-level `archive/` exclusion landed in #20362 (v0.30.3+); running a pre-v0.30.3 binary against the same memory directory after archiving would re-scan files under `archive/`.
- **No model-level verification in unit tests**: Agent prompt adherence is enforced via prompt contract tests and deterministic runtime tests with mocked forked agents; live LLM condensation quality depends on the configured model.

## Validation Plan and Acceptance Criteria

- Targeted unit tests in `packages/core`:
  - `src/memory/dream-compaction.test.ts`: prioritization order, bounded batching, `pinned/`/`archive/` exclusion, index-omission detection, anti-thrash fingerprint suppression, aggregate-only summary formatting.
  - `src/memory/dream-operations.test.ts`: recoverable `archive` backups, collision-safe suffixing, symlink and protected-path rejection, pre-unlink cleanup on failure.
  - `src/memory/dream.compaction.test.ts`: end-to-end acceptance fixture (verbose troubleshooting note, near-duplicate pair, unresolved conflict, pinned rule), summary matching rebuilt `MEMORY.md`, no-op second run, and rollback on failed rewrites or protected writes.
  - `src/memory/manager.dream-compaction.test.ts`: compaction pressure scheduling, cooldowns, unchanged-file suppression, failure backoff, and retry limits for Project and User Dream.
  - Existing dream, indexer, budget, planner, and CLI `/dream` command tests continue to pass.
- Full workspace `npm run build`, `npm run typecheck`, `npm run lint`, and Prettier check pass cleanly.
