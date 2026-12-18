# Managed Harness Model Request Commit Without Re-parse

[English](2026-12-05-managed-harness-model-request-declared-refs.md) | [简体中文](2026-12-05-managed-harness-model-request-declared-refs.zh-CN.md)

Status: implemented with this design, 2026-12-05. Current-state claims are checked against `main` at `72f4dcc410`, after A0 (#19250), B1 (#19233), A2 (#19251) and A1 (#19270) landed. This is item C1 of #19232: the first hotspot in the Hosted Harness CPU and allocation profile posted on that issue (issuecomment-7450470966). It changes how the HTTP Managed Session store lists the resources of a transaction that commits a `hosted-model-request/1` resource, the per-round recovery snapshot introduced by [Hosted G3 Step 3](2026-10-09-hosted-g3-step3-recovery.md).

Revised 2026-12-06 to cover the second commit of the same request, the attempt's terminal event (§4.4). #19274 landed the rest of this design. The terminal commit is implemented with this revision, and claims about it are checked against `main` at `8935a1af20`.

## 1. Problem and current state

### 1.1 Measurement

The profile ran on `017d698a7e` plus #19270 at `483e73e9d6`. It used one 4 vCPU / 8 GiB Harness, 2,000 resident Sessions with 1,023 initial events each, a mock streaming model, and a 180 s window per rate. Each rate took two pairs of V8 CPU and allocation samples, about 20 s each.

- At 32 offered Turns/s, the `commitResources` subtree took 11.2–12.4% of non-idle CPU sample time and 61.1–63.4% of sampled allocation weight. At 15/s it took 62.2–64.4% of allocation weight.
- The hot stack is `commitResources → collectNestedResourceRefs → parseHostedRecoveryResource → parseManagedSessionRecordJson → assertNoDuplicateJsonKeys`. The last function alone took 53.1–56.1% of allocation weight at 32/s.
- Self time in the late 32/s window: V8 GC 23.25%, `assertNoDuplicateJsonKeys` 4.37%, `parseManagedSessionRecordJson` 2.90%. Allocation self weight: `assertNoDuplicateJsonKeys` 53.13%, `assertJsonValue` 7.11%, `Buffer.toString` 3.14%.
- In the 15/s run, model first-chunk P95 (from the JMeter `POST /events` to the mock model's first body chunk) was 10.69 s against 1.23 s in #19230. The first 75 s still had a P95 of 1.03 s. All 167 requests slower than 10 s were submitted 148.5–161.0 s after load started, and the time went between the Harness receiving the delivery and the model receiving the request: that stage's P95 rose from 0.74 s to 9.92 s. The window coincided with CPU sampling and rising host load, and the run cannot separate the two. So this run orders hotspots, and latency acceptance uses profiler-off runs of the same build (§8).

### 1.2 Where the parse happens

Every model round of a Hosted Turn does the following before the request is sent:

1. `prepareModel` in `hosted-harness-session/turn.ts` builds a `HostedModelRequest` with `createHostedModelRequest`. `publishHostedModelRequest` (`hosted-model-recovery.ts:70`) then stages `JSON.stringify(request)` as a `hosted-model-request` resource. The value holds the whole prepared model request (`prepared`), so it grows with the Session's history up to `HOSTED_MODEL_REQUEST_BYTES` (32 MiB), and it stays inline up to that size (`managedSessionInlineResourceBytes`).
2. The chat awaits the round's prepared-request hook before it sends the request (`llm-chat.ts:6514`). That hook awaits `prepareModel` and passes the returned `recoveryRef` to `beginMainAttempt` (`hosted-harness-model.ts:1347-1357`). `beginAttempt` (`managed-hook-activation.ts:180`) awaits `commit('started')` (L246), which appends a `model.attempt` event carrying that `recoveryRef`.
3. The HTTP journal append builds its commit body. `HttpManagedSessionResourceStore.commitResources` (`http-managed-session-store.ts:1010`) walks the transaction's resource closure. For each staged resource it calls `collectNestedResourceRefs(ref, staged.bytes)` (L1034). For a Hosted recovery kind that is `hostedRecoveryReferences(parseHostedRecoveryResource(bytes, undefined, kind))`. It decodes the bytes to a string, scans them for duplicate keys, runs `JSON.parse` and `assertJsonValue`, and then reads a few top-level fields: `definitionRef`, `rootSnapshotRef`, `assistantRef`, `inputRef`, `continuationRef` and `calls[].inputRef/definitionRef`. A model request sets only `definitionRef` and `rootSnapshotRef`.
4. `assertNoDuplicateJsonKeys` (`managed-session-records.ts:2097`) decodes every JSON string one character at a time with `out += char`, including values, although it compares only object keys. The message text inside `prepared` makes this the largest allocation.

The model call starts only after this append completes. So the parse sits on every round's path between the Harness receiving the prompt and the model receiving the request. It also runs on the event loop that every resident Session shares.

The attempt commits the same `recoveryRef` a second time when it ends: `beginAttempt` commits `output_committed` or `abandoned` with it (`managed-hook-activation.ts:308`), or the final output with it (L365). That commit runs in the next round's prepared-request hook, before that round publishes its own snapshot (`hosted-harness-model.ts:1342-1346`), or when the Turn's last round ends (L1650). By then the first append has released the staged entry (`http-managed-session-store.ts:2623`), so the walk takes the persisted arm (L1062-1069): it reads the resource back from the store, an HTTP GET of up to 32 MiB, and passes the bytes to the same `collectNestedResourceRefs`. The profiled stack is the same for both arms, and the profile does not split them.

### 1.3 Who validates the resource

The Harness-side parse only finds which resources the transaction must list. The Java store validates the resource on its own at commit (`JournalCommit`). For every Hosted recovery resource in the transaction it:

- parses the body with the same limits: depth 64, strict duplicate-key detection and finite numbers (`ManagedExtensionRecordStore.Codec`);
- checks the closed field set (`ManagedHostedRecoveryRecords.validateBody`);
- walks the resource's references and refuses any reference that is absent from the transaction's census (400, "Hosted nested reference is absent from the transaction census.").

The shared contract fixture `managed-session-store-v1.fixtures.json` pins the TypeScript and Java depth limits to the same value. `managed-session-store-contract.test.ts` and `ManagedSessionStoreContractFixtureTest` each check their side against it.

The bytes of a model request are `JSON.stringify` of a value the same process built a moment earlier. The references that the parse recovers are fields of that value.

## 2. Goals and scope

### Goals

- Committing a `hosted-model-request` that this process built does not decode or parse its bytes on the Harness, and committing it again for the attempt's terminal event does not read it back from the store.
- The transaction's resource census, the commit body and everything the store validates stay exactly as they are today.

### Non-goals

- The other two Hosted recovery kinds, `hosted-approval-continuation` and `hosted-turn-cleanup`. They are capped at 64 KiB and written once per approval or cleanup, not once per model round. The new parameter allows them later if a profile shows them.
- Making `assertNoDuplicateJsonKeys` cheaper. It still guards bytes read from the store, from OSS or from another writer. After this change it no longer runs on a model request's commit path. Faster validation on read paths is a separate item if a profile shows it.
- The other costs of the snapshot (item C3 of #19232): the size check's `JSON.stringify` and the `structuredClone` of `prepared` in `llm-chat.ts`, the `JSON.stringify` of `prepared` for `requestDigest` and then of the whole request, the copy and digest in `publish`, and the base64 encoding of the commit body.
- The `managed-definition` read on the same path (§10).
- The local resource store and the local journal. The profiled Hosted Harness commits through the HTTP store.
- Any change to Java, the store protocol or the resource format.

## 3. Design decisions

| Decision                            | Choice                                                                                                                                            | Rationale                                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Source of the references            | The publisher passes the references it wrote into the bytes, as an optional fourth argument `nestedRefs` of `ManagedSessionResourceStore.publish` | The publisher holds the value. Recovering its fields from up to 32 MiB of text it has just written is where the profile puts most of the cost of `commitResources`.                                                                                                                                                |
| Interface shape                     | An optional trailing parameter. Leaving it out means the store derives the references from the bytes                                              | The existing `publish` call sites, the local store, the read-only snapshot store and the test fakes need no change. An implementation that ignores the parameter stays correct.                                                                                                                                    |
| Which stores use it                 | Only `HttpManagedSessionResourceStore`, for an entry it staged: while the entry is staged, and when a later transaction commits it again (§4.4)   | Only an entry this store staged holds bytes that this process produced. Any other persisted resource, a resource read back, or one supplied from outside is still parsed.                                                                                                                                          |
| What the store keeps after a commit | The declared references of the last declared resource a commit released, in one field that the next one replaces                                  | A Session has one model attempt open at a time: the next round's hook ends the previous attempt before it publishes its own snapshot. One entry per Session store therefore covers the terminal commit and bounds memory without an eviction rule. A resource that does not match it is read and parsed as before. |
| Which publisher passes it           | Only `publishHostedModelRequest`, with `hostedRecoveryReferences(request)`                                                                        | It is the same function the commit applies to the parsed value today, applied to the value before `JSON.stringify`. The model request is the only per-round resource of up to 32 MiB on the profiled path.                                                                                                         |
| Shape check                         | The store checks each declared reference with `assertManagedSessionDurableRef` and keeps a copy                                                   | The check is cheap. A malformed declaration then fails at publish, close to its cause, instead of inside a journal append.                                                                                                                                                                                         |
| Correctness authority               | Unchanged. The Java store validates the resource and its closure at commit                                                                        | A declaration that misses a reference makes the commit fail closed, so nothing invalid is stored.                                                                                                                                                                                                                  |

## 4. Design

### 4.1 Publish

The interface becomes `ManagedSessionResourceStore.publish(kind, bytes, resourceId?, nestedRefs?)`. Its doc comment states the contract: when `nestedRefs` is given, it must be exactly the references the commit closure would read from `bytes`. A store may use it instead of parsing `bytes` while the resource is staged in memory, and may ignore it.

`HttpManagedSessionResourceStore.publish` checks each declared reference and stores a copy with the staged entry, which becomes `{ ref, bytes, external?, nested? }`. Publishing the same `resourceId` again replaces the entry, including its declared references.

### 4.2 Commit

In `commitResources`, the staged arm becomes `const nested = staged.nested ?? collectNestedResourceRefs(ref, staged.bytes);`. Everything after it stays as it is:

- the `managed-checkpoint-history` filter and the legacy extension tolerance;
- `requireSameRef` and the transaction's resource bound;
- the persisted arm, which still reads and parses a persisted reference container such as `managed-definition`, except the kept declaration of §4.4.

The commit body does not change, so the store sees the same census and the same bytes.

### 4.3 The model request publisher

```ts
const bytes = Buffer.from(JSON.stringify(request));
if (bytes.length > HOSTED_MODEL_REQUEST_BYTES) return undefined;
return session.resources.publish(
  'hosted-model-request',
  bytes,
  undefined,
  hostedRecoveryReferences(request),
);
```

`request` is a plain JSON value (`HostedModelRequest`), and its reference fields are durable refs taken from the Session header. So `JSON.parse(JSON.stringify(request))` has the same reference fields, and `hostedRecoveryReferences` returns the same list for both. A unit test pins that equality for the published request (§8).

### 4.4 The terminal commit

`releaseCommitted` runs for the transaction's census after an append lands. Before it drops a staged entry that carries declared references, it keeps `{ ref, nested }` of that entry, replacing the entry it kept before. `clear()` resets it together with the staged map.

In the persisted arm of `commitResources`, a reference container whose `resourceId` matches the kept entry is checked with `requireSameRef`, as the staged arm checks a staged entry, and its children are the kept references. They then go through the same legacy extension tolerance and the same walk. Every other persisted container is still read and parsed.

So the attempt's terminal commit lists the same census as before, and its body does not change: the resource is no longer staged, so the body carries no bytes for it in either case. The Java store still checks that the resource exists and validates it, with its closure, at this commit too.

## 5. Changes

| Area                                                             | Change                                                                                                                                                                                 |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ManagedSessionResourceStore` (`managed-session-storage.ts`)     | `publish` gains the optional `nestedRefs` parameter, and its doc comment states the contract                                                                                           |
| `HttpManagedSessionResourceStore`                                | `publish` checks and stages declared references; `commitResources` uses them for staged entries and for the kept declaration of §4.4, which `releaseCommitted` sets and `clear` resets |
| `publishHostedModelRequest` (`hosted-model-recovery.ts`, cli)    | Passes `hostedRecoveryReferences(request)`                                                                                                                                             |
| Local and snapshot stores, the authority, Java, protocol, schema | None                                                                                                                                                                                   |

## 6. Failure semantics

| Case                                                                          | Outcome                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Declared references equal the parsed ones (the only case the publisher makes) | Same census, same commit body and same store validation as today.                                                                                                                                                                                                                                                                                                            |
| A declared reference is missing (a publisher bug)                             | The store refuses the commit because the reference is absent from the census (400). The append fails the way any refused append fails, and the authority latches the Session's write failure.                                                                                                                                                                                |
| An extra reference is declared                                                | It joins the census and must exist like any other entry. One that does not exist fails the commit (409, resource missing).                                                                                                                                                                                                                                                   |
| A declared reference is malformed                                             | `publish` throws before staging. The model round fails before the request is sent, as a failed publish does today.                                                                                                                                                                                                                                                           |
| The request is deeper than 64 JSON levels                                     | Today the Harness parse refuses it inside the journal append. After this change the store refuses the same commit under the same limit (409 `managed_hosted_recovery_record_rejected`). In both cases the append fails and the authority latches the Session's write failure (`managed-session-authority.ts:4147`). This edge exists today, and its outcome does not change. |
| The request is larger than 32 MiB                                             | Unchanged. `publishHostedModelRequest` returns `undefined`, and the round runs without a recovery snapshot.                                                                                                                                                                                                                                                                  |
| A store or wrapper ignores `nestedRefs`                                       | It falls back to parsing. The result is correct, only slower.                                                                                                                                                                                                                                                                                                                |
| The attempt's terminal commit names the kept request                          | The census and the commit body are the same as today, and the request is not fetched. The store still checks that the request exists and validates it with its closure.                                                                                                                                                                                                      |
| Another declared resource is released before that terminal commit             | The kept entry now names the other resource, so the terminal commit reads and parses the request as today. Correct, only slower. The hook order of §1.2 does not produce this case.                                                                                                                                                                                          |
| The kept entry and the walked reference have the same `resourceId` but differ | `requireSameRef` throws, the same check the staged arm applies to a staged entry.                                                                                                                                                                                                                                                                                            |
| Recovery reads the request back                                               | Unchanged. `readHostedModelRequest` parses and validates the stored bytes.                                                                                                                                                                                                                                                                                                   |

## 7. Compatibility and rollout

- No protocol, schema, resource-format or Java change. The store receives byte-for-byte the same commit body as before for the same transaction.
- A Harness on either side of the change can recover a model request written by the other, because the stored resource does not change.
- No configuration switch. The fallback path is the current code path and stays in place for every other kind.

## 8. Validation plan

- Store (`http-managed-session-store.test.ts`):
  - `publish` refuses a malformed declared reference;
  - a staged `hosted-model-request` whose bytes are not JSON, so that parsing them would throw, commits with declared references. Its census is exactly the attempt's direct references plus the declared ones, which shows the commit uses the declaration and does not parse the bytes;
  - the same request, committed again by the attempt's `output_committed` event after the first append released it, gets the same census and carries no bytes for it, and the store is never asked for it. The fake store would return the unparsable bytes, so a read and parse would fail this commit.
- Publisher (`hosted-recovery.test.ts`): for a request built by `createHostedModelRequest`, the references passed to `publish` are the Session header's `definitionRef` and `rootSnapshotRef`, and they equal `collectNestedResourceRefs(ref, bytes)` of the published bytes. Together with the unchanged fallback, this makes the census the same with and without the declaration.
- Existing suites that commit or recover model requests: the HTTP store tests (the definition-closure cases still commit a model request through the parse fallback) and the hosted recovery record tests in core, and the hosted recovery tests in cli. Also run the core and cli typecheck.
- CI: the Hosted process fault and failover gates, which commit model requests against a real Java store and so would catch a census mismatch end to end.
- Benchmark. Use the #19230 setup with the profiler off. Run the same build without and with this design (`main` at `72f4dcc410`, before #19274, then a build that includes §4.4), at 15/s and 32/s, with a 180 s window each. Compare:
  - P95 from the Harness receiving the delivery to the model receiving the request;
  - model first-chunk P95 from `POST /events`;
  - public successful completions per second;
  - prompt queue peak;
  - Turns completed by drain.
- One separate allocation sample at 32/s on the change, only to confirm that the hot stack is gone. It does not count toward latency.

Run locally on this change: core `http-managed-session-store.test.ts`, `http-managed-session-store-history.test.ts` and `hosted-recovery-records.test.ts` (275 cases); the new store case fails with "record is not valid JSON." when the commit ignores the declaration. cli `hosted-recovery.test.ts` (46 cases), `npm run typecheck`, and ESLint, oxlint and Prettier on the changed files. The Hosted fault and failover gates and the benchmark are pending.

Run locally on the §4.4 revision: the same three core suites (275 cases), with the extended store case failing with "record is not valid JSON." when the persisted arm ignores the kept declaration; the core typecheck; and ESLint and Prettier on the changed files. The revision changes no cli code, so the cli suite is left to CI.

## 9. Acceptance criteria

- At 32/s on the change, the allocation profile no longer shows `parseHostedRecoveryResource` under `commitResources`. This needs §4.4: with #19274 alone, the terminal commit still reads and parses the request in the persisted arm.
- With the profiler off and the same build pair, the delivery-to-model-receipt P95 and the model first-chunk P95 do not rise at 15/s or 32/s, and public successful completions per second at 32/s do not fall. Every submitted Turn completes by drain at both rates.
- The commit census is unchanged: the store tests above pass, and so do the Hosted fault and failover gates.

## 10. Risks, open questions and follow-ups

- **Trust in the declaration.** A future publisher could pass references that do not match its bytes. A missing one fails the commit closed at the store. An extra one either adds an existing resource to the census or fails the commit. The interface contract and the publisher's equality test cover the one publisher this change adds. The kept entry of §4.4 reuses the same declaration for the second commit of the same resource and for no other resource.
- **The `managed-definition` read on the same path.** The closure walk still fetches the Session's `managed-definition`, a persisted reference container, over HTTP from the store and parses it on every model round (`http-managed-session-store.ts:1049-1056`), once in each of the attempt's two commits. This is observed in code; the profile does not attribute it, because an async read shows up under Undici and not under `commitResources`. Count `GET /resources/` per model round in the benchmark before deciding. Remembering the references of a persisted, digest-checked resource would be a separate item.
- **Next hotspot.** Undici `Pool` and `PoolBase` together took about 11% of self time at 32/s and need their own look. After this change lands, profile again to choose C2.
