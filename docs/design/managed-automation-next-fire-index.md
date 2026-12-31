# Managed automation next-fire index

[简体中文](managed-automation-next-fire-index.zh-CN.md) | [English](managed-automation-next-fire-index.md)

- **Status:** T1 implemented and locally verified
- **Scope:** Reduce candidate discovery work for fixed-interval Managed automation schedules by maintaining a nullable UTC `next_fire_at` hint.
- **Verification:** MySQL 8.4.6 / READ-COMMITTED, JDK 21; 100,000 schedules with 100 due rows returned all 100 due rows on the first page in 1.56–2.69 ms median across the four tested sizes.
- **Non-scope:** `/loop` self-paced wakeups, firing-occurrence recovery, model/runtime capacity, shard ownership, and public API changes.

## Review corrections

Guard both coverage and blocking writes by the definition revision observed under the lease. Query due and uninitialized definitions separately, interleaving one initialization per ten candidates and borrowing unused capacity in both directions. Jump over nonmatching cron fields without crossing zone transitions; retain the UTC slot predicate as the final authority. Test stale writes, saturated pages, sparse dates and DST boundaries independently of the prefilled benchmark.

## 1. Problem and evidence

The T0.1 MySQL baseline on 8.4.6 measured the current `findArmed` query with 100 due definitions ordered behind non-due definitions. Median first-page latency was 3.01 ms at 100 schedules, 7.21 ms at 1,000, 48.98 ms at 10,000, and 674.84 ms at 100,000. At the three larger sizes, the first page contained zero due definitions. The current query orders by `gmt_modified, schedule_id` and has no due-time predicate.

## 2. Design

Add nullable `next_fire_at BIGINT UNSIGNED` to the V28 schedule projection and include it in the schedule scan index. It stores the next canonical UTC minute slot after the scanner's covered watermark, not business state. `NULL` means the hint has not been initialized or must be recomputed.

After the equality keys `state` and `is_enabled`, the index follows the due page order `(next_fire_at, schedule_id, tenant_id)`, with `lease_until` last. The continuation query compares each key explicitly so MySQL can start at the cursor even when many schedules share a slot. The tenant key breaks ties between schedules with the same ID.

When both groups have work, a page of two to nine candidates reserves one place for initialization. A one-place page alternates priority between due work and initialization on successive scans. Either group can fill unused places.

`findArmed(now, limit)` admits a row when its hint is null or no later than `now`, while retaining the existing live/enabled/unblocked/lease predicates. `findFiringSchedules` remains independent so disabled or retired definitions with an unresolved firing occurrence continue recovery.

The scanner computes the hint with the existing Java cron evaluator and its DST semantics. It does not compute the value in SQL or by adding a fixed period. After the current window is decided and the watermark coverage boundary is derived, it finds the first slot strictly after that boundary. The fenced write updates watermark and hint together when possible; stale owners cannot update either field.

## 3. Lifecycle rules

| Event                                            | Hint behavior                                    | Watermark behavior     |
| ------------------------------------------------ | ------------------------------------------------ | ---------------------- |
| New projection                                   | `NULL`; first scanner work lazily initializes it | Existing initial value |
| Existing projection with unchanged cron/timezone | Preserve hint                                    | Preserve               |
| Cron/timezone change                             | Reset `armed_at` to `now` and hint to `NULL`     | Do not rewind          |
| Disable                                          | Set hint to `NULL`                               | Preserve               |
| Re-enable                                        | Set `armed_at` to `now`, hint to `NULL`          | Preserve               |
| Block                                            | Set hint to `NULL`                               | Preserve               |
| Retire                                           | Set hint to `NULL`                               | Preserve               |
| Gate/catch-up/goal change                        | Preserve hint unless cron/timezone also changed  | Preserve               |

Resetting `armed_at` on cron/timezone changes prevents a new definition from replaying slots covered under an earlier definition while retaining the monotonic watermark and fence.

The search covers a full 400-year Gregorian cycle, with one extra day for UTC offset changes. A weekday constraint on February 29 can put two slots 28 years apart, as in `0 0 29 2 */7` between 2032 and 2060. The scanner skips unselected months while still checking every offset transition. If the full search finds no slot, the scanner leaves the hint null and records a durable blocking reason.

## 4. Correctness invariants

1. `next_fire_at` is an optimization hint. A null or stale hint must cause extra work, never suppress an occurrence that the existing watermark/window semantics would admit.
2. `findFiringSchedules` is never filtered by `next_fire_at`.
3. Watermark coverage, lookback, catch-up, overlap, occurrence uniqueness, lease and fence semantics remain unchanged.
4. The next slot is a whole-minute UTC epoch value found through `CronSlots.isSlot`, preserving timezone, DST gap, and DST fold behavior.
5. A row with an existing watermark and null hint is eligible for lazy initialization.
6. A lost fence prevents both the watermark and hint update by the old owner.
7. Retiring a schedule does not delete occurrences or prevent an existing firing occurrence from being re-driven.

## 5. Files and tests

Production changes are limited to the V28 schema, schema projection, ledger contract/row mapper/query/store, `CronSlots`, and `AutomationScanner`. The public automation models and routes do not expose the internal hint.

Add focused tests for:

- next-slot calculation, including DST gap/fold;
- future hint exclusion, null lazy initialization and mixed-page fairness (90 due and 10 uninitialized rows when both queues are full);
- watermark plus hint fenced update and stale-owner refusal;
- cron/timezone reset, disable/re-enable, block and retire;
- catch-up advancing the hint after the covered boundary;
- firing recovery remaining visible when the hint is null or in the future;
- T0.1 MySQL candidate discovery showing due rows on the first page after the hint is populated.

On local MySQL 8.4.13, `EXPLAIN ANALYZE` for 100,000 live, enabled, unleased schedules due at the same minute showed a table scan and sort for the original 100-row first page. Reordering the index alone still read 90,101 rows for the page after `schedule-90000` with the row-value comparison. With the explicit comparisons, both pages read 100 rows using the due index without a sort. The first page also read 100 rows when only 100 schedules were due. These counts describe the due query in this fixture. Filtering leased or blocked rows can require additional reads.

With all 100,000 hints set to null in the same fixture, initialization originally read and sorted all candidates to return the ten least recently modified schedules. The initialization index orders the null range by `gmt_modified`, `schedule_id` and `tenant_id`. The query read ten rows without a sort and preserved the oldest-first policy. Lease writes that change the modification time also maintain this index.

For 100,000 `firing` occurrences across 10,000 tenants, the covering index on `(outcome, tenant_id, gmt_create, next_retry_at)` let MySQL aggregate in tenant order without a temporary table. Counting pending and retryable work still reads every matching index entry.

## 6. Schema policy

Apply the additive V28 migration before enabling the updated scanner. V1 and its digest remain frozen. Existing rows start with a null hint and are initialized on scan. Drain old writers before enabling new scanners: old writers cannot invalidate a computed hint when a definition changes.

## 7. Acceptance criteria

- Existing automation focused tests pass without changing their user-visible semantics.
- Real MySQL proves a future-hint schedule is not returned and a null-hint schedule is returned once for initialization.
- After initialization, a 100,000-schedule dataset with 100 due rows returns the due page without scanning non-due rows into the first page, subject to `EXPLAIN` verification.
- Existing firing recovery and fence/crash tests remain green.
- No public API field, external dependency, or separate scheduler is introduced.
