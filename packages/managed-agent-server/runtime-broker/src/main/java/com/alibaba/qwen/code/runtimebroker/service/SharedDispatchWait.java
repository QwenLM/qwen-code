package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.StoreFailureException;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.Executor;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.isPublicationV3;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireOpen;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unavailable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;

/**
 * The bounded wait for a shared Workspace dispatch slot, split out of {@link
 * RuntimeExecutionDispatcher} so that class stays inside its size ratchet.
 *
 * <p>A wait owns its PREPARED row: every exit that cannot hand the row to a
 * dispatch settles it, because nothing else reconciles a PREPARED execution.
 */
final class SharedDispatchWait {
    /** Dispatches a claim this wait owns and completes with its outcome. */
    interface ClaimDispatcher {
        CompletionStage<Void> dispatch(SessionContext context,
                ToolExecutionRecord claimed, Map<String, Object> payload,
                RuntimePublicationGrant grant, String externalChannelId);
    }

    /** Attempts one bounded reconciliation for a blocking {@code UNKNOWN} occupant. */
    interface OccupantReconciler {
        CompletionStage<ToolExecutionRecord> reconcile(ToolExecutionRecord unknown);
    }

    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeExecutionState executionState;
    private final RuntimeBindingRepository bindingRepository;
    private final ToolExecutionRepository executionRepository;
    private final ScheduledExecutorService scheduler;
    private final Executor reconcileExecutor;
    private final ClaimDispatcher claimDispatcher;
    private final String brokerOwnerId;
    private final Duration dispatchLeaseDuration;
    private final Duration resultWindow;
    private final Clock clock;
    private final AtomicBoolean closed;
    private final RuntimeExecutionExternalShell externalShellLane;
    private volatile OccupantReconciler occupantReconciler;
    private final ConcurrentMap<String, Awaiting> awaiting =
            new ConcurrentHashMap<>();

    private record Awaiting(CompletableFuture<Void> queued,
            ToolExecutionRecord prepared, SessionContext context,
            RuntimePublicationGrant grant, String externalChannelId) {
    }

    SharedDispatchWait(RuntimeBindingRegistry bindingRegistry,
            RuntimeExecutionState executionState,
            RuntimeBindingRepository bindingRepository,
            ToolExecutionRepository executionRepository,
            ScheduledExecutorService scheduler, Executor reconcileExecutor,
            ClaimDispatcher claimDispatcher, String brokerOwnerId,
            Duration dispatchLeaseDuration, Duration resultWindow, Clock clock,
            AtomicBoolean closed, RuntimeExecutionExternalShell externalShellLane) {
        this.bindingRegistry = bindingRegistry;
        this.executionState = executionState;
        this.bindingRepository = bindingRepository;
        this.executionRepository = executionRepository;
        this.scheduler = scheduler;
        this.reconcileExecutor = reconcileExecutor;
        this.claimDispatcher = claimDispatcher;
        this.brokerOwnerId = brokerOwnerId;
        this.dispatchLeaseDuration = dispatchLeaseDuration;
        this.resultWindow = resultWindow;
        this.clock = clock;
        this.closed = closed;
        this.externalShellLane = externalShellLane;
    }

    void setOccupantReconciler(OccupantReconciler reconciler) {
        this.occupantReconciler = reconciler;
    }

    /**
     * Close rejects every queued tick with shutdownNow(), so settle the rows
     * those waits own before unblocking them, or they stay active and fence
     * the binding's release.
     */
    void cancelPendingRequests() {
        awaiting.values().forEach(wait -> {
            try {
                settleStrandedPrepared(wait.prepared(), "dispatch_failed",
                        "Shared Workspace dispatch failed before claim");
            } catch (RuntimeException | Error ignored) {
                // Close still has to unblock the caller's wait below.
            }
            wait.queued().completeExceptionally(unavailable(
                    "runtime_admission_closed", "Runtime broker is closing"));
        });
    }

    CompletionStage<Void> await(SessionContext context,
            ToolExecutionRecord prepared, Map<String, Object> payload,
            RuntimePublicationGrant grant,
            VerifiedDispatchPayload verifiedPayload, String externalChannelId) {
        // Keep a single Future per waiting request; a long-lived UNKNOWN
        // occupant must not build a recursive chain. The wait is bounded like
        // the v3 result poll: backoff between attempts and a deadline, so an
        // occupant that never settles answers a conflict instead of retrying
        // forever on the coordination scheduler.
        CompletableFuture<Void> queued = new CompletableFuture<>();
        Awaiting wait = new Awaiting(queued, prepared, context, grant, externalChannelId);
        awaiting.put(prepared.getExecutionCallId(), wait);
        queued.whenComplete((ignored, error) ->
                awaiting.remove(prepared.getExecutionCallId(), wait));
        // close() sets closed, then sweeps awaiting, then shuts the scheduler
        // down. A wait that registers after the sweep would have its first
        // tick discarded by shutdownNow() and never settle its PREPARED row,
        // so re-read closed here: every close either swept this entry or is
        // already visible.
        if (closed.get()) {
            awaiting.remove(prepared.getExecutionCallId(), wait);
            RuntimeBrokerException refused = unavailable("runtime_admission_closed",
                    "Runtime broker is closing");
            try {
                settleStrandedPrepared(prepared, "dispatch_failed",
                        "Shared Workspace dispatch failed before claim");
            } catch (RuntimeException | Error failure) {
                refused.addSuppressed(failure);
            }
            discardUnusedExternal(wait).exceptionally(error -> null);
            throw refused;
        }
        Instant deadline = clock.instant().plus(resultWindow);
        AtomicInteger attempt = new AtomicInteger();
        Set<String> reconciledOccupants = ConcurrentHashMap.newKeySet();
        boolean sharedRead = verifiedPayload != null && verifiedPayload.readOnly();
        Runnable tick = new Runnable() {
            @Override
            public void run() {
                if (queued.isDone()) {
                    return;
                }
                try {
                    requireOpen(closed);
                    if (!clock.instant().isBefore(deadline)) {
                        // The slot never freed. The conflict below feeds a
                        // write-only future (dispatches is consumed solely by
                        // cancelPendingOperations), so it can never surface to
                        // the caller on its own. Settle the stranded PREPARED
                        // execution first, so the record the caller polls
                        // carries the refusal instead of hanging PREPARED with
                        // no dispatch owner.
                        settleStrandedPrepared(prepared, "dispatch_timeout",
                                "Shared Workspace dispatch slot did not free in time");
                        throw conflict("runtime_execution_conflict",
                                "Shared Workspace dispatch slot did not free in time");
                    }
                    ToolExecutionRecord waiting =
                            executionRepository.findByExecutionCallId(
                                    prepared.getExecutionCallId());
                    if (waiting == null || !waiting.sameIdentity(prepared)) {
                        queued.complete(null);
                        return;
                    }
                    // A claim this wait committed, whose dispatch then failed
                    // retryably before the row reached EXECUTING, leaves a
                    // DISPATCHING row this broker owns. Nothing renews or
                    // reconciles it, so reporting success here would complete
                    // the call over a dispatch that never ran: re-drive it. A
                    // DISPATCHING row under another owner is that attempt's
                    // work, and the wait completes as before.
                    if (waiting.getState()
                            == ToolExecutionRecord.State.DISPATCHING
                            && brokerOwnerId.equals(waiting.getDispatchOwner())) {
                        redrive(context, waiting, payload, grant,
                                externalChannelId, queued);
                        return;
                    }
                    if (waiting.getState()
                            != ToolExecutionRecord.State.PREPARED) {
                        queued.complete(null);
                        return;
                    }
                    bindingRegistry.requireReadySessionRecord(context);
                    bindingRepository.requireHarnessAdmission(
                            context.binding().getRequest(),
                            context.session().getScope(),
                            context.session().getHarnessSessionId(),
                            null);
                    ToolExecutionRecord next = executionRepository.claimValidatedDispatch(
                            prepared.getExecutionCallId(), brokerOwnerId,
                            dispatchLeaseDuration, verifiedPayload);
                    if (next == null) {
                        ToolExecutionRecord blocker = executionRepository.findSharedSlotBlocker(
                                context.binding().getBindingId(),
                                context.binding().getGeneration(),
                                prepared.getExecutionCallId(), sharedRead);
                        if (blocker != null
                                && blocker.getState() == ToolExecutionRecord.State.UNKNOWN) {
                            handleUnknownOccupant(prepared, blocker,
                                    reconciledOccupants, this, deadline, queued);
                            return;
                        }
                        if (blocker != null && isLapsedActiveOccupant(blocker)
                                && !executionState.awaitsResume(context, blocker)) {
                            ToolExecutionRecord fenced =
                                    executionState.fenceLapsedClaim(blocker);
                            if (fenced != null && (fenced.isTerminal()
                                    || fenced.getState()
                                            == ToolExecutionRecord.State.UNKNOWN)) {
                                if (!rescheduleImmediate(this)) {
                                    settleStrandedPrepared(prepared, "dispatch_failed",
                                            "Shared Workspace dispatch failed before claim");
                                    queued.completeExceptionally(unavailable(
                                            "runtime_admission_closed",
                                            "Runtime broker is closing"));
                                }
                                return;
                            }
                        }
                        scheduler.schedule(this,
                                RuntimeExecutionDispatcher.v3PollDelayMillis(
                                        attempt.getAndIncrement()),
                                TimeUnit.MILLISECONDS);
                    } else {
                        redrive(context, next, payload, grant,
                                externalChannelId, queued);
                    }
                } catch (RuntimeException | Error error) {
                    // A transient store or admission failure before the
                    // deadline is the contended state this wait exists for: the
                    // occupying dispatch holds the very binding row whose
                    // SELECT ... FOR UPDATE this tick takes, so a lock-wait
                    // timeout is most likely exactly while the slot is busy. It
                    // must reschedule like an occupied slot, not terminally
                    // settle a tool that was never attempted. The deadline is
                    // still the single ceiling: every tick re-reads it above.
                    if (retryableWaitFailure(error)
                            && clock.instant().isBefore(deadline)
                            && rescheduleTick(this, attempt)) {
                        return;
                    }
                    // Every exceptional exit feeds the same write-only future,
                    // so the stranded PREPARED row must settle here too or it
                    // hangs the caller's poll and fences the binding's release
                    // forever (the reconciler skips PREPARED rows).
                    try {
                        settleStrandedPrepared(prepared, "dispatch_failed",
                                "Shared Workspace dispatch failed before claim");
                    } catch (RuntimeException | Error settleFailure) {
                        error.addSuppressed(settleFailure);
                    }
                    queued.completeExceptionally(error);
                }
            }
        };
        try {
            scheduler.schedule(tick, 250, TimeUnit.MILLISECONDS);
        } catch (RuntimeException | Error rejected) {
            // The dispatch between the null claim and this first schedule can
            // race a closing broker: the scheduler is shut down, so the
            // PREPARED row would otherwise stay active with no owner and fence
            // the binding's release forever. Settle it before propagating,
            // exactly like the tick's own exceptional exit.
            awaiting.remove(prepared.getExecutionCallId(), wait);
            try {
                settleStrandedPrepared(prepared, "dispatch_failed",
                        "Shared Workspace dispatch failed before claim");
            } catch (RuntimeException | Error settleFailure) {
                rejected.addSuppressed(settleFailure);
            }
            discardUnusedExternal(wait).exceptionally(error -> null);
            throw rejected;
        }
        return queued.handle((ignored, error) -> discardUnusedExternal(wait)
                .<Void>handle((unused, discardError) -> {
                    if (error != null) {
                        if (discardError != null) {
                            error.addSuppressed(unwrap(discardError));
                        }
                        if (error instanceof RuntimeException runtime) {
                            throw runtime;
                        }
                        if (error instanceof Error fatal) {
                            throw fatal;
                        }
                        throw new CompletionException(error);
                    }
                    if (discardError != null) {
                        throw new CompletionException(unwrap(discardError));
                    }
                    return null;
                })).thenCompose(stage -> stage);
    }

    private CompletionStage<Void> discardUnusedExternal(Awaiting wait) {
        return safeStage(() -> externalShellLane.discardUnusedAfterWait(
                wait.context(), wait.prepared(), wait.grant(), wait.externalChannelId()));
    }

    /**
     * Drives a claim this wait owns and completes the wait with its outcome. A
     * claim whose dispatch fails retryably stays DISPATCHING; the next tick
     * re-enters here with the re-read row instead of reporting success.
     */
    private void redrive(SessionContext context, ToolExecutionRecord claimed,
            Map<String, Object> payload, RuntimePublicationGrant grant,
            String externalChannelId, CompletableFuture<Void> queued) {
        claimDispatcher.dispatch(context, claimed, payload, grant,
                externalChannelId).whenComplete((ignored, error) -> {
                    if (error == null) {
                        queued.complete(null);
                    } else {
                        queued.completeExceptionally(unwrap(error));
                    }
                });
    }

    /**
     * A store outage or a retryable refusal is transient by contract: the same
     * failure on the first attempt leaves the row PREPARED and answers a
     * retryable 503. Anything else — an unclassified invariant violation, a
     * non-retryable broker refusal or a JVM error — is terminal for this wait,
     * because the waiter owns the PREPARED row.
     */
    private static boolean retryableWaitFailure(Throwable error) {
        Throwable cause = unwrap(error);
        return cause instanceof StoreFailureException
                || cause instanceof RuntimeBrokerException failure
                        && failure.isRetryable();
    }

    /**
     * A closed broker shuts the scheduler down, so a rejected reschedule is
     * itself the terminal signal and the caller must settle the row.
     */
    private boolean rescheduleTick(Runnable tick, AtomicInteger attempt) {
        try {
            scheduler.schedule(tick,
                    RuntimeExecutionDispatcher.v3PollDelayMillis(
                            attempt.getAndIncrement()),
                    TimeUnit.MILLISECONDS);
            return true;
        } catch (RuntimeException | Error rejected) {
            return false;
        }
    }

    /**
     * A blocking {@code UNKNOWN} occupant gets one bounded reconcile attempt
     * for this wait's lifetime, then the waiter fails {@code dispatch_blocked}
     * instead of retrying until the result-window deadline. This is a
     * deliberate trade: an unresolved UNKNOWN is an answer, not a retry signal,
     * so an unreachable worker no longer stalls the wait for the whole window,
     * at the cost that a worker settling moments later still turns a transient
     * condition into a terminal tool refusal.
     */
    private void handleUnknownOccupant(ToolExecutionRecord prepared,
            ToolExecutionRecord blocker, Set<String> reconciledOccupants,
            Runnable tick, Instant deadline, CompletableFuture<Void> queued) {
        OccupantReconciler reconciler = occupantReconciler;
        if (reconciler == null
                || !reconciledOccupants.add(blocker.getExecutionCallId())) {
            failBlockedByUnknown(prepared, blocker, queued);
            return;
        }
        ScheduledFuture<?> watchdog = armDeadlineWatchdog(prepared, deadline, queued);
        // Run the reconcile and its completion callback on a separate executor,
        // isolated from the coordination scheduler that runs this tick and the
        // deadline watchdog so a blocking repository read cannot delay the
        // watchdog even if a caller injects a single-threaded scheduler.
        CompletableFuture
                .supplyAsync(() -> safeStage(() -> reconciler.reconcile(blocker)),
                        reconcileExecutor)
                .thenCompose(stage -> stage)
                .whenCompleteAsync((reconciled, error) -> {
                    try {
                        if (queued.isDone() || closed.get()) {
                            return;
                        }
                        if (error != null) {
                            Throwable cause = unwrap(error);
                            if (cause instanceof Error jvmError) {
                                try {
                                    settleStrandedPrepared(prepared, "dispatch_failed",
                                            "Shared Workspace dispatch failed before claim");
                                } catch (RuntimeException | Error settleFailure) {
                                    jvmError.addSuppressed(settleFailure);
                                }
                                queued.completeExceptionally(jvmError);
                                return;
                            }
                        }
                        boolean resolved = error == null && reconciled != null
                                && reconciled.isTerminal();
                        if (!resolved) {
                            try {
                                ToolExecutionRecord latest = executionRepository
                                        .findByExecutionCallId(blocker.getExecutionCallId());
                                resolved = latest == null || latest.isTerminal();
                            } catch (RuntimeException ignored) {
                                resolved = false;
                            }
                        }
                        if (resolved) {
                            if (!rescheduleImmediate(tick) && !queued.isDone()) {
                                try {
                                    settleStrandedPrepared(prepared, "dispatch_failed",
                                            "Shared Workspace dispatch failed before claim");
                                } catch (RuntimeException | Error ignored) {
                                    // Best-effort settle while broker is closing.
                                }
                                queued.completeExceptionally(unavailable(
                                        "runtime_admission_closed",
                                        "Runtime broker is closing"));
                            }
                            return;
                        }
                        failBlockedByUnknown(prepared, blocker, queued);
                    } finally {
                        // Cancel only after this callback settles the waiter or
                        // hands it to a scheduled retry: the blocker re-read and
                        // failBlockedByUnknown above hit the store synchronously,
                        // and a stall there must still answer dispatch_timeout.
                        if (watchdog != null) {
                            watchdog.cancel(false);
                        }
                    }
                }, reconcileExecutor);
    }

    /**
     * The reconcile stage is the one wait exit that stops re-reading the
     * deadline (the tick is not rescheduled until it completes). A hung store
     * read or an uncapped scan would otherwise strand the PREPARED row past
     * the result window, so this watchdog settles it dispatch_timeout exactly
     * like the tick's deadline branch. It runs on the coordination scheduler
     * while the reconcile is offloaded to a separate executor, so a blocking
     * repository read cannot stall the coordination timer and skip this
     * watchdog. The returned handle lets the completion path cancel it once the
     * reconcile settles.
     */
    private ScheduledFuture<?> armDeadlineWatchdog(ToolExecutionRecord prepared,
            Instant deadline, CompletableFuture<Void> queued) {
        long remainingMillis = Math.max(0L,
                Duration.between(clock.instant(), deadline).toMillis());
        try {
            return scheduler.schedule(() -> {
                if (queued.isDone() || closed.get()) {
                    return;
                }
                try {
                    settleStrandedPrepared(prepared, "dispatch_timeout",
                            "Shared Workspace dispatch slot did not free in time");
                } catch (RuntimeException | Error settleFailure) {
                    queued.completeExceptionally(conflict("runtime_execution_conflict",
                            "Shared Workspace dispatch slot did not free in time"));
                    return;
                }
                queued.completeExceptionally(conflict("runtime_execution_conflict",
                        "Shared Workspace dispatch slot did not free in time"));
            }, remainingMillis, TimeUnit.MILLISECONDS);
        } catch (RuntimeException | Error rejected) {
            // The scheduler is shut down (broker closing): the reconcile's own
            // completion path settles the row, and close() sweeps awaiting.
            return null;
        }
    }

    private void failBlockedByUnknown(ToolExecutionRecord prepared,
            ToolExecutionRecord blocker, CompletableFuture<Void> queued) {
        String message = "Shared Workspace dispatch slot is blocked by unresolved"
                + " UNKNOWN execution " + blocker.getExecutionCallId()
                + "; reconcile or retire the Workspace before continuing";
        try {
            settleStrandedPrepared(prepared, "dispatch_blocked", message);
        } catch (RuntimeException | Error settleFailure) {
            RuntimeBrokerException refusal =
                    conflict("runtime_execution_conflict", message);
            refusal.addSuppressed(settleFailure);
            queued.completeExceptionally(refusal);
            return;
        }
        queued.completeExceptionally(conflict("runtime_execution_conflict", message));
    }

    private boolean isLapsedActiveOccupant(ToolExecutionRecord blocker) {
        ToolExecutionRecord.State state = blocker.getState();
        return (state == ToolExecutionRecord.State.EXECUTING
                || state == ToolExecutionRecord.State.CANCEL_REQUESTED)
                && blocker.getDispatchLeaseUntil() != null
                && !blocker.getDispatchLeaseUntil().isAfter(clock.instant());
    }

    private boolean rescheduleImmediate(Runnable tick) {
        try {
            scheduler.schedule(tick, 0, TimeUnit.MILLISECONDS);
            return true;
        } catch (RuntimeException | Error rejected) {
            return false;
        }
    }

    private void settleStrandedPrepared(ToolExecutionRecord prepared,
            String errorType, String message) {
        ToolExecutionRecord stranded = executionRepository
                .findByExecutionCallId(prepared.getExecutionCallId());
        if (stranded != null && stranded.sameIdentity(prepared)
                && stranded.getState() == ToolExecutionRecord.State.PREPARED) {
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("executionStatus", "not_started");
            result.put("responseParts", List.of());
            if (stranded.getReference() != null
                    && isPublicationV3(stranded.getReference())) {
                result.put("capture", null);
            }
            result.put("error", Map.of("type", errorType, "message", message));
            executionRepository.settlePrepared(stranded, result, clock.instant());
        }
    }
}
