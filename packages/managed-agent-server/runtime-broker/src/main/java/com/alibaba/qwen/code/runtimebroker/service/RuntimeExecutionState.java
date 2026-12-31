package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.function.Consumer;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.MAX_CAS_ATTEMPTS;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.notFound;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;

final class RuntimeExecutionState {
    private static final Logger LOG = LoggerFactory.getLogger(RuntimeExecutionState.class);
    private final RuntimeBindingRepository bindingRepository;
    private final RuntimeSessionRepository sessionRepository;
    private final ToolExecutionRepository executionRepository;
    private final RuntimeTransport transport;
    private final String brokerOwnerId;
    private final Duration dispatchLeaseDuration;
    private final Clock clock;
    private final Instant openedAt;
    private final Consumer<String> onBackgroundSettled;

    RuntimeExecutionState(RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            RuntimeTransport transport,
            String brokerOwnerId,
            Duration dispatchLeaseDuration,
            Clock clock,
            Consumer<String> onBackgroundSettled) {
        this.bindingRepository = bindingRepository;
        this.sessionRepository = sessionRepository;
        this.executionRepository = executionRepository;
        this.transport = transport;
        this.brokerOwnerId = brokerOwnerId;
        this.dispatchLeaseDuration = dispatchLeaseDuration;
        this.clock = clock;
        this.openedAt = clock.instant();
        this.onBackgroundSettled = onBackgroundSettled == null ? ignored -> {} : onBackgroundSettled;
    }

    ToolExecutionRecord admitExecution(SessionContext context, ToolExecutionRecord candidate, boolean dispatch) {
        ToolExecutionRecord record = executionRepository.findByIdempotencyKey(candidate.getIdempotencyKey());
        if (record == null) {
            transport.requireExecutionAdmission(context.lease(), context.session());
            try {
                record = bindingRepository.admitExecution(sessionRepository, executionRepository, candidate);
            } catch (IllegalArgumentException exception) {
                throw conflict("runtime_execution_conflict", "execution identity is already in use", exception);
            }
        } else if (record.sameRequest(candidate) && !record.isTerminal()) {
            record = bindingRepository.admitExecution(sessionRepository, executionRepository, candidate);
            if (dispatch && (record.getState() == ToolExecutionRecord.State.PREPARED
                    || record.getState() == ToolExecutionRecord.State.DISPATCHING)) {
                transport.requireExecutionAdmission(context.lease(), context.session());
            }
        }
        if (!record.sameRequest(candidate)) {
            throw conflict("runtime_idempotency_conflict", "idempotency key belongs to another request");
        }
        return record;
    }

    void requireConfinedShellForDispatch(RuntimeScope scope, ToolExecutionRecord record, String toolName, Object input) {
        if (WorkspaceExecutionProfile.isConfined(scope.getCapabilityDigest())
                && !WorkspaceExecutionProfile.allowsConfinedShell(toolName, input)) {
            executionRepository.settlePrepared(record, Map.of(
                    "executionStatus", "not_started", "responseParts", List.of(),
                    "error", Map.of("type", WorkspaceExecutionProfile.CONFINEMENT_DENIED,
                            "message", "The selected Runtime admits only confined foreground Shell.")), clock.instant());
            throw WorkspaceExecutionProfile.confinementDenied();
        }
    }

    boolean settleExecution(ToolExecutionRecord original, Map<String, Object> result) {
        String executionCallId = original.getExecutionCallId();
        long dispatchGeneration = original.getDispatchGeneration();
        ToolExecutionRecord current = executionRepository
                .findByExecutionCallId(executionCallId);
        for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
            if (current == null || current.isTerminal()
                    || current.getState()
                            == ToolExecutionRecord.State.UNKNOWN
                    || !ownsDispatch(current, dispatchGeneration)
                    || !current.sameIdentity(original) || !current.sameAuthorization(original)) {
                return false;
            }
            ToolExecutionRecord replacement = current.withResult(result,
                    current.getLastSequence(), clock.instant());
            ToolExecutionRecord updated = executionRepository.compareAndSet(
                    current, replacement, brokerOwnerId,
                    dispatchGeneration);
            if (updated != null) {
                return true;
            }
            current = executionRepository.findByExecutionCallId(
                    executionCallId);
        }
        throw conflict("runtime_execution_state_conflict",
                "Runtime execution changed while settling");
    }

    void settleFailedReadClaim(ToolExecutionRecord claim, RuntimeException failure) {
        if (claim.getState() != ToolExecutionRecord.State.DISPATCHING || claim.isCancelRequested()
                || claim.getAuthorizedDispatchGeneration() != null) {
            return;
        }
        // Authorization may have committed before throwing. Only the original live claim can prove non-start.
        try {
            var result = RuntimeBrokerSupport.notStarted(claim, failure instanceof RuntimeBrokerException denied
                    ? denied : RuntimeBrokerSupport.unavailable(
                            "runtime_execution_dispatch_failed", "Runtime execution dispatch failed", null));
            executionRepository.compareAndSet(claim, claim.withResult(result, claim.getLastSequence(), clock.instant()),
                    brokerOwnerId, claim.getDispatchGeneration());
        } catch (RuntimeException cleanup) {
            if (cleanup != failure) {
                failure.addSuppressed(cleanup);
            }
        }
    }

    void markUnknown(ToolExecutionRecord original) {
        String executionCallId = original.getExecutionCallId();
        long dispatchGeneration = original.getDispatchGeneration();
        ToolExecutionRecord current = executionRepository
                .findByExecutionCallId(executionCallId);
        for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
            if (current == null || current.isTerminal()
                    || current.getState()
                            == ToolExecutionRecord.State.UNKNOWN
                    || !ownsDispatch(current, dispatchGeneration)
                    || !current.sameIdentity(original) || !current.sameAuthorization(original)) {
                return;
            }
            ToolExecutionRecord updated = executionRepository.compareAndSet(
                    current, current.withUnknown(), brokerOwnerId,
                    dispatchGeneration);
            if (updated != null) {
                return;
            }
            current = executionRepository.findByExecutionCallId(
                    executionCallId);
        }
        fenceLapsedClaim(current);
    }

    /** Whether another Broker process started this unfinished execution. */
    boolean heldElsewhere(ToolExecutionRecord record) {
        return (record.getState() == ToolExecutionRecord.State.EXECUTING
                        || record.getState() == ToolExecutionRecord.State.CANCEL_REQUESTED)
                && record.getDispatchOwner() != null
                && !brokerOwnerId.equals(record.getDispatchOwner());
    }

    /**
     * Whether an external Shell seems to run on without the Broker that started
     * it: that Broker renews its claim every third of the lease and missed one.
     * Only the caller still holds the grant the output needs. Its repeated start
     * keeps the Worker's channel open, and takes the claim over once it lapsed.
     */
    boolean lostItsBroker(SessionContext context, ToolExecutionRecord record) {
        return heldElsewhere(record) && RuntimeExecutionExternalShell.lane(context, record)
                && record.getDispatchLeaseUntil().isBefore(
                        clock.instant().plus(dispatchLeaseDuration.dividedBy(2)));
    }

    /**
     * Whether the claim of such a Shell must not be fenced yet: the caller has
     * one lease, from the lapse or from the start of this Broker, to resume it.
     */
    boolean awaitsResume(SessionContext context, ToolExecutionRecord record) {
        if (!lostItsBroker(context, record)) {
            return false;
        }
        Instant lapsed = record.getDispatchLeaseUntil();
        return clock.instant().isBefore((lapsed.isAfter(openedAt) ? lapsed : openedAt)
                .plus(dispatchLeaseDuration));
    }

    /**
     * Once a claim has lapsed, no compare-and-set can settle the record or
     * mark it UNKNOWN; the takeover fence in {@code claimDispatch} can still
     * mark it UNKNOWN. {@code claimDispatch} judges the lease by the
     * repository's clock and never writes over a live claim, whoever holds
     * it. A DISPATCHING record is left alone, since claiming it would hold a
     * dispatch nothing here is running.
     */
    ToolExecutionRecord fenceLapsedClaim(ToolExecutionRecord current) {
        if (current == null
                || (current.getState() != ToolExecutionRecord.State.EXECUTING
                        && current.getState()
                                != ToolExecutionRecord.State
                                        .CANCEL_REQUESTED)) {
            return current;
        }
        // Only this broker's own live claim comes back; a settled or fenced
        // record, or another broker's live claim, yields null and is read
        // again.
        ToolExecutionRecord claimed = executionRepository.claimDispatch(
                current.getExecutionCallId(), brokerOwnerId,
                dispatchLeaseDuration);
        return claimed != null ? claimed : executionRepository
                .findByExecutionCallId(current.getExecutionCallId());
    }

    ToolExecutionRecord requireOwnedExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        return requireOwnership(harnessSessionId, runtimeSessionId,
                executionCallId).record();
    }

    /** The Runtime Session that owns an execution of this Harness Session. */
    String requireOwner(String harnessSessionId, String executionCallId) {
        ToolExecutionRecord record = executionRepository
                .findByExecutionCallId(executionCallId);
        if (record == null
                || !record.getHarnessSessionId().equals(harnessSessionId)) {
            throw notFound("runtime_execution_not_found",
                    "Runtime execution was not found");
        }
        return record.getRuntimeSessionId();
    }

    /**
     * A terminal record comes back with the saved binding and Session rows
     * that prove its ownership; any other record comes back without them.
     */
    OwnedExecution requireOwnership(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        ToolExecutionRecord record = executionRepository
                .findByExecutionCallId(executionCallId);
        if (record == null) {
            throw notFound("runtime_execution_not_found",
                    "Runtime execution was not found");
        }
        if (!record.getHarnessSessionId().equals(harnessSessionId)
                || !record.getRuntimeSessionId().equals(runtimeSessionId)) {
            throw conflict("runtime_execution_conflict",
                    "Runtime execution belongs to another Session");
        }
        RuntimeBindingRecord binding = null;
        RuntimeSessionRecord session = null;
        if (record.isTerminal()) {
            binding = bindingRepository.findById(record.getBindingId());
            session = binding == null ? null : sessionRepository.findById(
                    binding.getRequest().getScope(), runtimeSessionId);
            if (binding == null || binding.getGeneration() != record.getRuntimeGeneration()
                    || session == null || !session.getBindingId().equals(record.getBindingId())
                    || session.getRuntimeGeneration() != record.getRuntimeGeneration()
                    || !session.getSession().getHarnessSessionId().equals(harnessSessionId)) {
                throw conflict("runtime_execution_conflict", "Saved execution ownership differs");
            }
        }
        return new OwnedExecution(record, binding, session);
    }

    /**
     * An execution whose outcome is already UNKNOWN keeps its own answer
     * when the generation that could tell more is no longer live: nothing
     * can change the record anymore, so a closed admission reads as the
     * record's UNKNOWN instead of replacing it. Any other failure, and any
     * record the caller does not own, keeps the original error.
     */
    CompletionStage<ToolExecutionRecord> unknownWhenAdmissionClosed(
            CompletionStage<ToolExecutionRecord> stage,
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        return stage.handle((record, error) -> {
            if (error == null) {
                return record;
            }
            Throwable cause = unwrap(error);
            if (cause instanceof RuntimeBrokerException exception
                    && "runtime_admission_closed".equals(exception.getCode())) {
                ToolExecutionRecord stored = executionRepository
                        .findByExecutionCallId(executionCallId);
                if (stored != null
                        && stored.getState() == ToolExecutionRecord.State.UNKNOWN
                        && stored.getHarnessSessionId().equals(harnessSessionId)
                        && stored.getRuntimeSessionId().equals(runtimeSessionId)) {
                    return stored;
                }
            }
            throw new CompletionException(cause);
        });
    }

    ToolExecutionRecord requireExecution(SessionContext context,
            String executionCallId) {
        ToolExecutionRecord record = executionRepository
                .findByExecutionCallId(executionCallId);
        if (record == null) {
            throw notFound("runtime_execution_not_found",
                    "Runtime execution was not found");
        }
        if (!record.getHarnessSessionId().equals(
                context.session().getHarnessSessionId())
                || !record.getRuntimeSessionId().equals(
                        context.session().getRuntimeSessionId())
                || !record.getBindingId().equals(
                        context.binding().getBindingId())
                || record.getRuntimeGeneration()
                        != context.binding().getGeneration()) {
            throw conflict("runtime_execution_conflict",
                    "Runtime execution belongs to another Session or "
                            + "Runtime generation");
        }
        return record;
    }

    /**
     * Settles an ownerless PREPARED parent stranded before dispatch and its
     * unstarted background sibling, returning the latest durable record.
     */
    ToolExecutionRecord settleStrandedPrepared(ToolExecutionRecord invocation) {
        if (invocation == null || invocation.getState() != ToolExecutionRecord.State.PREPARED
                || invocation.getDispatchOwner() != null) {
            return invocation;
        }
        try {
            ToolExecutionRecord settled = executionRepository.settlePrepared(
                    invocation, RuntimeBrokerSupport.skippedDispatch(invocation),
                    clock.instant());
            ToolExecutionRecord current = settled != null ? settled
                    : executionRepository.findByExecutionCallId(
                            invocation.getExecutionCallId());
            if (current != null) {
                settleUnstartedBackgroundSiblings(
                        invocation.getExecutionCallId(), current.getResult());
            }
            return current;
        } catch (RuntimeException failure) {
            LOG.warn("Failed to settle stranded PREPARED execution {}",
                    invocation.getExecutionCallId(), failure);
            return invocation;
        }
    }

    /**
     * The Runtime proved no process ever started: without this sibling
     * settle the `:process` row would count as alive forever, and no
     * shell release could ever pass busy again (round 6). Every arm that
     * settles the invocation with that proof — the dispatch poll, and the
     * reconcile resume — calls it, so no path back to SETTLED keeps the
     * sibling PREPARED.
     */
    void settleUnstartedBackgroundSiblings(String executionCallId,
            Map<String, Object> result) {
        if (result == null || !"not_started".equals(result.get("executionStatus"))) {
            return;
        }
        try {
            ToolExecutionRecord process = executionRepository
                    .findByExecutionCallId(executionCallId + ":process");
            if (process == null || process.isTerminal()) {
                return;
            }
            settleUnstartedBackgroundProcess(process, result);
        } catch (RuntimeException failure) {
            LOG.warn("Failed to settle unstarted background sibling for {}",
                    executionCallId, failure);
        }
    }

    void settleUnstartedBackgroundProcess(ToolExecutionRecord process,
            Map<String, Object> result) {
        Map<String, Object> settled = new LinkedHashMap<>();
        settled.put("state", "not_started");
        settled.put("executionStatus", "not_started");
        settled.put("evidence", result.get("error"));
        for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
            ToolExecutionRecord current = executionRepository
                    .findByExecutionCallId(process.getExecutionCallId());
            if (current == null || current.isTerminal()) {
                return;
            }
            if (executionRepository.settlePrepared(current, settled,
                    clock.instant()) != null) {
                return;
            }
        }
        throw conflict("runtime_execution_state_conflict",
                "Background process could not settle with its own generation");
    }

    void settleBackgroundProcess(ToolExecutionRecord process,
            Map<String, Object> view) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("state", "exited");
        result.put("evidence", view.get("evidence"));
        Object exitCode = view.get("evidence") instanceof Map<?, ?> evidence
                ? evidence.get("exitCode") : null;
        result.put("executionStatus", Integer.valueOf(0).equals(exitCode)
                ? "success" : "error");
        for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
            ToolExecutionRecord current = executionRepository
                    .findByExecutionCallId(process.getExecutionCallId());
            if (current == null || current.isTerminal()) {
                onBackgroundSettled.accept(process.getExecutionCallId());
                return;
            }
            if (executionRepository.settlePrepared(current, result,
                    clock.instant()) != null) {
                onBackgroundSettled.accept(process.getExecutionCallId());
                return;
            }
        }
        throw conflict("runtime_execution_state_conflict",
                "Background process could not settle with its own generation");
    }

    boolean ownsDispatch(ToolExecutionRecord current,
            long dispatchGeneration) {
        return dispatchGeneration == current.getDispatchGeneration()
                && brokerOwnerId.equals(current.getDispatchOwner());
    }

    record OwnedExecution(ToolExecutionRecord record,
            RuntimeBindingRecord binding, RuntimeSessionRecord session) {
    }
}
