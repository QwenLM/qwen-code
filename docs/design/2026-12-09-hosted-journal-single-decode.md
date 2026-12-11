# Hosted Journal Restore: Decode Each Record Once

[English](2026-12-09-hosted-journal-single-decode.md) | [简体中文](2026-12-09-hosted-journal-single-decode.zh-CN.md)

Status: Implemented, 2026-12-10. Proposed 2026-12-09. §1.1 was measured on `main` at `5b5bed0a74`, which includes [#19729](https://github.com/QwenLM/qwen-code/pull/19729), and §1.2 adds the cloud profile at `62ebad0564c`. This is the "remove the repeated checks" step of [#19732](https://github.com/QwenLM/qwen-code/issues/19732). It was built because the dual-host retest with #19729 still missed 4 cold Turns/s.

## 1. Problem

One Hosted Harness sustains 3 cold Turns/s, and its main thread is the limit ([#19732](https://github.com/QwenLM/qwen-code/issues/19732)). Before #19729, the cloud V8 profile put about 72% of non-idle main-thread time in stacks under `readJournal`. That is roughly 0.245 s of the 0.34 s of main-thread CPU each cold open cost.

#19729 made one record check cheaper. The restore still processes each record three times, and it computes each commit marker's digest twice:

1. The reader parses each line into JSON (`parseManagedSessionRecordJson`).
2. `describeTransaction` copies each record through `JSON.stringify` and `JSON.parse`. It then parses the copy's event, header or commit marker to compare the transaction with the Store's metadata.
3. `scanManagedSessionJournalLines` parses the same event, header or commit marker again from the original record. It also walks every event once more inside `managedSessionEventsDigest`.

Steps 2 and 3 call the same parse functions on equal data in the same process. The second call cannot find anything the first missed.

### 1.1 Local measurement

The fixture is the Hosted store test's fake Store with 1,021 appended messages: 1,023 transactions, 2,046 lines, 1,022 events, 1,022 commit markers and 1.67 MB of records. It is close to the cloud fixture, whose Sessions hold 1,023 events each. `journal.read()` was profiled for 20 reads at a 100 µs sampling interval, in three runs. The shares below are inclusive shares of non-idle samples, and the runs agreed within about one percentage point. Median CPU for one `journal.read()` was 95, 104 and 119 ms in the three runs, on a shared machine.

| Work during one restore                                        | Share of restore CPU | Repeats earlier work |
| -------------------------------------------------------------- | -------------------: | -------------------- |
| Decode lines: duplicate-key scan, `JSON.parse`, finite numbers |                  14% | No                   |
| `describeTransaction`, total                                   |                  34% |                      |
| – copy every record through `JSON.stringify` + `JSON.parse`    |                   9% | Yes                  |
| – parse events                                                 |                  12% | No (first parse)     |
| – parse commit markers                                         |                   4% | No (first parse)     |
| – commit marker digest (`managedToolDigest`)                   |                   6% | No (first time)      |
| `scanManagedSessionJournalLines`, total                        |                  35% |                      |
| – parse events again                                           |                  12% | Yes                  |
| – parse commit markers again                                   |                   4% | Yes                  |
| – commit marker digest again                                   |                   6% | Yes                  |
| – events digest: structural walk over events already parsed    |                 5–6% | Yes                  |
| – events digest: canonical encoding and SHA-256                |                  ~6% | No                   |
| Base64 decode, transaction SHA-256, page JSON and the rest     |                 ~17% | No                   |

The rows marked "Yes" add up to about 35% of restore CPU, roughly 33–42 ms locally.

### 1.2 Cloud profile

The [dual-host retest](https://github.com/QwenLM/qwen-code/issues/19732#issuecomment-7576835375) on `main` at `62ebad0564c`, which includes #19729, still missed the 4 cold Turns/s step. Each cold open cost 0.303 s of main-thread CPU, and stacks containing `readJournal` held 72.9% of non-idle main-thread time, about 0.221 s. The V8 profile of its 4/s run splits `readJournal` this way:

| Work during one restore                                     | Share of `readJournal` | Repeats earlier work |
| ----------------------------------------------------------- | ---------------------: | -------------------- |
| Decode lines                                                |                  15.2% | No                   |
| `describeTransaction`, total                                |                  34.6% |                      |
| – parse events                                              |                  13.5% | No (first parse)     |
| – commit marker digest                                      |                   7.7% | No (first time)      |
| – copy every record through `JSON.stringify` + `JSON.parse` |                   7.0% | Yes                  |
| – parse commit markers                                      |                   5.2% | No (first parse)     |
| `scanManagedSessionJournalLines`, total                     |                  40.3% |                      |
| – parse events again                                        |                  13.2% | Yes                  |
| – events digest: structural walk                            |                   9.3% | Yes                  |
| – events digest: canonical encoding and SHA-256             |                    ~5% | No                   |
| – commit marker digest again                                |                   6.2% | Yes                  |
| – parse commit markers again                                |                   5.1% | Yes                  |
| Base64 decode, transaction SHA-256 and the rest             |                   ~10% | No                   |

The rows marked "Yes" add up to about 41% of `readJournal`, about 0.09 s per cold open.

These shares include a cost that only the bundled CLI has. It is built with esbuild's `keepNames`, which defines the name of every named closure each time the closure is created. That took 19% of `readJournal`, mostly inside the JSON value walk, and Vitest runs never show it. [#19821](https://github.com/QwenLM/qwen-code/pull/19821) removed the walk's share, which cut the bundled local restore in §9 from 99.7–100.5 ms to 75.2–80.0 ms. Local measurements for this design therefore run bundled code.

## 2. Current state: what each layer checks

| Check                                                                                      | Reader decode | Transaction check | Scan |
| ------------------------------------------------------------------------------------------ | :-----------: | :---------------: | :--: |
| UTF-8 byte cap per line (1 MiB), duplicate keys, nesting depth, valid JSON, finite numbers |      Yes      |         –         |  –   |
| Byte cap after `JSON.stringify` (1 MiB)                                                    |       –       | Yes (on the copy) |  –   |
| JSON value walk, event / header / commit marker schema, ids, session key                   |       –       |        Yes        | Yes  |
| Genesis is exactly the engine record and the header                                        |       –       |        Yes        |  –   |
| Events then exactly one commit marker; envelope `sessionId` matches                        |       –       |        Yes        |  –   |
| Activation epoch, latest checkpoint, refs agree; descriptor equals the Store's row         |       –       |        Yes        |  –   |
| One header, before any event, at most 64 KiB; no unknown subtype after the header          |       –       |         –         | Yes  |
| Sequences contiguous; marker covers the pending events; marker chains to previous digest   |       –       |         –         | Yes  |
| `eventsDigest` equals the digest of the pending events; checkpoints cover committed        |       –       |         –         | Yes  |
| Activation state, committed transactions map, byte accounting                              |       –       |         –         | Yes  |

The transaction check is `describeTransaction` plus the comparison with the Store's row that follows it.

Only the third row runs more than once: twice for headers and commit markers, and three times for events, the third inside the events digest. Every other check belongs to exactly one layer. This design removes the repeats and keeps every check except the one in §6.1.

## 3. Goals and non-goals

Goals:

- On the Hosted restore path, each record is parsed into a typed value once, and each commit marker digest is computed once.
- Every check in §2 still runs before `readJournal` returns, except the size check after re-serialization (§6.1).
- The refusal set stays the same, except the one case in §6.1. Messages stay the same, except the cases in §6.2.
- The Hosted reader and the byte scan (local files, `maxBytes` reads) share one decode function.

Non-goals:

- Moving decode to a worker thread. That is the next step in #19732 if this is not enough.
- The write path (`commitBody`), `readCommittedEvents`, `lookupTransaction` and `readOnlyManagedSessionSnapshot`. They keep their own decoding.
- The Store protocol, the Java side and any limit in `MANAGED_SESSION_LIMITS`.

## 4. Design

### 4.1 Decision: which layer is the authority

The triage on #19732 asked which layer must stay the authority once the repeated checks are gone. Each kind of check gets exactly one owner:

- **Record validity** belongs to one decode function in `managed-session-storage.ts`, the module that owns the journal format: `decodeManagedSessionJournalLine(text, intern)`. It runs `parseManagedSessionRecordJson`, then the typed parser for the line's subtype: `parseManagedSessionHeader` (after the 64 KiB header cap), `parseManagedSessionEvent` or `parseManagedSessionCommitMarker`. For a commit marker it also computes the commit digest. Lines of other subtypes are marked foreign, and their bodies are not parsed, as today. On the restore path, every record passes through this function once, before any other code reads it.
- **Transaction integrity against the Store's metadata** belongs to `describeTransaction`, which on the read path takes decoded lines.
- **Journal integrity** belongs to the scan, which takes decoded lines.

Only the decode function can produce a decoded line. The type carries a module-private `unique symbol` brand, so a caller that hands raw objects to the scan or to the read-side `describeTransaction` gets a type error. A later change cannot quietly skip record validation on this path.

The scan does not keep its own independent parse. Both parses would run the same function on the same bytes in the same process. A second parse could only catch the value changing between the two, and §4.5 rules that out.

### 4.2 Restore path after the change

For each transaction on a page:

1. Base64 decode, then check the byte length and the record SHA-256 against the Store's row. Unchanged.
2. Decode each line once, with one interner for the whole read. The native snapshot prefix goes through the same step.
3. Describe the transaction from the decoded lines. No `JSON.stringify` / `JSON.parse` copy. Every transaction-level check in §2 still runs.
4. Compare the descriptor with the Store's row. Unchanged.

After the last page, the scan runs over the decoded lines. It does not parse. It takes the header, events, marker and commit digest from each line and runs every journal-level check in §2.

`describeTransaction` keeps its current signature and `envelope` copy for the write path (`commitBody`), whose records are caller objects that may not be plain JSON. The read path calls a variant over decoded lines. Both share the code that builds the descriptor.

### 4.3 Events digest

`managedSessionEventsDigest` walks the event array before its canonical encoding. That walk refuses non-JSON values and bounds how far shared references can expand an encoding. Events from the decode function need neither:

- Every value in them came from `JSON.parse` and passed the event schema.
- The only shared objects are interned session keys and subjects: small objects with nothing shared inside them. Each is equal to the value its record held, so sharing cannot make the encoding longer than the events would encode to unshared.

An internal variant for decoded events skips the walk. It keeps the canonical encoding, the SHA-256, the event count bounds and the check that the encoding fits in `maxTransactionBytes`. The exported function is unchanged for writers.

### 4.4 Byte path

`scanManagedSessionJournal(bytes, sessionKey, maxBytes)` splits the text as today. The scan decodes each complete line with the same function as it reaches it. A torn final line is still counted as uncommitted and not parsed. Local file journals keep parsing each line once. A Hosted read with `maxBytes` keeps scanning the bytes after the per-transaction step, as today. No production caller passes `maxBytes`.

### 4.5 Ownership of decoded values

Decoded lines are created inside `readJournal` and stay local to it until the scan has returned. No other code holds a reference to them in between. The objects the scan returns are the same kind it returns today: values built by `parseManagedSessionEvent`.

## 5. Expected effect

- Locally, `journal.read()` on the bundled code fell by about 35% (§9).
- In the cloud, by the shares in §1.2, removing the repeated rows saves about 0.09 s per cold open. Main-thread CPU per cold open would fall from 0.303 s to about 0.213 s, about 4.7 cold opens/s on one thread. #19821, which the profiled build did not include, removes the wrapper cost from the single remaining pass, about 0.018 s more, for about 0.195 s and 5.1/s.
- The 4/s step needs less than 0.25 s per cold open just to keep up. The cloud retest measured 0.199 s (§9).
- The earlier projection here scaled local savings to the cloud in proportion, and the retest showed that does not hold. #19729 cut local restore CPU by about a third, but main-thread CPU per cold open only fell from 0.336 to 0.310 s, because local runs did not apply `keepNames`.

## 6. Behavior changes and risks

### 6.1 One narrower refusal

Today `describeTransaction` measures each record again after `JSON.stringify` and refuses it above 1 MiB. On the read path, the decode function only measures the stored text against the same 1 MiB.

- The two sizes differ only for a number spelled in a non-canonical form. For example, `1e20` re-serializes as 21 digits. Strings never grow on re-serialization, and whitespace only shrinks.
- Writers store `JSON.stringify` output, so such a record can only come from a corrupt or hand-edited Store row. It is still held to 1 MiB of stored text and to every schema check.
- Decision, 2026-12-09: accepted. The implementation pins this case with a test. Keeping the copy on the read path instead would give up about 9%.

### 6.2 Messages

Record-level refusals come from the same parse functions with the same text, and journal-level refusals keep their line-numbered messages. Two cases change:

- On the Hosted path, a header over 64 KiB is refused during decode instead of in the final scan, with the same message, `record exceeds 65536 UTF-8 bytes.`
- Every line is now decoded before any check of its position: before the transaction check on the Hosted path, and before the scan's header and order checks on the byte path. A line that is both out of place and malformed reports the malformation instead of its position. Both versions refuse it.

### 6.3 Interning

Today `describeTransaction` parses events without interning. With one decode, it sees interned session keys and subjects. They are equal by value, and `describeTransaction` only reads them.

### 6.4 Risk: a check lost in the move

The main risk is dropping one of the checks in §2 while moving code. §9 tests each journal-level refusal on the decoded path, and its mutation check confirms that every check is covered.

## 7. Alternatives considered

- **Decode on a worker thread.** Not pursued. This moves the work instead of removing it, and it adds worker lifecycle and failure handling. An earlier version of this section said that sending the events back costs a structured clone of about the same size as decoding. A later measurement on the §1.1 fixture showed otherwise. Serializing the decoded scan in a worker took about 1.0 ms, and deserializing it on the main thread took about 1.2 ms, against 52 ms for `journal.read()` in the same run. The decoded result, about 0.66 MB, is much smaller than the transaction pages it comes from, so most of `readJournal` would leave the main thread. After this change, the main thread ran at 0.84 vCPU P95 at 4/s and saturated only at 5/s (§9), so #19732 closed without a worker. [Evaluation](https://github.com/QwenLM/qwen-code/issues/19732#issuecomment-7608363390)
- **Trust the Java Store and skip Harness validation.** The record SHA-256 only proves that the bytes match what the Store sent, not that they are valid. Moving the authority across a process boundary is rejected.
- **Merge `describeTransaction` and the scan into one pass.** The per-transaction check runs as pages arrive, so a bad page fails early and the revision anchors are recorded. Merging is a larger change, and this saving does not need it.
- **Cache validated transactions across opens by record digest.** Cold opens mostly restore different Sessions, so the cache would rarely hit, and it would cost memory and invalidation logic.

## 8. Related independent fix

Implemented with this document.

`boundedString` called `stripAnsiAndControl` on every bounded string, every id included, and compared the result. That was about 6% of restore CPU.

- Every sequence that function strips contains a C0 or C1 control character, `[\u0000-\u001f\u007f-\u009f]`, and it also removes any such character left over. So the text changes exactly when it contains one.
- `containsControlCharacters` in `textUtils.ts` searches for one with the same pattern, without building the stripped copy. A test checks that the two agree for every UTF-16 code unit.
- Measured on the §1.1 fixture, in three runs alternating with `main`:
  - Parsing every event once fell from 9.4–9.8 ms to 7.7–7.8 ms.
  - `describeTransaction` over all transactions fell from 30.0–30.8 ms to 27.1–28.0 ms.
  - The whole-restore median fell from 91.0 to 88.2 ms, which is within the run-to-run spread.
- This does not depend on the decision above.

## 9. Validation

- **Existing tests:** the corruption tests for `describeTransaction`, `scanManagedSessionJournal` and the Hosted store restore pass unchanged. The `scanManagedSessionJournalLines` test now builds its lines with the decode function, because the type no longer accepts raw records.
- **New tests:**
  - On the Hosted reader, after a rewrite that keeps each transaction consistent with its stored metadata: an event out of sequence, a commit marker off the chain, a marker past its events, a marker over other event content, and a second genesis after the header.
  - On the byte path: a line that is not a record object, a header of another session, a repeated header and an event of another session. The last two cannot reach the scan on the Hosted path, because the transaction check refuses them first. Existing tests cover a checkpoint over uncommitted events.
  - Existing tests check that the byte path and the decoded path return equal scans for the same journal.
  - The §6.1 case is pinned: the write path refuses the record and the read path accepts it.
  - A raw object cannot be passed where a decoded line is expected (`@ts-expect-error`).
- **Mutation check:** each of the 11 journal-level checks in the scan, and the header cap in the decode function, was removed in turn. Every removal made at least one managed-runtime test fail.
- **Local benchmark:** the §1.1 fixture restored through the HTTP reader against a stub Store, bundled with esbuild as the CLI is. Each figure is the median of 30 reads after 5 warm-up reads. Each range covers three alternating runs.

  | Build                      |   Merge base |  This change |
  | -------------------------- | -----------: | -----------: |
  | `keepNames` on, as shipped | 75.2–80.0 ms | 50.2–51.0 ms |
  | `keepNames` off            | 75.2–79.3 ms | 48.8–49.3 ms |

- **Cloud:** at `ba2942d2881`, which includes this change, the dual-host cold-open sweep from #19732 passed both 4/s and 5/s with the same layout and fixture. Main-thread CPU per cold open at 4/s fell from 0.260 s at `fd0b98e44f2` to 0.199 s, against the 0.195 s projected in §5. The oldest claim waited at most 0.21 s at 4/s and 2.23 s at 5/s. Stacks containing `readJournal` fell from 68.5% to 56.4% of weighted non-idle main-thread time. The build also contains #19901 and #19902, so not all of the drop in claim wait comes from this change. [Retest](https://github.com/QwenLM/qwen-code/issues/19732#issuecomment-7608100774)

## 10. Acceptance criteria

Acceptance criteria:

- On the local fixture, `journal.read()` median CPU falls by at least 25% against the merge base. Met: about 35% on the shipped build (§9).
- No refusal changes except §6.1, which a test pins.
- The managed-runtime unit tests and the Hosted integration tests pass.
- The capacity target stays in #19732: the 4 cold Turns/s step passes over 180 s, with the oldest claim waiting at most 30 s. Met at `ba2942d2881` (§9).

Resolved question:

- Whether to build this depended on the rerun with #19729. That rerun missed 4/s (§1.2), so it was built.
