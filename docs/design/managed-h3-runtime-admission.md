# Bounded local Runtime startup

[English](managed-h3-runtime-admission.md) | [简体中文](managed-h3-runtime-admission.zh-CN.md)

## Problem and scope

During a 28-session cold start, both durable `ensureResource` and `provisionAttested` hit a full 16-thread direct-handoff pool. A retryable refusal reports failed preparation before Harness retries. Buffer only local startup, including the lease-only overloads. Leave probes, lifetime readers, stops, Broker fencing, Harness retries and session history unchanged.

## Decision and limits

Run up to 16 operations and queue one more wave (16 FIFO slots). Grow to 16 before queuing; retire idle threads after 60 seconds. Never run startup on a submitting thread. Limit waiting to 5 seconds per submission, shorter than the 30-second worker readiness window. This absorbs a brief burst, not sustained overload. Both stages can wait; a shorter outer deadline can still win.

Remove cancelled waiters. Once dispatched, cancellation does not free a thread early. Expire only unstarted work. Dispatch expiry and shutdown refusals on independent virtual threads so a blocking completion callback cannot stall the timer or queue drain. Preserve retryable 503 `runtime_local_capacity` with `RejectedExecutionException` for pre-start refusal so the Broker can retain the binding. A submission rejected because the provisioner is already closing keeps the existing closed-guard refusal instead. On close, drain queued startups before terminating owned workers, and clear the synthetic placeholder under the existing owner/generation checks before releasing the claim so a queued refusal still leaves the binding retryable. Do not reclassify worker errors or change durable recovery.

## Acceptance

Hold 16 starts, submit 12 more and release: all 28 must enter once without a capacity retry. Fill the queue and verify rejection, cancellation, expiry, shutdown, process cleanup and subsequent progress. Check binding reuse against MySQL 8.4.
