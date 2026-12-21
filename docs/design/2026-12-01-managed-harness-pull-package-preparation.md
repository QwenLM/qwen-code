# Pull package preparation through object links

[English](2026-12-01-managed-harness-pull-package-preparation.md) | [简体中文](2026-12-01-managed-harness-pull-package-preparation.zh-CN.md)

## Status

Proposed, 2026-12-01. It follows the zero-Push launch design ([P5](2026-11-30-managed-harness-pull-zero-push-launch.md)) and replaces the plan in its §9 for package preparation in pull-only mode. It implements, for this one use, the signed direct URLs that [Session OSS storage](2026-11-10-managed-session-oss-storage.md) D3 deferred.

## 1. Problem and current state

Managed package preparation (`preparePackage`, `inspectPackage` and `previewPackage`) runs TypeScript that parses, normalizes and compiles an extension package. Java calls it on a Hosted process over three exchanges:

1. `POST /internal/hosted-harness/v1/managed-packages/{prepare|inspect|preview}` streams the input, up to 100 MiB. `prepare` answers with a `preparationId` and keeps the archive in a temporary directory for 15 minutes.
2. `GET …/{preparationId}/archive` streams the prepared archive back.
3. `DELETE …/{preparationId}` releases it.

`HarnessPoolConnector.packagePreparationMember()` picks a static Push member for the first exchange and keeps the other two on it. With zero members (pull-only mode) it answers 503 `package_preparation_unavailable`. P5 §9 left this unavailable because the holder channel addresses requests to a placement rather than a process, and its replies carry at most 16 MiB.

In pull-only mode `supportsPackagePreparation()` still reports the negotiated `managed-package-preparation/1` feature, so `selfService.supported` can be true while every call fails.

Both obstacles come from the shape of the exchange, not from preparation. Preparation is a pure function: the same input, target and compiler version produce the same package bytes, and the extension archive store writes by digest with `putIfAbsent`. It needs no placement and no process affinity.

## 2. Goals and non-goals

### Goals

- Pull-only deployments with object storage serve package preparation, inspection and preview without a Push member.
- One delivery runs the whole job on one Harness process. No follow-up exchange has to reach the same process.
- Package bytes travel through object storage over signed links; the work poll and SQL carry only small JSON.
- Supported or not, the capability reports what calls actually do.

### Non-goals

- The Push path, and mixed deployments with members. They keep the three exchanges.
- Pull-only deployments without object storage. Preparation stays unavailable there, now reported as unsupported.
- Direct client uploads to object storage. Java still receives the public upload and stages it.
- Per-instance poller identity for independently scheduled Harness Pods.

## 3. Design decisions

| Decision             | Choice                                                                                                                                    | Rationale                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Dispatch             | An unaddressed item in `ma_harness_request`: no Session, no placement, and no holder until a poll delivers it                             | Reuses the item lifecycle, deadline, reply route, caller wake and retention of the holder channel |
| Who receives it      | A poller that advertises `managed-package-preparation-link/1` and reports free `preparationSlots`                                         | Only a Harness that runs linked preparation and has room takes one                                |
| Bytes                | Object storage (`ToolPublicationObjectStore`) under `extension-preparation/{requestId}/`                                                  | Shared by every Java instance and reachable by every Harness without a shared filesystem          |
| Links                | Minted by the delivering poll, one per object and method, valid until the item deadline, never stored                                     | The pattern of the holder channel's credentials: the stored body has no secret                    |
| Archive verification | Java streams the prepared object through the existing `archives.put`, which checks SHA-256 and length against the reply's `packageDigest` | Unchanged trust boundary; Session OSS storage D1 also verifies by reading                         |
| Unclaimed item       | Closed after `qwen.managed-agent.harness-pull.claim-deadline` (default 120 s) without delivery                                            | Same bound as a Turn that no poller claims                                                        |
| Cleanup              | Java deletes both objects when the call ends; a lifecycle rule on the prefix removes what a crash leaves                                  | No sweep and no retention state in SQL                                                            |
| Capability           | In pull-only mode, supported only when the contract has both features and object links are configured                                     | Reports what calls will do                                                                        |

## 4. Flow

```
Public request ──► Java (any replica)
  1. stream input to a temp file (SHA-256, length ≤ 100 MiB)
  2. objects.putIfAbsent(extension-preparation/{id}/source)
  3. enqueue unaddressed item (POST …/managed-packages/linked/{action}), wake pollers
  4. wait for its outcome (unclaimed bound, then item deadline)
                 │
Harness poll ────┘ deliverUnaddressed(boot, preparationSlots)
  5. the poll adds source.url (GET) and, for prepare, archive.url (PUT) and the boot header
  6. the Harness runs the item through its own listener:
       download → verify SHA-256 and length → prepare/inspect/preview → upload archive
  7. it posts the JSON answer to /requests/{id}:reply
                 │
Java ◄───────────┘
  8. 2xx: inspect/preview return the JSON; prepare returns the descriptor and a stream
     of the archive object, which the caller passes to archives.put
  9. delete source when the outcome is known, and archive when its stream closes
```

### Item

- Path: `POST /internal/hosted-harness/v1/managed-packages/linked/{prepare|inspect|preview}`.
- Stored body: `{"metadata": {tenantId, workspaceId, actorKey, input}, "source": {"byteLength", "sha256"}}`, where `metadata` is today's preparation envelope.
- Delivered body adds `source.url` and, for `prepare`, `archive.url`. The delivered headers are `content-type: application/json`, the protocol version and the receiving boot's `X-Qwen-Harness-Boot-Id`.
- Timeout: 11 minutes, the Harness's 10-minute preparation deadline plus transfer.
- Answer: `prepare` is 201 with today's descriptor without `preparationId` (`packageDigest`, `manifest`, `inspection`, `standaloneSkill`, `byteLength`). `inspect` and `preview` are 200 with today's JSON. Errors keep today's codes.

## 5. Request store

`ma_harness_request.session_id` and `holder_boot_id` become nullable. An unaddressed row has no Session, epoch 0, and no holder while pending. A CHECK keeps every Session row addressed and lets an unaddressed row lack a holder only while it has no delivery time. With the progress CHECK this means pending, or expired before any delivery. It does not compare `state` with two constants in one OR, because H2 folds such a comparison into a set bound to the session that created the table.

- `enqueueUnaddressed(tenant, requestId, exchange, timeout)` inserts a pending row without locking a Session.
- `deliverUnaddressed(boot, limit)` claims the oldest pending unaddressed rows by compare-and-set, setting the holder to the delivering boot.
- `undeliver` returns an unaddressed row to the shared queue by clearing its holder.
- `hasPendingUnaddressed()` lets the poll tick wake capable waiters on every Java instance.
- `reply`, `find`, `findOpen` and `close` are unchanged. The sweep also deletes unaddressed rows past retention; takeover expiry and Session retirement never touch them.

## 6. Object links

`ToolPublicationObjectStore` gains two default methods that throw `UnsupportedOperationException`, so existing implementations and test stores are unaffected:

- `presign(key, method, expiresAt)`, which returns a URL for one GET or PUT of the exact key;
- `putIfAbsent(key, Path)`, which streams a file; the default reads it into memory.

The Aliyun store implements both with the client it already has, so links use that client's endpoint, credentials and signature version. A custom store that does not sign leaves pull-only preparation failing at delivery, so one used in pull-only mode must implement `presign`. The PUT link binds `Content-Type: application/octet-stream`. The objects go to the tool publication bucket (`qwen.managed-agent.tool-publication.oss-bucket`), which must stay private and unversioned, as it already is.

Deployment adds an expiry lifecycle rule for `extension-preparation/`, for example one day.

## 7. Harness

- The contract advertises `managed-package-preparation-link/1` only with work pull.
- `registerHostedPackagePreparation` adds the three linked routes. They share the existing capacity, disk reservation, deadline and drain checks. Input comes from `source.url` instead of the request body, and the file must match `byteLength` and `sha256` before preparation starts. `prepare` uploads `package.tar.gz` with one PUT with `Content-Length` and keeps no artifact. A link must be HTTPS, or HTTP on loopback. Transfers use `node:http(s)` directly, without following redirects or the process's HTTP proxy.
- A transfer failure answers 502 `managed_package_link_failed`. A source over its kind's limit is the package's own failure, as on the Push path.
- The work poll sends `preparationSlots`: how many more preparations the routes would admit now, 0 while draining. A delivered preparation takes its slot only once its local request arrives, so while any Session-free item it received is unanswered it sends 0. It keeps polling while it has preparation slots, even with no Session slot. It accepts request items with `sessionId: null`, runs them through its own listener like any item, and does not count them as held Sessions. That local request has no response-header timeout, since a preparation answers only when it ends, up to its 10-minute deadline, past the 5 minutes `fetch` allows. When its own listener gives no answer, including while the Harness stops, it answers 503 `managed_package_preparation_unavailable` at once, and stopping waits for that answer to post; a Session item in the same case still gets no answer, since its call may have run.

## 8. Failure semantics

| Case                                                                                | Outcome                                                                                                                                 |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| No capable poller within the claim deadline                                         | Item closed undelivered; 503 `package_preparation_unavailable`                                                                          |
| Harness refuses (4xx with code)                                                     | Same mapping as the Push path, for example `managed_package_preparation_failed` with reasons                                            |
| The Harness's own listener gives no answer, including while it stops                | The Harness answers 503 at once; 503 `package_preparation_unavailable`                                                                  |
| Transfer or Harness failure (5xx)                                                   | 503 `package_preparation_unavailable`                                                                                                   |
| A delivering poll cannot sign the links                                             | That item closes; 503 `package_preparation_unavailable`. The poll's other items still leave                                             |
| The delivering poll answer never arrives, the Harness crashes, or its reply is lost | Item stays delivered until its deadline; 503 `package_preparation_unavailable`. Preparation has no side effect beyond temporary objects |
| Prepared object differs from its digest                                             | `archives.put` refuses with 400 `extension_package_digest_mismatch`; nothing is published                                               |
| Java instance stops while waiting                                                   | The public call fails; the item expires; the lifecycle rule removes the objects                                                         |

## 9. Configuration

No new property. The linked path is used when the pool is pull-only (`qwen.managed-agent.harness.pool.instances` is empty) and `qwen.managed-agent.object-storage.enabled` provides the object store. Otherwise behavior is unchanged, except that pull-only without object storage now reports preparation as unsupported (409 `unsupported_feature`) instead of failing with 503.

## 10. Validation and acceptance

- Request store (H2, and MySQL in CI): unaddressed enqueue, delivery to exactly one boot, undelivery back to the queue, reply, close and sweep; addressed delivery unchanged.
- Work poll: delivery only to pollers with the feature and free slots, capped by slots; links and boot header added at delivery; tick wake.
- Linked preparation: prepare, inspect and preview through a simulated poller, the H2 request store and an in-memory object store; unclaimed bound; error mapping; oversize input; cleanup of both objects.
- Pool connector: capability in pull-only mode with and without links and the link feature; calls go to the shared queue.
- Aliyun store: the signed request's key, method, expiry and PUT content type; a file streamed with its length and without overwrite.
- Harness: linked routes against a local HTTP object store, including digest mismatch, oversize input, non-HTTPS links and upload failure; the poll client's slots and unaddressed items, including the immediate answer when its own listener fails or it stops.
- Acceptance: in a pull-only deployment with object storage, import, preview and inspection succeed with zero members, the package digest matches the archive, and both staging objects are gone afterwards.

## 11. Risks and open questions

- A crashed receiver holds its item until the 11-minute deadline. A shorter liveness bound would need the poll's stall signal; it is left out until measured.
- The Harness needs direct egress to the object storage endpoint the links name; it does not use an HTTP proxy for them.
- Staged inputs that a public call never confirms (previews) cost one write and one delete each.
