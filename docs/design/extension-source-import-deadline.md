# Extension Source Import Caller Deadline

[English](extension-source-import-deadline.md) | [简体中文](extension-source-import-deadline.zh-CN.md)

## Problem

Embedded callers of `ManagedExtensionPackageService.importSource` can enforce a
strict per-request budget (for example, a 10-second reconciliation page budget
while holding a session operation lock). Today `importSource` accepts no caller
deadline:

- `ManagedExtensionPackageService` creates an internal 120-second
  `ManagedExtensionSource.Context` used only for source resolution and reading.
- `HarnessConnector.preparePackage` accepts no deadline, so
  `LinkedPackagePreparation` bounds its wait only by its claim deadline
  (default 120 seconds) and its 11-minute reply upper bound (`TIMEOUT_MILLIS`).

As a result, an import started with remaining budget can continue waiting for
Harness preparation past the caller's deadline, holding caller locks too long
and causing lock timeouts on concurrent replicas.

## Goals and Scope

- Let embedded callers pass an `Instant deadline` to
  `ManagedExtensionPackageService.importSource`.
- Bound both source access and linked Harness package preparation waits by the
  remaining time until that deadline without relaxing existing internal limits
  (120-second source access, configured claim deadline, 11-minute preparation
  upper bound).
- Return a retryable `504` `extension_import_deadline_exceeded` error when the
  caller deadline expires before preparation completes.
- Preserve existing timeout behavior for callers that omit a deadline (or pass
  `null`), including the HTTP controller route and `defaultSkillPins`.
- Preserve idempotency: already-settled keys return their settled receipt even
  if the caller deadline has passed, and deadline-expired attempts remain safe
  to retry with the same idempotency key.

Out of scope:

- HTTP API / OpenAPI changes (the deadline overload is embedded Java API only).
- SQL schema or persistence changes.
- Resumable cross-attempt Harness preparation (reusing an in-flight Harness
  request ID across retries).
- Direct push `QwenHostedHarnessConnector` preparation (production deployments
  use the pull-only `LinkedPackagePreparation` path).

## Design

### 1. Service API (`ManagedExtensionPackageService`)

Add an overload:

```java
public ManagedExtensionPackages.SourceImportResult importSource(
        String tenant, String actor, String workspace,
        String key, ManagedExtensionPackages.SourceImport command,
        Instant deadline) throws IOException
```

- The existing 5-argument `importSource` delegates to the 6-argument overload
  with `deadline = null`.
- Source access context deadline is `min(deadline, now + 120s)` when `deadline`
  is non-null, and `now + 120s` when `deadline` is `null`.
- Idempotent intent registration (`prepareSourceImport`) and the settled-receipt
  lookup (`findOperation`) run **before** any deadline check so an
  already-settled key always returns its durable receipt without touching the
  source provider or Harness.
- Before source resolution, during source resolution/reading (including when an
  `IOException` occurs after the caller deadline has passed), and before Harness
  preparation, an expired caller deadline throws
  `ManagedAgentException(504, "extension_import_deadline_exceeded", ...)`.
- `ManagedExtensionSource.Failure` (`NOT_FOUND`, `INVALID_SOURCE`,
  `UNAVAILABLE`) keeps its existing mapping so definitive source errors are not
  masked.
- When `deadline == null`, the service continues invoking the 2-argument
  `harness.preparePackage(metadata, source)` to preserve full compatibility with
  existing connectors and test doubles. When `deadline != null`, it invokes the
  3-argument `harness.preparePackage(metadata, source, deadline)`.

### 2. Connector Contract and Forwarding

- Add a default 3-argument method to `HarnessConnector`:

  ```java
  default PreparedPackage preparePackage(
          Map<String, Object> metadata, InputStream source, Instant deadline) {
      return preparePackage(metadata, source);
  }
  ```

- Override and forward in `SdkHarnessBoundary` (`call(() -> delegate.preparePackage(metadata, source, deadline))`). Because production beans wrap `HarnessPoolConnector` inside `SdkHarnessBoundary`, failing to override here would silently drop the deadline.
- Override and forward in `HarnessPoolConnector` (`linkedPreparation().prepare(metadata, source, deadline)`).
- `QwenHostedHarnessConnector` and `UnavailableHarnessConnector` inherit the
  default method.

### 3. Linked Package Preparation (`LinkedPackagePreparation`)

Add `prepare(metadata, source, Instant callerDeadline)` delegating through
`run(..., callerDeadline)` and `await(tenant, requestId, callerDeadline)`.
Existing 2-argument `prepare` / `inspect` / `preview` pass `null`.

- **Pre-enqueue checks**: check `callerDeadline` before staging and again before
  `enqueueUnaddressed`. An already-expired deadline fails immediately with
  `504 extension_import_deadline_exceeded` without uploading objects or
  enqueueing a request. If staging exceeds the deadline, the staged source
  object is cleaned up in `finally` and nothing is enqueued.
- **Database request TTL**: `enqueueUnaddressed` keeps `TIMEOUT_MILLIS` (11
  minutes). Using a short caller budget directly as the DB deadline risks
  epoch-second truncation in OSS presigned URLs (`Date.from(expiresAt)`) and
  DB-vs-app clock skew races. Instead, `await` enforces the caller deadline
  monotonically and closes the request item via `requests.close()` on expiry,
  matching how `unclaimedMillis` already works.
- **Bounded wait (`await`)**: compute remaining time via
  `Duration.between(Instant.now(), callerDeadline)` clamped to `[0, TIMEOUT_MILLIS]`
  to guard against `Duration.toNanos()` overflow for far-future instants, and
  compare against `System.nanoTime() - start` (wraparound-safe):
  - `callerCapsReply = callerNanos != null && callerNanos < timeoutNanos`
  - `replyNanos = callerCapsReply ? callerNanos : timeoutNanos`
  - `defaultClaimNanos = Math.min(unclaimedNanos, timeoutNanos)`
  - `callerCapsClaim = callerNanos != null && callerNanos < defaultClaimNanos`
  - `claimNanos = callerCapsClaim ? callerNanos : defaultClaimNanos`
  - On expiry (`elapsed >= limitNanos`), call `requests.close(tenant, requestId)`:
    - If `closed` is `ANSWERED`, return the reply so a response that raced with
      close is not discarded.
    - Otherwise throw `504 extension_import_deadline_exceeded` when the caller
      deadline triggered (`delivered ? callerCapsReply : callerCapsClaim`), or
      `503 package_preparation_unavailable` when the internal claim window or
      11-minute upper bound triggered first.
- **Cleanup**: `run`'s `finally` removes the staged source object and
  `prepare`'s `finally` removes the archive key when no `PreparedPackage` is
  returned. Any late poller reply after `close` is rejected by
  `HarnessRequestStore.reply`.

## Design Decisions and Trade-offs

- **Dedicated `504 extension_import_deadline_exceeded` vs reusing `503 package_preparation_unavailable`**:
  A dedicated `504` code lets embedded callers distinguish caller-budget expiry
  from Harness unavailability for metrics and retry policy without adding any
  public HTTP surface.
- **Non-resumable retry**: when a caller deadline expires during Harness
  preparation, the in-flight item is closed and a retry creates a new preparation
  request. This keeps persistence unchanged and is safe when individual package
  preparations fit within the caller's budget (the target scenario: multiple
  uncached packages whose combined time exceeds one page budget). If a single
  package consistently exceeds the caller's page budget, the integrating service
  must handle it outside the short lock (or a follow-up can add resumable
  preparation).

## Validation Plan

1. `LinkedPackagePreparationTest`:
   - Delayed poller reply with a shorter caller deadline fails within budget
     with `504 extension_import_deadline_exceeded`, closes the request item so
     late poller replies return `false`, and cleans up staged objects.
   - Already-expired caller deadline fails immediately with `504` without
     staging or enqueueing.
   - Unclaimed item where `unclaimedMillis` is shorter than the caller deadline
     still fails with `503 package_preparation_unavailable`.
   - `null` caller deadline preserves existing behavior for a delayed reply.
2. `HarnessSdkValuesTest` and `HarnessPoolConnectorTest`:
   - `SdkHarnessBoundary` forwards `preparePackage(metadata, source, deadline)`
     with the exact deadline to its delegate.
   - `HarnessPoolConnector` forwards `preparePackage(metadata, source, deadline)`
     to `LinkedPackagePreparation`.
3. `ManagedExtensionPackageServiceTest`:
   - Delayed Harness preparation exceeding a short caller deadline returns
     `504 extension_import_deadline_exceeded`, leaves the operation pending with
     no publication row, and retrying with the same idempotency key settles and
     returns the expected publication receipt.
   - Calling an already-settled idempotency key with an already-expired deadline
     still returns the settled receipt without invoking the source provider or
     Harness.
   - Two uncached packages whose individual preparation times fit within a page
     budget but whose sum exceeds it: the first succeeds, the second stops at
     the remaining page budget with `504`, and retrying the second on a fresh
     budget settles cleanly.
   - Source read exceeding the caller deadline returns
     `504 extension_import_deadline_exceeded`.
4. Run targeted Maven tests and Checkstyle in `packages/managed-agent-server`.

## Acceptance Criteria

- Embedded callers can bound `importSource` (including linked Harness
  preparation) with an `Instant` deadline.
- Expiry of the caller deadline terminates the wait within budget, closes the
  linked Harness request, cleans up staged objects, and raises
  `ManagedAgentException(504, "extension_import_deadline_exceeded", ...)`.
- Same-key retries after deadline expiry succeed and produce a single durable
  publication; already-settled keys return their settled receipt even when the
  passed deadline has elapsed.
- Default (no-deadline) callers retain existing claim-window and 11-minute
  timeout semantics.
