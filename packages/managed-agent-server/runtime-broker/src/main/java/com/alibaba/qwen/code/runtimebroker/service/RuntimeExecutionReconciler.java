package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.ExecutionReconciliation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeExecutionStatus;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;

import java.time.Clock;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.evidenceUnavailable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.MAX_CAS_ATTEMPTS;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.isDetachedCapture;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.isPublicationV3;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.mapFailure;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.notFound;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireOpen;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unavailable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.externalShellNoStartAnswer;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;

final class RuntimeExecutionReconciler {
    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeExecutionState executionState;
    private final ToolExecutionRepository executionRepository;
    private final RuntimeProvisioner provisioner;
    private final RuntimeTransport transport;
    private final RuntimePublicationVerifier publicationVerifier;
    private final Duration operationLeaseDuration;
    private final Clock clock;
    private final ScheduledExecutorService scheduler;
    private final AtomicBoolean closed;
    private final ExecutionObservationCooldown observationCooldown;

    RuntimeExecutionReconciler(RuntimeBindingRegistry bindingRegistry,
            RuntimeExecutionState executionState,
            ToolExecutionRepository executionRepository,
            RuntimeProvisioner provisioner,
            RuntimeTransport transport,
            RuntimePublicationVerifier publicationVerifier,
            Duration operationLeaseDuration,
            Clock clock,
            ScheduledExecutorService scheduler,
            AtomicBoolean closed,
            ExecutionObservationCooldown observationCooldown) {
        this.bindingRegistry = bindingRegistry;
        this.executionState = executionState;
        this.executionRepository = executionRepository;
        this.provisioner = provisioner;
        this.transport = transport;
        this.publicationVerifier = publicationVerifier;
        this.operationLeaseDuration = operationLeaseDuration;
        this.clock = clock;
        this.scheduler = scheduler;
        this.closed = closed;
        this.observationCooldown = observationCooldown;
    }

    private final ConcurrentMap<String, CompletableFuture<ExecutionReconciliation>> reconciliations = new ConcurrentHashMap<>();

    void cancelPendingOperations() {
        reconciliations.values().forEach(future -> future.cancel(false));
    }

    CompletionStage<ToolExecutionRecord> measuredResult(ToolExecutionRecord original, int attempt) {
        if (!original.isSettled() || !RuntimeToolMeasurements.selected(original.getReference())
                || original.getResult() == null
                || original.getResult().containsKey(RuntimeToolMeasurements.FIELD)
                || RuntimeToolMeasurements.locallySettledWithoutDiagnostics(
                        original.getReference(), original.getResult())
                || attempt >= 100) {
            return CompletableFuture.completedFuture(original);
        }
        requireOpen(closed);
        return bindingRegistry.requireReadySession(original.getHarnessSessionId(), original.getRuntimeSessionId()).thenCompose(context -> {
            ToolExecutionRecord current = executionState.requireExecution(context, original.getExecutionCallId());
            if (current.getResult().containsKey(RuntimeToolMeasurements.FIELD)) {
                return CompletableFuture.completedFuture(current);
            }
            bindingRegistry.requireUsableLease(context);
            return transport.statusV4(context.lease(), context.session(), current.getReference(), 0).thenCompose(status -> {
                if ("settled".equals(status.get("state")) && status.get("result") instanceof Map<?, ?> raw) {
                    @SuppressWarnings("unchecked")
                    Map<String, Object> observed = (Map<String, Object>) raw;
                    Map<String, Object> before = new LinkedHashMap<>(RuntimeToolMeasurements.base(current.getResult()));
                    Map<String, Object> after = new LinkedHashMap<>(RuntimeToolMeasurements.base(observed));
                    normalizeCaptureDelivery(before);
                    normalizeCaptureDelivery(after);
                    if (!BrokerValues.sameJsonMap(before, after)) {
                        throw conflict("runtime_execution_conflict", "Original measured tool result changed");
                    }
                    ToolExecutionRecord updated = executionRepository.attachMeasurements(current, RuntimeToolMeasurements.metadata(observed));
                    return updated != null ? CompletableFuture.completedFuture(updated)
                            : measuredResult(executionState.requireExecution(context, current.getExecutionCallId()), attempt + 1);
                }
                if ("unknown".equals(status.get("state"))) {
                    return CompletableFuture.completedFuture(current);
                }
                CompletableFuture<ToolExecutionRecord> next = new CompletableFuture<>();
                next.orTimeout(operationLeaseDuration.toMillis(), TimeUnit.MILLISECONDS);
                scheduler.schedule(() -> safeStage(() -> measuredResult(current, attempt + 1)).whenComplete((value, failure) -> {
                    if (failure == null) {
                        next.complete(value);
                    } else {
                        next.completeExceptionally(failure);
                    }
                }), 50, TimeUnit.MILLISECONDS);
                return next;
            });
        }).exceptionallyCompose(failure -> {
            Throwable cause = unwrap(failure);
            if (cause instanceof RuntimeBrokerException problem && (problem.getStatusCode() == 404 || problem.getStatusCode() == 503)) {
                return CompletableFuture.completedFuture(original);
            }
            return CompletableFuture.failedFuture(cause);
        });
    }

    private static void normalizeCaptureDelivery(Map<String, Object> result) {
        if (result.get("capture") instanceof Map<?, ?> capture) {
            Map<String, Object> copy = new LinkedHashMap<>();
            capture.forEach((key, value) -> {
                if (!"deliveryStatus".equals(key)) {
                    copy.put((String) key, value);
                }
            });
            result.put("capture", copy);
        }
    }

    CompletionStage<Map<String, Object>> acknowledgeMeasured(SessionContext context, ToolExecutionRecord original,
            Map<String, Object> receipt) {
        return measuredResult(original, 0).thenCompose(record -> {
            if (RuntimeToolMeasurements.locallySettledWithoutDiagnostics(
                    record.getReference(), record.getResult())) {
                return CompletableFuture.completedFuture(Map.of("state", "settled"));
            }
            return transport.acknowledgeV4(context.lease(), context.session(),
                    record.getReference(), record.getResult(), receipt)
                    .thenApply(ignored -> Map.of("state", "settled"));
        });
    }

    /**
     * Asks the original Runtime once whether an {@code UNKNOWN} execution
     * settled, and settles the record only on that evidence. Any other
     * answer, and any failure, leaves it {@code UNKNOWN}. This never executes
     * or re-claims the dispatch, and it never retries: polling belongs to
     * the caller. A record that is not {@code UNKNOWN} is answered from the
     * repository before any Session or liveness check.
     */
    CompletionStage<ExecutionReconciliation> reconcileExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        requireOpen(closed);
        String harnessId = BrokerValues.requireHarnessSessionId(harnessSessionId,
                "harnessSessionId");
        String runtimeId = BrokerValues.requireRuntimeSessionId(runtimeSessionId,
                "runtimeSessionId");
        String executionId = TerminalHolds.checkedExecutionCallId(executionCallId);
        return mapFailure(safeStage(() -> reconcile(harnessId, runtimeId,
                executionId)), "runtime_execution_reconcile_failed",
                "Runtime execution reconciliation failed");
    }

    /**
     * The HTTP face's automatic observation of an UNKNOWN execution: the
     * same evidence-only lookup as {@link #reconcileExecution}, except that
     * a lookup that just ran cools the execution for a short window, so
     * rapid polling shares the one answer instead of fanning every request
     * through to the worker (issue #13183 saw hundreds of status calls per
     * execution this way).
     */
    CompletionStage<ExecutionReconciliation> observeExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        requireOpen(closed);
        String harnessId = BrokerValues.requireHarnessSessionId(harnessSessionId,
                "harnessSessionId");
        String runtimeId = BrokerValues.requireRuntimeSessionId(runtimeSessionId,
                "runtimeSessionId");
        String executionId = TerminalHolds.checkedExecutionCallId(executionCallId);
        return mapFailure(safeStage(() -> reconcile(harnessId, runtimeId,
                executionId, true)), "runtime_execution_reconcile_failed",
                "Runtime execution reconciliation failed");
    }

    private CompletionStage<ExecutionReconciliation> reconcile(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        return reconcile(harnessSessionId, runtimeSessionId, executionCallId,
                false);
    }

    private CompletionStage<ExecutionReconciliation> reconcile(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId, boolean cooled) {
        ToolExecutionRecord unknown = executionState.requireOwnedExecution(harnessSessionId,
                runtimeSessionId, executionCallId);
        if (unknown.getState() != ToolExecutionRecord.State.UNKNOWN) {
            return CompletableFuture.completedFuture(notUnknown(unknown,
                    null));
        }
        return safeStage(() -> reconcileUnknown(harnessSessionId, runtimeSessionId, unknown, cooled))
                .whenComplete((ignored, error) -> {
                    if (error != null) {
                        bindingRegistry.workerFailed(unknown.getBindingId());
                    }
                });
    }

    private CompletionStage<ExecutionReconciliation> reconcileUnknown(
            String harnessSessionId, String runtimeSessionId,
            ToolExecutionRecord unknown, boolean cooled) {
        if (isPublicationV3(unknown.getReference())
                && publicationVerifier != null) {
            Map<String, Object> durable = publicationVerifier.finished(unknown);
            if (durable != null) {
                return CompletableFuture.completedFuture(absorbRuntimeStatus(unknown,
                        requireRuntimeStatus(Map.of("state", "settled", "result", durable)), false));
            }
        }
        CompletableFuture<SessionContext> local = bindingRegistry.session(
                runtimeSessionId);
        // Process-local Sessions are keyed by Runtime Session id alone, so a
        // Session another Harness holds under the same id is not a route.
        SessionContext context = local == null || !local.isDone()
                || local.isCompletedExceptionally() ? null : local.join();
        if (context == null || !context.session().getHarnessSessionId()
                .equals(harnessSessionId)) {
            // No attested route in this process yet: ask for adoption only
            // while the original generation could still answer.
            return bindingRegistry.persistedSession(harnessSessionId, runtimeSessionId)
                    .thenApply(ignored -> {
                        bindingRegistry.requireAnswerableBinding(unknown);
                        throw unavailable("runtime_reconciliation_required",
                                "Runtime Session is not active in this "
                                        + "Broker process; adopt its binding "
                                        + "and acquire the Session again");
                    });
        }
        return reconcileInContext(context, unknown, false, cooled);
    }

    /** Adoption may have checked while the tool was still running. */
    CompletionStage<ToolExecutionRecord> observeForeign(SessionContext context, ToolExecutionRecord current) {
        if (!executionState.heldElsewhere(current)) {
            return CompletableFuture.completedFuture(current);
        }
        return reconcileInContext(context, current, true, true)
                .thenApply(ExecutionReconciliation::getRecord)
                .toCompletableFuture()
                // Bound this poll without abandoning the shared Worker lookup.
                .completeOnTimeout(current, 2, TimeUnit.SECONDS);
    }

    CompletionStage<ExecutionReconciliation> reconcileInContext(
            SessionContext context, ToolExecutionRecord unknown,
            boolean takeover) {
        return reconcileInContext(context, unknown, takeover, false);
    }

    CompletionStage<ExecutionReconciliation> reconcileInContext(
            SessionContext context, ToolExecutionRecord unknown,
            boolean takeover, boolean cooled) {
        requireOpen(closed);
        // Only the binding generation the execution was dispatched to,
        // reached through this process's attested lease, may answer.
        bindingRegistry.requireAnswerableBinding(unknown);
        bindingRegistry.requireReadySessionRecord(context);
        // A Session keeps its binding generation for life, so a mismatch
        // means inconsistent records rather than something a retry fixes.
        if (!unknown.getBindingId().equals(context.binding().getBindingId())
                || unknown.getRuntimeGeneration()
                        != context.binding().getGeneration()) {
            throw conflict("runtime_execution_conflict",
                    "Runtime execution belongs to another Runtime "
                            + "generation");
        }
        if (!bindingRegistry.hasBinding(context.binding().getBindingId())) {
            // Local invalidation revokes this route even if its persistent
            // fence failed. A new observation must establish recovery evidence.
            throw evidenceUnavailable();
        }
        if (!provisioner.isUsable(context.lease())) {
            // Same retirement as every other operation on a dead lease; the
            // original Runtime is gone, so no answer can come.
            bindingRegistry.invalidateBinding(context.binding());
            throw evidenceUnavailable();
        }
        if (isPublicationV3(unknown.getReference())
                && WorkspaceExecutionProfile.usesExternalBrokerPull(
                        context.binding().getRequest())) {
            Map<String, Object> durable = publicationVerifier == null
                    ? null : publicationVerifier.finished(unknown);
            if (durable != null) {
                // The drain already finished but its settle did not land. That
                // envelope is the outcome, and it needs no worker: this arm
                // runs precisely when the original worker may be gone.
                return CompletableFuture.completedFuture(absorbRuntimeStatus(unknown,
                        requireRuntimeStatus(Map.of("state", "settled", "result", durable)), takeover));
            }
            bindingRegistry.requireLiveBinding(context.binding());
            return lookupOnce(context, unknown, takeover, cooled, true);
        }
        // Adoption can re-register the binding at a different endpoint than
        // the one this Session was acquired with; that stale route must not be
        // used, so the lookup fails as runtime_reconciliation_required.
        bindingRegistry.requireLiveBinding(context.binding());
        return lookupOnce(context, unknown, takeover, cooled, false);
    }

    private CompletionStage<ExecutionReconciliation> lookupOnce(
            SessionContext context, ToolExecutionRecord unknown,
            boolean takeover, boolean cooled, boolean drainProofLane) {
        String executionId = unknown.getExecutionCallId();
        if (cooled) {
            ExecutionReconciliation cached =
                    observationCooldown.cooled(executionId, unknown);
            if (cached != null) {
                return CompletableFuture.completedFuture(cached);
            }
        }
        CompletableFuture<ExecutionReconciliation> created =
                new CompletableFuture<>();
        CompletableFuture<ExecutionReconciliation> existing =
                reconciliations.putIfAbsent(executionId, created);
        if (existing != null) {
            return existing;
        }
        // Bridge into a future this service owns, so nothing the transport
        // returns or throws can leave the in-flight slot claimed, and bound
        // it so a hung transport call cannot hold the slot and every later
        // poll. Repository work afterwards relies on its own timeouts.
        CompletableFuture<Answer> lookup = new CompletableFuture<>();
        try {
            CompletionStage<Map<String, Object>> query = safeStage(() ->
                    RuntimeToolMeasurements.selected(unknown.getReference())
                            ? transport.statusV4(context.lease(), context.session(),
                                    unknown.getReference(), unknown.getLastSequence())
                                    .thenApply(RuntimeBrokerSupport::projectV3Status)
                            : isPublicationV3(unknown.getReference())
                            ? transport.statusV3(context.lease(), context.session(),
                                    unknown.getReference(), unknown.getLastSequence())
                                    .thenApply(RuntimeBrokerSupport::projectV3Status)
                            : transport.status(context.lease(), context.session(),
                                    unknown.getReference(), unknown.getLastSequence()));
            query
                    .whenComplete((status, error) -> {
                        if (error == null) {
                            fenceUnknown(context, unknown, status).whenComplete((answer, failure) -> {
                                if (failure == null) {
                                    lookup.complete(answer);
                                } else {
                                    lookup.completeExceptionally(unwrap(failure));
                                }
                            });
                        } else {
                            lookup.completeExceptionally(error);
                        }
                    });
        } catch (RuntimeException | Error exception) {
            lookup.completeExceptionally(exception);
        }
        lookup.orTimeout(operationLeaseDuration.toMillis(),
                TimeUnit.MILLISECONDS);
        // Every caller, joined or not, maps failures in reconcileExecution.
        lookup.handle((answer, error) -> {
            if (takeover) {
                requireOpen(closed);
            }
            if (error != null) {
                bindingRegistry.workerFailed(unknown.getBindingId());
                if (takeover && !(unwrap(error) instanceof Error)) {
                    return new ExecutionReconciliation(unknown,
                            ExecutionReconciliation.Outcome.UNRESOLVED, null);
                }
                throw new CompletionException(unwrap(error));
            }
            if (answer.lossEvidenceId() != null) {
                return abandonFenced(unknown, answer.lossEvidenceId());
            }
            try {
                return absorbRuntimeStatus(unknown, requireRuntimeStatus(answer.status()), takeover, drainProofLane);
            } catch (RuntimeBrokerException failure) {
                if (takeover && "runtime_execution_status_invalid".equals(failure.getCode())) {
                    return new ExecutionReconciliation(unknown,
                            ExecutionReconciliation.Outcome.UNRESOLVED, null);
                }
                throw failure;
            }
        })
                .whenComplete((reconciled, error) -> {
                    // An Error is not a lookup answer: both paths above
                    // refuse to downgrade one, so the cache must not either.
                    if (cooled && (error == null
                            || !(unwrap(error) instanceof Error))) {
                        // Stamp before dropping the in-flight slot, so no
                        // sequential observer can slip between them and fan
                        // through to the worker. A failed lookup cools as
                        // UNRESOLVED: the Runtime was just unreachable, and
                        // hammering it changes nothing.
                        observationCooldown.stamp(executionId,
                                error == null ? reconciled
                                        : new ExecutionReconciliation(unknown,
                                                ExecutionReconciliation.Outcome
                                                        .UNRESOLVED, null));
                    }
                    reconciliations.remove(executionId, created);
                    if (error == null) {
                        created.complete(reconciled);
                    } else {
                        created.completeExceptionally(unwrap(error));
                    }
                });
        return created;
    }

    /** A lookup's status, and the evidence of a fence when the Runtime gave the invocation up. */
    private record Answer(Map<String, Object> status, String lossEvidenceId) { }

    /**
     * An external worker that restarted in place knows none of the calls of its previous process. Only for a record
     * that is already UNKNOWN is it asked to give the call up: right after a dispatch, the request may still arrive.
     */
    private CompletionStage<Answer> fenceUnknown(SessionContext context, ToolExecutionRecord record,
            Map<String, Object> status) {
        if (status == null || !"unknown".equals(status.get("state"))
                || record.getState() != ToolExecutionRecord.State.UNKNOWN
                || ProviderRuntimeProtocol.isReference(record.getReference())
                || !WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(context.binding().getRequest())) {
            return CompletableFuture.completedFuture(new Answer(status, null));
        }
        // An older worker refuses the request; the record then stays UNKNOWN, as without it.
        return safeStage(() -> transport.fence(context.lease(), context.session(), record.getReference()))
                .handle((evidenceId, error) -> {
                    if (error != null && unwrap(error) instanceof Error fatal) {
                        throw fatal;
                    }
                    return new Answer(status, error == null ? evidenceId : null);
                });
    }

    private ExecutionReconciliation abandonFenced(ToolExecutionRecord unknown, String evidenceId) {
        ToolExecutionRecord current = unknown;
        for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS && current != null; attempt++) {
            if (current.getState() != ToolExecutionRecord.State.UNKNOWN) {
                return notUnknown(current, "unknown");
            }
            // A racing cancel advances the version; re-read and retry.
            ToolExecutionRecord abandoned = executionRepository.abandonFenced(current, evidenceId, clock.instant());
            if (abandoned != null) {
                return notUnknown(abandoned, "unknown");
            }
            current = executionRepository.findByExecutionCallId(unknown.getExecutionCallId());
        }
        throw unavailable("runtime_execution_reconcile_failed", "Runtime execution changed while reconciling");
    }

    private static ExecutionReconciliation notUnknown(
            ToolExecutionRecord record, String runtimeState) {
        return new ExecutionReconciliation(record,
                record.getState() == ToolExecutionRecord.State.ABANDONED
                        ? ExecutionReconciliation.Outcome.ABANDONED
                        : record.isSettled() ? ExecutionReconciliation.Outcome.ALREADY_SETTLED
                                : ExecutionReconciliation.Outcome.IN_FLIGHT, runtimeState);
    }

    static RuntimeExecutionStatus requireRuntimeStatus(Map<String, Object> status) {
        try {
            return RuntimeExecutionStatus.from(status);
        } catch (IllegalArgumentException exception) {
            throw invalidStatus(exception);
        }
    }

    ExecutionReconciliation absorbRuntimeStatus(ToolExecutionRecord unknown,
            RuntimeExecutionStatus status, boolean takeover) {
        return absorbRuntimeStatus(unknown, status, takeover, false);
    }

    private ExecutionReconciliation absorbRuntimeStatus(ToolExecutionRecord unknown,
            RuntimeExecutionStatus status, boolean takeover, boolean drainProofLane) {
        String runtimeState = status.state().wireName();
        if (status.state() != RuntimeExecutionStatus.State.SETTLED) {
            ToolExecutionRecord latest = executionRepository
                    .findByExecutionCallId(unknown.getExecutionCallId());
            ToolExecutionRecord current = latest == null ? unknown : latest;
            return current.getState() == ToolExecutionRecord.State.UNKNOWN
                    ? new ExecutionReconciliation(current,
                            ExecutionReconciliation.Outcome.UNRESOLVED,
                            runtimeState)
                    : notUnknown(current, runtimeState);
        }
        Map<String, Object> result = status.result();
        // A worker's settled envelope only identifies local bytes. Only a
        // durable Broker publication or a no-start receipt can settle this lane.
        // The start of a background process has no output of its own.
        if (drainProofLane && !externalShellNoStartAnswer(result) && !isDetachedCapture(result)) {
            if (takeover) {
                return new ExecutionReconciliation(unknown,
                        ExecutionReconciliation.Outcome.UNRESOLVED, null);
            }
            throw conflict("workspace_close_identity_unverified",
                    "External Shell capture has not been drained into its publication");
        }
        try {
            // Validate before writing, so an invalid result is reported as
            // the Runtime's fault rather than as a repository failure. A
            // not_started status is accepted only as the Runtime's own
            // terminal answer; the Broker never derives it.
            unknown.resolveUnsettled(result, clock.instant());
        } catch (IllegalArgumentException | RuntimeBrokerException exception) {
            throw invalidStatus(exception);
        }
        ToolExecutionRecord current = unknown;
        for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
            if (current == null) {
                throw notFound("runtime_execution_not_found",
                        "Runtime execution was not found");
            }
            if (!current.needsReconciliation()
                    || !takeover && current.getState() != ToolExecutionRecord.State.UNKNOWN) {
                return notUnknown(current, runtimeState);
            }
            if (takeover) {
                requireOpen(closed);
            }
            if (!current.sameIdentity(unknown)) {
                throw conflict("runtime_execution_conflict", "Execution identity changed while reconciling");
            }
            // A racing cancel advances the version; re-read and retry.
            ToolExecutionRecord resolved = takeover
                    ? executionRepository.resolveUnsettled(current, result, clock.instant())
                    : executionRepository.resolveUnknown(current, result, clock.instant());
            if (resolved != null) {
                executionState.settleUnstartedBackgroundSiblings(
                        unknown.getExecutionCallId(), result);
                return new ExecutionReconciliation(resolved,
                        ExecutionReconciliation.Outcome.RESOLVED,
                        runtimeState);
            }
            current = executionRepository.findByExecutionCallId(
                    unknown.getExecutionCallId());
        }
        // The record is still UNKNOWN, so the next poll can try again.
        throw unavailable("runtime_execution_reconcile_failed",
                "Runtime execution changed while reconciling");
    }

    private static RuntimeBrokerException invalidStatus(Throwable cause) {
        return new RuntimeBrokerException(502,
                "runtime_execution_status_invalid",
                "Runtime execution lookup returned an invalid status", false,
                cause);
    }
}
