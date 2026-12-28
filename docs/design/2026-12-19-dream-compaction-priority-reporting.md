# Dream Compaction Prioritization and Reporting

[English](2026-12-19-dream-compaction-priority-reporting.md) | [简体中文](2026-12-19-dream-compaction-priority-reporting.zh-CN.md)

## Problem Statement

As a project or user memory library grows past hundreds of Markdown topic files, long troubleshooting histories accumulate inside topic bodies and active topics overflow the generated `MEMORY.md` index budget. Existing Dream instructions already encourage condensing bodies over 1,200 / 2,400 characters, but the runtime neither prioritizes the largest or index-omitted files for the agent nor reports whether a Dream run actually shrank the active corpus or improved index coverage.

## Goals and Scope

### In Scope

1. **Prioritize oversized and index-omitted files**: Reuse the exact `MEMORY.md` index builder (`index-budget.ts` / `indexer.ts`) to measure active topic count, total body characters, index size, and omitted paths, then pass a bounded Top-12 priority batch (`DREAM_PRIORITY_BATCH_LIMIT = 12`) to Project Dream and User Dream agents while excluding protected `pinned/` and `archive/` directories.
2. **Stronger condensation guidance without new storage directories**:
   - Instruct Dream to strip repeated explanations and incidental investigation logs while preserving conclusions, applicability, exceptions, evidence, and unresolved conflicts, and never discarding facts solely due to age or length.
   - Align with Claude Code's deletion model by continuing to use the existing runtime-validated `.dream-operations.json` `delete` / `dedupe` / `split` flow rather than creating an automatic `archive/` directory (while keeping #20362's read-only opt-out for user-managed `archive/`).
3. **Rewrite safety**: Guard `pinned/` against modification or deletion during Dream and restore pre-dream originals (or unlink newly created invalid files) when a Dream rewrite fails validation, only while on-disk bytes still match the failed snapshot, recreating a `pinned/` directory the failed run removed so its originals are still restored. Reverting bytes or unlinking a new file requires the agent-reported write set: matching the failed snapshot only proves the bytes are unchanged since it, not who wrote them, so an unattributed change — a concurrent edit or half-saved new topic, pinned or writable — stays on disk and the run fails instead of being clobbered. A mid-run throw reports no write set, so that path only restores deleted protected files, which need no attribution because they are written solely where the path is vacant.
4. **Aggregate-only reporting**: Return a structured `DreamCompactionReport` and deterministic `systemMessage` (`topics X->Y, body A->B chars, index C->D chars, omitted E->F (shortened S, merged M, deleted D, deferred R).`) with no file names or memory text exposed. `deferred` counts the attention candidates left outside this run's bounded batch — the same number the priority prompt reports as deferred for later runs — never the candidates that merely remain because a processed file is still oversized or index-omitted. If a pre-run or post-run scan fails, report metrics as unavailable instead of fabricating zero counts.

### Out of Scope

- Adding new persisted metadata fields or compaction-pressure scheduling state machines to `meta.json` or `user-memory-meta.json` (existing cooldown and session/mutation gates remain unchanged, ensuring zero cross-version metadata compatibility risk).
- Automatic Dream writing into `archive/` (avoids unbounded archive growth and mixed-version rescan issues on releases predating #20362).

These two exclusions leave parts of #21271 unimplemented, so this design narrows that issue rather than closing it: the priority signals rank work inside an already-scheduled Dream run but do not by themselves trigger one, and superseded material still leaves through the validated delete manifest, so the report counts `deleted` rather than `archived`. Both stay open as follow-ups on #21271.

## Design Summary

- **`index-budget.ts` / `indexer.ts`**: Add `trimIndexToBudgetWithIndices` and `buildManagedAutoMemoryIndexDetailed` so Dream obtains exact `indexChars` and `omittedPaths` from the same budget pass that builds `MEMORY.md`.
- **`dream-compaction.ts`**: Compute `DreamCompactionPlan` (`metrics`, ranked Top-12 writable `candidates`, `deferredCandidateCount`), render the priority prompt section, count genuinely shortened parsed bodies, and format the aggregate-only summary.
- **`dream.ts` / `user-dream.ts` / planners / `manager.ts`**: Thread `compactionPlan` into both Dream planners, align incremental delta instructions when priority targets are present, enforce `pinned/` and rewrite rollback via `restoreFailedDreamChanges`, and attach `compactionReport` + deterministic `systemMessage` to completed runs.

## Validation Plan

- `packages/core/src/memory/dream-compaction.test.ts`: prioritization ranking, `pinned/` and `archive/` exclusion, batch bounding, index-omission detection, shortened-body counting, and aggregate summary formatting.
- `packages/core/src/memory/dream.compaction.test.ts`: end-to-end acceptance fixture (oversized topic, duplicate merge via `delete` without creating `archive/`, conflict and `pinned/` preservation, no-op second run, invalid/protected rollback, a mid-run throw leaving unattributed bytes untouched, concurrent pinned write preservation, concurrent writable-topic edit and creation preservation, whole-`pinned/`-directory deletion recovery, scan-unavailable handling).
- Existing `dream.test.ts`, `dreamAgentPlanner.test.ts`, `indexer.test.ts`, `index-budget.test.ts`, plus `user-dream.test.ts` for the same rollback attribution rule on the User Dream path.
