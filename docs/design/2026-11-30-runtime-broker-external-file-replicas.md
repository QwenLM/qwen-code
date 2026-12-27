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
Cancelling a Hook ends the repeats of its dispatch, and a dispatch refused until
then is recorded as cancelled and never started. A request already in flight is
still awaited, because it may have started the Hook. A lost reply is still
ambiguous and is never answered by a second dispatch.

A Turn waits longer for its own Hooks. A Broker lost during a recovery keeps its
claim until the 30-second claim lease lapses. The 30-second budget ends its
repeats five seconds earlier, so the Hook was recorded as unknown and the Turn
stayed blocked until a user cancelled it. The Turn therefore repeats the
dispatch, the status reads, and the cancellation of its Hooks for up to 180
seconds: one claim lease, one recovery up to its 120-second deadline, and one
more request. A single request still times out after 30 seconds, and the dispatch
grant is valid for 300. A dispatch refused for the whole time is recorded as
unknown without a status read, because the Worker never received it. Status reads
outside a waiting Hook, such as those of a drain, keep the 30-second budget.

Cancelling a Hook that already runs has to reach the same Worker, so it can take
as long as the recovery. The cancellation does not wait for anything else. It
ends the repeats of a refused status read and goes out as soon as a request in
flight is answered. When it is refused for the whole 180 seconds, the Hook is
recorded as unknown without another status read. When its reply brings the
result, that result is final. When it gets no answer, the Turn reads the status
and sends it again if the Hook is still running; the Worker accepts a repeated
cancellation. After the Worker confirms that it is stopping the Hook, status
reads use the full budget again.

A status read can also end without an answer: the connection breaks, no reply
comes in time, a proxy answers with an error page, or the Broker reports a 5xx
error of its own or of its call to the Worker. That proves nothing about the
Hook, and a read is safe to repeat. The Turn therefore asks again every 100 ms,
as it does for a running Hook, until it has had no answer for 180 seconds. A
cancellation without an answer is repeated in the same way. The Turn still stops
at once when the Worker does not know the Hook or the Broker refuses with a 4xx
code, for example after the Runtime was lost. A dispatch without an answer is
never repeated. The one status read that a drain or a later Turn makes for an
unsettled Hook is not repeated either; the next one corrects its record.

The tools of a Turn wait in the same way. The Turn repeats the reservation, the
start, the status reads, the cancellation, and the Tool v2 acknowledgement of
its tools for up to 180 seconds. Before, a refused reservation blocked the Turn
after 25 seconds. A refused start blocked it only when the observation window
ended, minutes later, because the reservation stayed `prepared` and nothing
started it. A refused status read made the Turn cancel a healthy tool and block.
A start refused for the whole time now ends as refused, without a status read,
because the Worker never received it. Cancelling the Turn ends the repeats of a
refused reservation, start, status read, or acknowledgement, and the
cancellation of a reserved tool goes out at once. Callers outside a Turn, such
as an automation gate or the recovery of an interrupted Turn, keep the 30-second
budget and their own retries.

A tool's status read or cancellation can end without an answer as a Hook's can.
One such read used to block the Turn. The recovery that followed cancelled the
command, the result was recorded as unknown even for a command that had
finished, and the Session took no further message. The Turn now asks again every
250 ms. It sends the last read before 150 seconds without an answer have passed,
so the wait ends within the same 180 seconds, and never after the tool's own
observation window. A cancellation without an answer is sent again; the Broker
accepts a repeated one. A 4xx answer still ends the call at once. The
reservation and the Tool v2 acknowledgement, which the Broker deduplicates, are
repeated after a broken connection or a timeout. All attempts, refused or
unanswered, share one limit of 180 seconds, and cancelling the Turn ends them.
Callers outside a Turn still get the failure of the first lost read.

This does not cover a Broker that restarts while it moves the output of a Shell
on an external Worker. The publication grant is only in the memory of the lost
Broker, so the next one keeps answering `executing` after the command finished.

## Verification

Force acquire and file-history bind onto separate Broker replicas sharing one
database. Split file-history prepare, Tool v2 reservation and start, result
polling, and release across replicas. Check that file work uses the original
Worker with one execution receipt and that foreign, released, or unverified
Sessions cannot reach it. Hold a recovery claim while a Hook arrives on the
same replica and on another one: neither reaches the Worker, and each runs once
when it is repeated after the recovery. Cancel a Hook between two repeats: it
never reaches the Worker. Lose a Broker during a recovery and let a Hook
dispatch, a status read, and a cancellation each meet its claim: the Hook runs
once, and the Turn continues when the claim lapses. Cancel a running Hook while
its status read is refused: the cancellation goes out at once. Refuse the
cancellation to the last, lose its reply, and lose the Broker right after it
confirmed: the first ends as unknown without a status read, the second is sent
again, and the third keeps the confirmed result. Lose the reply to a status read:
the Hook runs once and the Turn continues. Lose a Broker during a recovery and
let a tool's reservation, start, status read, and acknowledgement each meet its
claim: the tool starts once and the Turn continues when the claim lapses. Cancel
the Turn in each of these states: a tool that was not started never starts, and
a running one is cancelled at once. Cut the connection to the Broker for a few
seconds while a command runs: the command runs to its end once, the Turn
completes with its result, and the Session takes the next message and closes. In
the Hangzhou acceptance run, verify exact file bytes, the original Turn's
terminal event, and Session cleanup.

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

## Revision 3: Ownership checks while another replica recovers the binding

### Failure

In #22358, one replica already served a Session when another replica adopted
the same binding. The first replica then answered a `hook-status` with a
non-retryable `409 workspace_close_identity_unverified`, and the Hosted Turn
stopped with its Hook outcome unknown. The Worker and its lease had not changed.

An ownership check reads the binding without a lock and reads it again under
the row lock. It refused any difference, including the operation claim and the
attestation generation. A recovery changes those fields in three commits: it
takes the claim, attests the same Worker again, and releases the claim. Each of
them could fall between the two reads. The same check guards Hook execution,
tool dispatch, acquire, and routine release.

A replica that died during a recovery made this permanent. Its lapsed claim
stayed on the row and failed every check, even on a fresh read, until some
replica claimed the binding again.

### Decision

The locked read decides. It must still show the original Worker in the state
that the caller read: the same request, seed, generation, resource handle,
lease, binding state, and drain flag. Storage ownership, Session membership,
Harness admission, and the Workspace grant for new work are checked as before.

The claim and the attestation generation are compared only once a drain has
been requested. A drain and a retirement act under their own claim, so a
replaced or lapsed claim must stop them. Shared storage retirement also admits
an already deleted Session on the strength of that live claim. Before a drain,
the claim belongs to whichever replica is recovering the binding and says
nothing about the caller.

A check that passes while another replica recovers the binding is not new: a
caller that read the binding after the claim was taken already passed.

### Alternatives

- Never compare the claim. A retirement whose claim was replaced could then
  still acknowledge the results of a deleted Session.
- Answer the difference with a retryable `503`. A tool dispatch records the
  refusal as its result, and the final check of an acquire turns it into a
  failure that is not retryable, so neither would be repeated. A lapsed claim
  could outlast every retry.
- Repeat the `409` in the Harness. The Harness cannot tell it from a Worker
  that did change.

### Limits

A status read can still be refused when a drain starts, or when its claim is
replaced, between the two reads. Turns that are already blocked stay blocked.
The Harness still records an unknown outcome when a status read fails for
another reason, such as a timeout.

### Verification

On H2 and MySQL, with a session-isolated and a shared binding, change the row
between the two reads: take the claim, attest the Worker again, release the
claim, and leave a lapsed claim behind. The original Session must stay held each
time, and a `hook-status` must reach the Worker. A drain request, a change to
DRAINING, a replaced drain claim, and another endpoint must still be refused.

## Revision 4: Handing over a recovery at shutdown

### Failure

A Broker that recovers a binding holds a 30-second claim and renews it. Closing
the Broker stopped the renewal and dropped a waiting retry, but did not release
the claim. Until the claim lapsed, every other replica refused requests for that
binding with `runtime_reconcile_in_progress`, although nobody was recovering it.

### Decision

While a recovery only observes and attests the original Worker, its Broker may
give up the claim at any point. The Broker keeps a list of these claims and
releases them in `close()`, after its schedulers stop and while the database is
still open. The release also fences the old operation: a Worker reply that
arrives later can no longer write to the binding.

This covers a recovery started by a warm-up or an acquire, and the lookup that a
cold request makes, including a Hook. A claim stays in place when its operation
may be creating, changing, or stopping a Worker: first provisioning, drain, the
cleanup of a lost Worker, and maintenance recovery. Another replica must still
wait for those claims to lapse.

`close()` stops at the first release that fails, so an unreachable database
cannot delay the shutdown once for every claim. The remaining claims lapse.

### Limits

- A Broker that crashes or is killed still leaves its claims for up to 30
  seconds.
- A recovery that starts while its Broker is closing may leave its claim too.
- The server first waits up to 30 seconds for open requests. A recovery keeps its
  claim during that time, because it can still finish.

### Verification

On H2 and MySQL, close a Broker while it attests a Worker, once for a warm-up and
once for a Hook. A Hook on another replica must then run at once, and the late
Worker reply must not change the binding. On H2, close a Broker while its
recovery waits for the next retry: the claim must be free. Close it during first
provisioning and during the cleanup of a lost Worker: the claim must remain.
