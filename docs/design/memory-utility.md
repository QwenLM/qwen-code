# Private memory utility and bounded User Dream

[English](memory-utility.md) | [简体中文](memory-utility.zh-CN.md)

## Problem and scope

Recent writes can displace frequently read topics before the 200-file and 25,000 UTF-16 unit limits. User Dream has a limited turn budget but no focused work list. This proposal changes private indexes and Dream, not team Git output or query relevance.

## Incremental project Dream

Keep the existing scheduling gates. Compare hashes of the initial safety snapshot and fingerprints of recently modified transcripts with `dream-baseline.json` under the project state directory. An unchanged automatic run skips the model; otherwise focus on changed and removed topics and updated transcripts. Missing or invalid baselines and manual runs use full discovery. Persist only after completion under the consolidation lock. Do not acknowledge concurrent writes outside the reported changes. Test retries, empty input, same-session appends, protected paths and manual runs.

## Design

- `usage-ledger.ts` separates active topic reads from committed recall exposure. Deduplicate per turn, exclude maintenance and team traffic, and merge private JSON deltas under a lock with atomic replacement. Lost observations are acceptable; a missing observation is not evidence of disuse.
- `index-ranking.ts` interleaves recent topics with active reads before truncation. Decay frequency by days since reading (30-day scale). Keep imports last and preserve cold-start ordering.
- `dream-batch-planner.ts` selects up to 35 candidates from the existing safety snapshot. Rotate through the backlog after successful runs. Only explicitly proposed, unchanged cold candidates can move to `archive/` via `dream-operations.ts`. Never overwrite a destination or weaken protected paths. Full snapshots still validate changes; limiting the prompt does not guarantee agent completion.

## Contention and partial progress

Retry lock contention with jitter and requeue only a failed acquisition. Recheck the exact exclusive backup and source before unlinking, and remove newly created backups if pre-unlink validation fails; external races after the last check remain possible. Reserve newest slots separately from rotating history. Clear all prior dirty mutations when one batch covers every active topic; otherwise advance at least the batch size so partial or noop runs converge without wiping a large backlog. Retain prior session fingerprints across baseline commits and skip vanished transcripts. The next scheduler scan includes the previously excluded session even before the watermark.

## Acceptance

Use isolated stores to verify concurrent merges, failed reads, committed versus discarded delivery, fresh and old entries surviving truncation, bounded selection, and archive collisions, drift and symlinks. No live memories or team files are modified during tests.
