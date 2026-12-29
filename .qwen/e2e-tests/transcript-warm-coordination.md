# Cross-process turn navigation after native restore

1. Use a disposable runtime and workspace, two local processes and the platform session scanner. Keep native select, native indexing and disk persistence enabled. Use only generated JSONL with linked user and assistant records and distinct turn IDs.
2. In the first process request a recent restore, then request live turn navigation in the second process while the first is indexing. Record scanner starts and projection mode. Verify turn IDs, count and previews against a cold read. The second process should hit the published projection without starting another scan for the same snapshot.
3. Repeat in fresh runtimes with two 100 MiB, 800-turn transcripts. Alternate ABAB, BABA and ABAB, switching when the last target message appears. Pair each load with the matching server timing. Compare click-to-message latency and duplicate scan counts against the base revision.
4. Cancel a waiting request or interrupt the producer. Check that cancellation detaches the waiter, a failed publication falls back normally and a new snapshot or frozen cursor does not wait for the old build. Keep real user runtimes untouched.
