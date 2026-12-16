# Hosted Session restore from a recovery image and journal tail

[English](2026-12-14-hosted-recovery-image.md) | [简体中文](2026-12-14-hosted-recovery-image.zh-CN.md)

Status: implemented for [#20068](https://github.com/QwenLM/qwen-code/issues/20068) behind the Harness setting `QWEN_HOSTED_RECOVERY_IMAGE`, which is off by default. The cloud capacity figures are estimates until the cloud benchmark below measures them; a local benchmark has measured the restore path alone.

## Problem and evidence

A Hosted cold open reads the whole private journal from revision zero. Each transaction is base64-decoded, hashed, split into record lines and strictly parsed. Its events digest and commit digest are then recomputed before the authority rebuilds its indexes. The cost grows with history. The issue requires 4 cold opens per second with 20% main-thread headroom, which leaves a budget of 0.200 s of main-thread CPU per open.

The latest same-instance measurement ran `main@d7328c6c5c1` (with #20423) at 160 seed Turns and 4 offered opens/s ([comment](https://github.com/QwenLM/qwen-code/issues/20068#issuecomment-7697168216)):

| Harness runtime                                     | Net main-thread CPU per open | Pending claims at window end | Steady event-loop utilization P50 |
| --------------------------------------------------- | ---------------------------: | ---------------------------: | --------------------------------: |
| Node 22.22.3                                        |                     230.0 ms |                           22 |                             96.3% |
| Node 22.22.3 + `--experimental-async-context-frame` |                     220.0 ms |                            6 |                             94.0% |
| Node 24.22.3                                        |                     221.1 ms |                           14 |                             97.8% |

Every arm exceeded the budget and its claim queue grew. V8 sampled GC per open was 31.5 ms at 68 Turns and 285.6 ms at 1,000 Turns on Node 22, and profiles suggest that this time is not part of the CPU figure ([analysis](https://github.com/QwenLM/qwen-code/issues/20068#issuecomment-7690868592)). #20485 and #20567 cut the per-event cost of the journal read. By estimate they save about 20 ms per open at 160 Turns, which leaves full replay at the budget with no headroom.

These figures also depend on how many Sessions the Harness holds. When the profile windows behind the GC figures opened, the process held an estimated 716 to 851 Sessions. Every young-generation GC walks every old-generation page, so a larger resident heap raises the cost of every open. Locally, CPU per cold open of a 16,384-event Session rose from 585 ms with 20 resident Sessions to 1,323 ms with 300, at 2.8 GiB of heap ([residency analysis](https://github.com/QwenLM/qwen-code/issues/20068#issuecomment-7720698274)).

The existing native snapshot ([PR2](2026-10-26-managed-native-journal-snapshots.md), [PR3](2026-10-26-managed-http-snapshot-recovery.md)) does not help. Its `committed-prefix-v1` payload is a lossless copy of every transaction, and the Harness decodes each one through the same strict path as a full replay. Those designs defer a compact format to a later design; this is that design. No Hosted code path publishes native snapshots, and the cloud baselines had none.

## Goals and non-goals

Goals:

- Restore a Session to the same authority state as a full replay, while reading and validating only one recovery image and the contiguous journal tail after it.
- Bind the image to the Session identity, covered journal revision, committed sequence, activation epoch, latest execution checkpoint and commit digest anchor. Keep writer-generation fencing, ordered replay, exactly-once settlement and public completion unchanged.
- Keep full replay as the compatibility path, and keep the complete journal throughout rollout.
- Bring 160-Turn Sessions under the 0.200 s budget at 4 opens/s with a stable claim queue, with margin for longer Sessions.

Non-goals:

- Deleting or compacting journal transactions. Every reader listed in the native snapshot design still needs the complete journal.
- Bounding authority memory. The image keeps every event the authority keeps, so its size and read cost still grow with history, only at a lower rate per event. Evicting events is #13184's authority memory window.
- Changing public message reads, the native snapshot format or execution checkpoints (`managed-checkpoint`).

## Terminology

A **recovery image** is the authority's restore input at one committed head, after the authority's own restore-time eviction. The issue calls it a recovery checkpoint. It is distinct from the execution checkpoint resource (`managed-checkpoint`), which carries Runtime receipts, and from the lossless native journal snapshot.

## Decisions

### 1. The image is the evicted journal scan, not a dump of the authority

`LocalManagedSessionAuthority.open` turns a journal scan into its state in two steps. First, when the journal supports committed-event reads and transaction lookup, as the HTTP store does, it evicts:

- the `message.delta` events of settled Turns;
- the single-event transactions that carried those events;
- ordinary transaction receipts beyond the newest 64.

It then rebuilds its indexes from the retained events: event IDs, latest events by kind, receipts by execution call, checkpoint sequences, domain and extension records, Actions, Hook keys and continuations.

The image stores the result of the first step and nothing from the second:

- the Managed header;
- the retained events, in sequence order;
- the retained receipts, in commit order: every extension transaction, the single-event transaction of every retained delta, and the newest 64 of the other ordinary transactions;
- the scan counters: committed sequence, last commit digest, last record UUID, current activation, committed and header byte lengths, and the counts of foreign and engine records;
- the facts that eviction would otherwise lose: whether deltas or transactions were evicted, the first streamed delta sequence of each message, the evicted delta with the highest sequence, and the activations installed by `installActivation` receipts;
- the eviction parameter it applied (`maxOrdinaryTransactions`);
- the journal revision anchors, one per 64 revisions, so that committed-event reads after restore do not start from revision zero.

The authority then rebuilds its indexes with the same code as a full replay. The image therefore carries no private TypeScript object layout, and index changes need no image change. Restore merges the image with the tail and applies eviction again; this gives the same result as evicting the full history:

- a delta the image kept because its Turn was unsettled is evicted once the Turn's `turn.settled` arrives in the tail;
- the facts merge by union, by the minimum first sequence, and by the highest-sequence evicted delta;
- the image keeps the receipts of retained deltas beyond the 64-receipt bound, because restore evicts them once their Turn settles in the tail. The newest 64 of the other ordinary receipts of the image plus the tail are then the newest 64 of the full history.

Restore and the image builder share one eviction function. Tests restore from an image at every revision of several histories, and from images chained over a tail, and compare a fingerprint of every authority field with a full replay.

### 2. The writer that owns the head builds the image; the Store binds it

Only the Harness knows the authority's eviction rules and event semantics. A Store-built image would duplicate them in Java. The current writer therefore builds the image and uploads it, and the Store binds it to a head that the writer's fence and a compare-and-set check prove. This departs from the native snapshot rule that callers cannot upload authority state, for derived data only: the Harness already writes every journal record byte, and the image never replaces them.

The journal handle builds the image. It keeps the evicted scan it restored and records each transaction it commits. Just before the writer seals, when the tail since the newest image has at least 64 transactions, it folds them into a new image and publishes it. Publication must come before the seal, because the Store accepts it only from a live writer. At that point the head is final and no append is in flight, so the compare-and-set normally succeeds; it fails only if the lease lapsed and another writer took over. An abort or a failed settlement seals without publishing. So does a writer whose append outcome had to be settled by reading the head, because it no longer knows that transaction's records. The next cold open then reads the image and an empty tail. A Session that never seals or crashes keeps its older image and a longer tail. Publication is a single best-effort attempt with a budget of 2 seconds plus 1 second per 2 MiB of image, about 6 seconds at the 8 MiB cap and well under the Store request timeout: a skipped, failed or unanswered publication delays the seal by at most that budget. The Session lock on the Store orders a publication still in flight when the seal is sent. Committed first, it covers the head the seal closes; read after the seal, it is refused, because a sealed head has no live writer. Sessions without an image restore by full replay once and then publish at their next seal, so no backfill job is needed.

### 3. Store contract

The new internal Session-scoped routes require the same tenant, Workspace and live writer credentials as journal reads:

| Method | Suffix under `/internal/managed-session-store/v1/sessions/{sessionId}` | Behavior                                                                                    |
| ------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| POST   | `/recovery-images:publish`                                             | Bind an image to the writer's exact committed head and drop the Session's older image.      |
| GET    | `/recovery-images/{imageId}`                                           | Read the image bytes.                                                                       |
| GET    | `/restore?includeRecoveryImage=true`                                   | Return the frozen head plus the newest eligible image descriptor, omitted when none exists. |

A writer grant advertises these routes with `recoveryImages: true`. The image travels base64-encoded in the publish request itself and is capped at 8 MiB, the Store's transaction limit. Splitting it into resource parts would need OSS above the inline limit, and a sweep for parts orphaned by an interrupted publication; one request needs neither. The publish request names:

- the image ID and the Workspace;
- the writer ID and generation;
- the expected journal revision, committed sequence, last commit digest, activation epoch and latest execution checkpoint;
- the image format and schema version, its byte length and SHA-256, and its bytes.

The Store keeps images in a dedicated table, `ma_recovery_image`, not under resource owner pins: the resource collector reclaims resources only for permanently retired Sessions, so an image superseded in a live Session would never be reclaimed. In one transaction the Store checks the writer fence, a ready recovery status, and that the head equals all five expected fields. It then inserts the image and deletes the Session's other images. Retrying an image ID with the same binding returns the original descriptor; reusing it for another binding conflicts. Publishing consumes no journal revision or sequence.

Selection freezes the restore head and returns the newest image whose covered revision is at or below it, in the exact Session scope, while the Session is active, ready and uncompacted. An image stays readable after writer takeover. The Harness ignores the image when the Store also returns a native snapshot; no Hosted code path publishes native snapshots.

Only the newest image is kept. The Harness never falls back to an older image, so an older one would have no reader. Permanent Session retirement deletes the Session's images, and retirement completion checks that none remain.

### 4. Restore algorithm

1. Acquire the writer and read `/restore` with `includeNativeSnapshot=true`, and with `includeRecoveryImage=true` when the setting is on.
2. Validate the descriptor: a supported format and schema version, coverage between 1 and the frozen head, a committed sequence and activation epoch no greater than the head's, and a byte length within the cap.
3. Read the image bytes and check their length and SHA-256 against the descriptor. The image's Session key and binding fields must equal the descriptor, and its eviction parameter must equal the authority's default of 64.
4. Parse the image. Every event goes through the existing event parser and its field checks, and every receipt through the stored-transaction checks. Check internal consistency:
   - event sequences increase and end at or below the committed sequence;
   - receipt ranges lie within it;
   - the counters equal the descriptor's binding fields.
5. Read the transactions after the covered revision through the frozen head with the existing strict path. The first tail transaction must name the image's last commit digest as its previous commit digest and start at the next sequence. Activation epoch and execution checkpoint continuity carry over from the image.
6. Scan the tail starting from the image's state, merge it with the image, and require the merged position to equal the frozen head, as full replay does.
7. Hand the scan to the authority without reading the head again, as full replay does: every tail page and every later append carries the writer fence. Native snapshot restore rereads the head because its page reads can be long.

### 5. The image's digest chain is not re-verified

The issue asks whether the image re-verifies the digest chain. Proposed: it does not. The tail keeps the full checks.

- The image is accepted as a unit. Its SHA-256 must match the descriptor that the Store recorded under the publishing writer's fence and the head compare-and-set. Every event and receipt passes the existing field checks, and the authority's own recovery-fact validation runs as in a full replay.
- Each tail transaction keeps its record digest check, strict line parse, events digest and commit digest. The tail chains to the image through the image's last commit digest, which the descriptor binds to the head that the Store checked at publication.

The digest chain detects journal bytes that changed after commit. The image digest detects the same for the image. Re-verifying the chain inside the image would re-check the publishing writer's own computation, and the image omits evicted transactions, so it could not reach genesis anyway. Errors in the Harness's own logic are handled by versioning and shadow verification instead (Rollout).

Estimated crossing points: Node 22, the cloud profile of the #20423 A/B, and the local savings of #20485 and #20567. CPU only, without GC. The model is 67.1 ms plus the slope times 8 events per Turn plus 15. At 4 opens/s the budget is reduced by 8% for the observed per-open increase under load. The slopes include about 26 µs per event that the authority spends outside the journal read.

| Restore input                                       | Slope per event | Crossing, low load | Crossing at 4 opens/s |
| --------------------------------------------------- | --------------: | -----------------: | --------------------: |
| Full replay                                         |         ~101 µs |         ~160 Turns |            ~145 Turns |
| Image of record lines, chain re-verified            |          ~79 µs |         ~210 Turns |            ~185 Turns |
| Image of record lines, chain not re-verified        |          ~58 µs |         ~285 Turns |            ~250 Turns |
| Image of parsed events with field checks (proposed) |          ~38 µs |         ~435 Turns |            ~385 Turns |

The proposed form also skips per-transaction base64, `Buffer` and line allocation, so its GC cost is expected to fall as well. The benchmark must measure that, because GC time adds to main-thread occupancy outside the CPU budget. It must also hold residency fixed, because GC cost per open grows with the resident heap.

### 6. Failure behavior

| Condition                                                                                                                                                                                          | Behavior                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| No image, an older Store, or a native snapshot in the restore response                                                                                                                             | Full replay. This is the compatibility path.                                                                              |
| An unsupported format, schema or eviction parameter, or image corruption: a length or digest mismatch, a parse failure, an internal inconsistency, or a binding that disagrees with the descriptor | Do not adopt the image. Fully replay the same frozen head and log a `recovery_image_rejected` diagnostic with the reason. |
| The first tail transaction does not chain to the image                                                                                                                                             | Same as image corruption: the image, not the journal, disagrees with the committed history.                               |
| Tail corruption: a record digest mismatch, missing revisions, or a page that ends before the head                                                                                                  | Fail closed as today. Full replay would read the same bytes.                                                              |
| Writer fence lost during recovery                                                                                                                                                                  | Fail as today. Nothing is published or appended.                                                                          |

Native snapshots fail closed once one is selected, because their pages are the history itself. An image is derived data, and the journal it derives from is complete and verifiable during rollout. Falling back to full replay of the same frozen head therefore cannot restore a different state. A rejected image stays selectable until a newer image supersedes it, so a systematic fault shows up as a sustained diagnostic rate and full-replay cost, not as a wrong restore.

### 7. Fencing and exactly-once behavior are unchanged

The image changes only how the scan is assembled. Command replay, receipt lookup for commands older than the receipt window, settlement, public completion and lease takeover keep their current code paths. They already handle evicted receipts through `lookupTransaction`. The authority's commit proof check at takeover compares the merged scan's committed sequence and last commit digest, which the image and tail carry exactly.

## Compatibility, rollout and rollback

| Store | Harness | Result                                                                                                                                           |
| ----- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Old   | Old     | Unchanged.                                                                                                                                       |
| New   | Old     | The old Harness never asks for an image and publishes none. Full replay.                                                                         |
| Old   | New     | The grant does not advertise `recoveryImages`, so the Harness publishes nothing, and `/restore` returns no image, so restore does a full replay. |
| New   | New     | Images are published at seal and read at cold open.                                                                                              |

Rollout follows the values of the Harness setting `QWEN_HOSTED_RECOVERY_IMAGE`. Unset, the Harness neither asks for nor publishes images. Every value publishes at seal.

1. Deploy the Store routes, storage and selection.
2. `publish`: publish images; restore stays a full replay.
3. `shadow`: on every cold open, also restore from the image, compare it with the full replay of the same head, use the full replay, and log `recovery_image_shadow_mismatch` with the first field that differs. The comparison covers the evicted scan: events, receipts and their order, counters and eviction facts. This catches Harness logic errors that the image digest cannot.
4. `read`: restore from the image, once shadow mode shows no mismatch across the benchmark cohorts and a production soak.

Rollback unsets the setting, which returns restore to full replay. Existing images are ignored and the journal is intact. A Harness change that alters eviction or the meaning of any image field must bump the image schema version. Older images are then ignored and restore uses full replay until the next seal publishes a new one.

## Validation and acceptance

Correctness:

- Parity: for every fixture, an image at several revisions plus its tail restores the same authority fingerprint as full replay. The fixtures include sparse post-#19975 Sessions, legacy delta Sessions, an unsettled Turn at the image boundary, extension and domain records, and more than 64 ordinary transactions.
- Combinations of old and new Store and Harness from the compatibility table.
- Publication that fails or is interrupted before its transaction commits. Reopening sees the older image or none, and the seal is not delayed.
- Publication that the Store never answers, before or after its transaction commits. The seal is sent within the publication budget, and reopening sees the older image or the new one.
- Stale writer or generation, a head that moved between upload and publish, ID reuse for another head, and wrong scope.
- Writer takeover during an image restore, and a takeover that reads an image the previous writer published.
- Repeated delivery of a previously settled Turn after an image restore. It must replay the original outcome with one settlement and one public completion.
- Every corruption and discontinuity row of the failure table, including a tail whose first transaction does not chain to the image.

Capacity, extending the verification plan in the issue to the latest comment's criteria:

- Arms on one revision that includes #20485 and #20567, the same hosts and the same runtime: full replay against image restore.
- Every window starts from a recorded resident state: a fresh Harness process, or the same number of warmed resident Sessions in every arm. It reports `heapUsed` and the resident Session count at its start and end. Windows with different resident states are not compared.
- Cohorts of 68 and 1,000 Turns at low load, and 160 Turns at 4 offered opens/s.
- Report per open: net main-thread and Java CPU, V8 sampled GC, `loopBusyMs`, image bytes, tail transactions and bytes, and records decoded. Report the Harness CPU and bytes of each publication at seal. For the 160-Turn window, report maximum claim wait, pending claims per 30-second bucket, steady completion rate, event-loop utilization P50/P95, and reconciliation of every accepted Turn.
- Acceptance: at 160 Turns and 4 opens/s, image restore stays at or below 0.200 s of main-thread CPU per open, its pending claims do not rise across the final buckets, its completion rate matches the offered rate, and every Turn reconciles with one settlement and one public completion.

### Local benchmark

The local benchmark ran the bundled Harness on Node 22.22.3 and ARM64 Linux. An in-process Store stub served pre-encoded responses, so the figures include no SQL or transport cost. The fixture holds sparse Hosted Turns with the eight-event mix of the #20068 retest, written through the HTTP journal client. Each timed open acquires the writer, reads `/restore`, reads the journal or the image and its tail, and opens the authority. Times are main-thread medians of 15 interleaved rounds after warm-up; the stub has no I/O waits, so wall time equals main-thread time. At every point the image restored the same authority fingerprint as full replay.

| Turns | Events | Full replay | Image, no tail | Image, 63-transaction tail | Image size | Publication at seal |
| ----: | -----: | ----------: | -------------: | -------------------------: | ---------: | ------------------: |
|    68 |    546 |     17.6 ms |  3.3 ms (5.3×) |              5.9 ms (3.0×) |    0.38 MB |              2.7 ms |
|   273 |  2,186 |     62.8 ms | 10.3 ms (6.1×) |             13.3 ms (4.8×) |    1.51 MB |              9.3 ms |
| 1,000 |  8,002 |    224.6 ms | 35.6 ms (6.3×) |             38.5 ms (5.8×) |    5.49 MB |             33.0 ms |
| 1,400 | 11,202 |    322.1 ms | 51.5 ms (6.3×) |             54.1 ms (6.0×) |    7.70 MB |             50.1 ms |

- At 1,000 Turns, garbage collection during the open fell from 20.8 to 2.6 ms, and response bytes from 20.8 to 5.5 MB.
- Shadow mode costs a full replay plus about 20%, for example 267 ms at 1,000 Turns.
- Publication runs once per seal, and only after at least 64 new transactions. A seal without publication took 0.3 ms.
- The timed opens exclude the model history projection and the first model request, which a cloud cold open also pays. The cloud benchmark above remains the acceptance test.

## Risks

- The image is derived state written by the Harness. A logic error would restore a wrong state that the digests cannot detect. Mitigations: the image reuses the authority's own index rebuild; it carries a strict schema version; shadow verification runs before reads are enabled; and the complete journal stays available for fallback and rollback.
- Image size and read cost still grow with history. The estimated ceiling is about 385 Turns at 4 opens/s. Longer Sessions need event eviction (#13184).
- Each publication writes the whole image. The 64-transaction threshold amortizes the cost, which the local benchmark measured at 2.7 ms for 68 Turns and 50 ms for 1,400 Turns.
- Selection adds one indexed query to `/restore`, and each Session stores at most one image.
- Images over 8 MiB are not published. At the 687 bytes per retained event that the local benchmark measured, that is about 1,500 sparse Turns; such Sessions restore by full replay until compression or event eviction (#13184) raises the limit.
- Resident Sessions tax every open, for full replay and image restore alike. The image lowers allocation per open, and so the number of young-generation GCs per open, but the Session cap and idle seal remain a separate capacity lever. The ceiling estimates in decision 5 come from windows whose residency was not controlled.

## Open questions

- Should the publication threshold be 64 transactions or a byte size? Should long-running Sessions also publish without sealing?
- Should native snapshot selection be retired once images are enabled? No Hosted code path publishes native snapshots.
