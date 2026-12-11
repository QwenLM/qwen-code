# Hosted Store Client: Reuse the Authority's Parsed Bodies on Append

[English](2026-12-11-hosted-store-parsed-append.md) | [简体中文](2026-12-11-hosted-store-parsed-append.zh-CN.md)

Status: Implemented, 2026-12-11. This is the "stop re-validating appended records in the Store client" step of [#19734](https://github.com/QwenLM/qwen-code/issues/19734). It follows [the transport change](2026-12-11-hosted-store-undici-transport.md).

## 1. Problem

Under the J5 workload of #19734, the Hosted Harness main thread is saturated at 4 offered Turns/s, and a J5 Turn makes 138–143 streamed-text journal commits on the acceptance layout. In the [local breakdown](https://github.com/QwenLM/qwen-code/issues/19734#issuecomment-7609071104) of one such commit, 11.6% of its main-thread CPU repeated work the authority had just done:

| Repeated work in the Store client                                                | Share of a commit |
| -------------------------------------------------------------------------------- | ----------------: |
| Copy every record through `JSON.stringify` and `JSON.parse`, then walk its depth |              4.3% |
| Parse each event body again                                                      |              3.1% |
| Compute the commit digest, which the authority computes again after the commit   |              2.8% |
| Parse the commit marker again                                                    |              1.4% |

The authority is the only caller of `appendTransaction`, from three places: session creation, an ordinary commit, and the resubmission of an append whose outcome was unknown. The local JSONL journal already writes the authority's records without checking them.

## 2. What each check protects

| Check in the Store client           | What the authority already does                                                                             | Decision                                                                                               |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Parse each event body               | Parses every event with the same parser before it builds the records. The records carry those same objects. | Skip. Require each body to be the object the authority parsed.                                         |
| Parse the commit marker             | Builds the marker with the same parser.                                                                     | Skip. Require the same object.                                                                         |
| Commit digest                       | Computes it after the commit, to chain the next marker.                                                     | Compute once in the authority and pass it on.                                                          |
| Copy each record through JSON       | Builds records from parsed bodies and plain strings, which are already plain JSON.                          | Skip.                                                                                                  |
| Record line at most `maxEventBytes` | Bounds only the event body. The record around it adds its own fields, including the working directory.      | Keep. Read each line's size from the encoded transaction instead of encoding the record a second time. |
| Record depth at most `maxJsonDepth` | Bounds only the event body. The record adds one level.                                                      | Keep. Walk the record object instead of a JSON copy.                                                   |

The size and depth checks are not redundant. A record over either limit would be refused by the Java Store, which checks line sizes and parses with a nesting limit of 64, and by the journal reader on restore. Keeping them in the client keeps today's failure: a local `ManagedSessionRecordError` before any request is sent.

## 3. Design

- **Journal interface.** `appendTransaction(records, parsed?)` takes an optional second argument: the parsed event bodies, the parsed commit marker and the commit digest. Journals that do not need it, such as the local JSONL journal and test doubles, ignore it.
- **Authority.** It computes the commit digest once, when it encodes the transaction. It passes the parsed bodies and the digest on an ordinary commit and when it resubmits an unsettled append, and it chains the next marker from the same digest.
- **HTTP Store client.** With `parsed`, it describes the transaction from the parsed values:
  - Each record line must fit in `maxEventBytes`, measured from the encoded transaction.
  - Each record must fit in `maxJsonDepth`, walked on the record object.
  - Each event body, and the marker, must be the very object in `parsed`. Otherwise the append fails with `ManagedSessionRecordError` and nothing is sent.
  - The commit digest comes from `parsed`.
- **Unchanged.** Without `parsed`, the client checks records as before. That covers session creation, the CSI retirement preparation, snapshot decoding and the CLI callers of `describeTransaction`.

### 3.1 Alternatives considered

- **Drop the checks and rely on the Java Store.** Java does not check the event schema, and the size and depth limits would surface as HTTP refusals after a round trip.
- **Mark parsed objects in the parser, for example with a `WeakSet`.** Every parse would pay for it, including the restore path, and the trust would be implicit.
- **Append decoded journal lines instead of records.** It changes the interface for every journal, not only the HTTP one.

## 4. Behavior changes

- For valid transactions, none: the transaction the client sends is the same, field for field.
- The client no longer validates the event and marker schema on this path. A body changed in place after the authority parsed it would reach the Store unchecked. The authority keeps those same objects as its in-memory history, so such a change would already be a bug there. The Java Store still checks UTF-8, line sizes, JSON depth, duplicate keys and digest formats, and the reader validates every record on restore.

## 5. Validation

- **Unit tests** check:
  - The authority hands the journal its parsed bodies, and the digest it passes is the one the next marker extends.
  - A resubmitted unsettled append carries the same parsed bodies.
  - The client describes the transaction exactly as it does from raw records.
  - A copied event or marker body is refused.
  - The record size and depth limits fail with the same errors as before.
- **Existing tests.** The HTTP Store tests that commit through the authority now take this path: making it throw fails 164 of the 282 HTTP Store tests. All of them pass with the change.
- **Local benchmark.** The text-commit benchmark from the local breakdown, bundled with esbuild as the CLI is and with `keepNames` on, against a stub Store in its own process. Main at `2ab8f35dd4`, which already has the transport change, and this change ran alternately, seven times each. Each run took the median of five rounds of 1,000 commits after 300 warm-up commits.

  | Build                | Main-thread CPU per commit, median of seven runs |      Range |
  | -------------------- | -----------------------------------------------: | ---------: |
  | Main at `2ab8f35dd4` |                                           242 µs | 229–431 µs |
  | This change          |                                           210 µs | 194–235 µs |

  This change was faster in each of the seven pairs. The shared test VM ran slower than when the transport change was measured: the transport change's own bundle took 228–297 µs per commit here, against 147 µs then. Compare only runs taken together.

- **Cloud.** Pending: a J5 A/B on the acceptance layout of #19734 at 4.00 offered Turns/s.

## 6. Acceptance criteria

- For the transactions the authority appends, the client sends what it sent before. Met by the unit tests and by the existing HTTP Store tests, which now take this path.
- Records over the size or depth limit still fail locally with `ManagedSessionRecordError`. Met by the unit tests.
- On the local text-commit benchmark, main-thread CPU per commit falls against main before this change. Met: the median fell by about 13%, and this change was faster in each alternating pair.
- In the cloud J5 A/B, Harness CPU per verified completion falls against main before this change. #19734 owns the throughput target.
