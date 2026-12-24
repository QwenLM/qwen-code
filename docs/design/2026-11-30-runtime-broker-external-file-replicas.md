# External Workspace file requests across Broker replicas

[English](2026-11-30-runtime-broker-external-file-replicas.md) | [简体中文](2026-11-30-runtime-broker-external-file-replicas.zh-CN.md)

## Failure

In #18631, one Broker acquired a Runtime Session and another Broker returned
`runtime_session_not_found` on its first file-history request. The shared
database contained the Session, but routine requests required its context to
be in the receiving Broker's local registry. The same routing split may
occur between file-history preparation, tool reservation, dispatch, result
polling, and release.

## Request handling

Keep the local fast path. On a cache miss, resolve the saved Runtime Session
by tenant, Harness Session, and Runtime Session ID. For the external-files
placement, use the original binding generation already recorded at acquire.
Reuse the existing binding adoption path to reobserve and attest the original
Worker if the receiving Broker has no verified lease. Let the existing
control, execution, and release checks enforce admission, storage ownership,
and dispatch fences. The request must never provision a replacement, claim the
mount again, or replay the original acquire.

Route routine file controls, Tool v2 reservation, dispatch, result polling,
cancellation, and release through this lookup. Qualified control and dispatch
still require a READY Runtime Session. If a routine release fails after
entering RELEASING, another replica may retry against the same Worker.
Explicit lifecycle drain and the in-process mount-claim handback retain their
existing semantics.

When another request holds the binding's recovery claim, on this Broker or on
another one, a cold request still gets the existing retryable
`runtime_reconcile_in_progress` response. The Broker answers it before it
forwards the request to the Worker, so the refusal proves that the request
started nothing. The Hosted Harness therefore repeats the same request within
its 30-second request budget, as it already does for `tenant_guard_contended`.
This covers a Hook dispatch and the status reads of a running Hook (#22295). If
the claim is still held when the budget runs out, the caller gets the refusal.
A lost reply is still ambiguous and is never answered by a second dispatch.

## Verification

Force acquire and file-history bind onto separate Broker replicas sharing one
database. Split file-history prepare, Tool v2 reservation and start, result
polling, and release across replicas. Check that file work uses the original
Worker with one execution receipt and that foreign, released, or unverified
Sessions cannot reach it. Hold a recovery claim while a Hook arrives on the
same replica and on another one: neither reaches the Worker, and each runs once
when it is repeated after the recovery. In the Hangzhou acceptance run, verify
exact file bytes, the original Turn's terminal event, and Session cleanup.

## Revision 2: All external placements and remaining post-acquire routes

Routine cold adoption now applies to every admitted external placement rather
than only the external-files capability digest:

- `external-workspace` bindings admitted by
  `WorkspaceExecutionProfile.isExternalWorkspaceRequest` (`CAPABILITY_DIGEST`,
  `EXTERNAL_SHELL_CAPABILITY_DIGEST` with session isolation, and
  `DEVELOPER_CAPABILITY_DIGEST`);
- `external-scratch` bindings with session isolation and no managed context.

Local, SSH, static, and non-admitted workspace placements remain local-only on
routine requests and continue returning `404 runtime_session_not_found` on a
cold replica.

The remaining post-acquire routes that previously looked up only the local
registry now route through the same cold-adoption lookup:

- deferred `startExecution` without inline `payloadJson`;
- `acknowledgeExecution` (both local Tool v3 receipts and publication v3
  receipts);
- `installPublisher` when `writerGeneration` is omitted;
- prepared provider cancellation confirmation retries on a cold external
  replica.
