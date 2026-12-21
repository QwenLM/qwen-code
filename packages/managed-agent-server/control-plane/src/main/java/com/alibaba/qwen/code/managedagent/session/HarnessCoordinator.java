package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceStream;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessDisabledException;
import com.alibaba.qwen.code.managedagent.contracts.harness.HostedHarnessRecoveryDeclinedException;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimingCollector;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapabilityFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessGenerationFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessProtocolFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessSessionRefusedFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessTransportFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import jakarta.annotation.PreDestroy;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DeadlockLoserDataAccessException;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.time.Clock;
import java.time.Duration;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;

@Component
public class HarnessCoordinator {
    // The 409s whose wait provably ends on its own: a fenced
    // predecessor's writer lease lapses, so retrying past the budget's
    // window is exactly the wait D9a meant. The exemption is
    // keyed on the lease's own wire codes, never on a catch-all code:
    // `hosted_turn_recovery_required` covers arbitrary takeover failures
    // including refusals no retry can change, so exempting IT wedged a
    // durable refusal in an unbounded retry (R6-1). Every other body shape
    // meets the budget — including `hosted_session_already_attached`, which
    // looks transient but is not: the daemon drops an attachment only on
    // an explicit detach or delete, and this control plane never detaches.
    // `hosted_prompt_recovery_required` is absent not by oversight: it only
    // arrives after markSubmissionAttempted, where the budget is bypassed
    // anyway, so an entry could never change an outcome.
    // A boot lapse ends the same way: the writer re-acquires once its boot
    // polls again, or a successor claims the Session.
    private static final Set<String> LEASE_BOUNDED_409_CODES =
            Set.of("managed_session_writer_conflict", "managed_session_writer_boot_lapsed");
    // Capacity discovery and ownership handoff postpone execution; a
    // waiting Turn has no failed execution attempt to charge.
    private static final Set<String> POOL_OWNERSHIP_WAIT_CODES = Set.of(
            "harness_owner_still_live", "harness_placement_changed",
            "harness_placement_quiescing", "harness_placement_released");
    // `hosted_turn_recovery_in_progress` is the ONLY refusal the daemon
    // provably clears under its own recovery channel: the wake pump
    // settles the park the prompt route still sees. A user Turn arriving
    // in that window must outlive the park, whatever the shared budget
    // already bought on durable refusals — the durable meaning stays on
    // `hosted_turn_recovery_required` and still meets the budget.
    private static final Set<String> TRANSIENT_RECOVERY_WINDOW_409_CODES =
            Set.of("hosted_turn_recovery_in_progress");
    // A generation change on a bound Session is exempt from the retry
    // budget because one change is bounded by the prior generation's
    // lease. A Harness that restarts between every attempt keeps throwing
    // it, though, and the exemption alone would retry such a Turn forever
    // with nothing to tell it from a healthy retry. The exemption therefore
    // lapses once the Turn has gone this many budgets without journaled
    // progress (review round 3, R3-6). Pool waits age the same way: a
    // closing Session, a full cold-open slot or an ownership handoff that
    // never resolves — a caller can fill an instance's cold-open slots with
    // its own suspended Sessions — must not keep a Turn retrying forever
    // either. The cap reads consecutive_failures, so it bounds the whole
    // run without progress that ends on a capped wait, whatever wait
    // family filled the run: no counter tells the families apart. A zero
    // budget is floored to one so a single change still re-attaches
    // (review round 1, R1-1 and R1-8).
    private static final int WAIT_CHURN_BUDGET_FACTOR = 4;
    private static final int CLAIM_DEADLOCK_ATTEMPTS = 3;
    private static final long CLAIM_DEADLOCK_BACKOFF_MS = 25L;
    private static final Logger LOG = LoggerFactory.getLogger(
            HarnessCoordinator.class);
    private final AgentStateStore store;
    private final HarnessConnector harness;
    private final HarnessEventProjector projector;
    private final RuntimeWarmer runtimeWarmer;
    private final ExecutorService executor;
    private final Clock clock;
    private final Duration leaseDuration;
    private final Duration renewInterval;
    private final Duration retryInitialDelay;
    private final Duration retryMaxDelay;
    private final Duration preparationTimeout;
    private final int maxPreAdmissionRetries;
    private final int maxPostAdmissionRetries;
    private final Duration batchInterval;
    private final int batchMaxEvents;
    private final int batchMaxBytes;
    private final Duration claimDeadline;
    private final boolean phaseTimingsPersistenceEnabled;
    private final LeaseRenewalRunner runner =
            new LeaseRenewalRunner("managed-agent-dispatch-lease");
    private final String owner = runner.owner();
    private final Set<String> cancellations = ConcurrentHashMap.newKeySet();
    // See cancelAdmittedTurn: forced cancellation takeover loads are paced
    // per Turn, far below the ~500ms lease-renewal cadence that re-runs
    // the coded-refusal pair (the round-10 hot loop).
    private static final long TAKEOVER_LOAD_MIN_INTERVAL_MS = 5_000;
    private static final int TAKEOVER_PACE_PRUNE_THRESHOLD = 256;
    private final Map<String, Long> takeoverPace = new ConcurrentHashMap<>();
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;
    private volatile ActionParkingMetrics actionParkingMetrics = ActionParkingMetrics.NOOP;
    private volatile ManagedMetrics metrics = ManagedMetrics.NOOP;

    @Autowired(required = false)
    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    @Autowired(required = false)
    public void configureActionParkingMetrics(ActionParkingMetrics value) {
        this.actionParkingMetrics = value == null ? ActionParkingMetrics.NOOP : value;
    }

    @Autowired(required = false)
    public void configureMetrics(ManagedMetrics value) {
        this.metrics = value == null ? ManagedMetrics.NOOP : value;
    }
    // A pull holder keeps a cancelling Turn, so its cancel is re-sent at this
    // pace until the holder's pusher ingests the terminal.
    private static final Duration HELD_CANCEL_PACE = Duration.ofSeconds(5);
    private static final Duration PLACEMENT_DRAIN_RETRY_DELAY =
            Duration.ofMillis(100);

    public HarnessCoordinator(AgentStateStore store,
            HarnessConnector harness, HarnessEventProjector projector,
            RuntimeWarmer runtimeWarmer, @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentClock") Clock clock, ManagedAgentSettings properties) {
        this.store = store;
        this.harness = harness;
        this.projector = projector;
        this.runtimeWarmer = runtimeWarmer;
        this.executor = executor;
        this.clock = clock;
        this.leaseDuration = properties.getDispatch().getLeaseDuration();
        this.renewInterval = properties.getDispatch()
                .getLeaseRenewInterval();
        this.retryInitialDelay = properties.getDispatch()
                .getRetryInitialDelay();
        this.retryMaxDelay = properties.getDispatch().getRetryMaxDelay();
        this.preparationTimeout = properties.getHarness().getLoadTimeout();
        Duration configuredClaimDeadline = properties.getHarness().getClaimDeadline();
        this.claimDeadline = configuredClaimDeadline == null ? Duration.ofSeconds(120) : configuredClaimDeadline;
        this.phaseTimingsPersistenceEnabled = properties.getDiagnostics() == null
                || properties.getDiagnostics().isPhaseTimingsPersistenceEnabled();
        if (claimDeadline.isNegative() || claimDeadline.isZero()) {
            throw new IllegalStateException("Hosted Harness claim deadline must be positive");
        }
        this.maxPreAdmissionRetries = properties.getDispatch()
                .getMaxPreAdmissionRetries();
        this.maxPostAdmissionRetries = properties.getDispatch()
                .getMaxPostAdmissionRetries();
        this.batchInterval = properties.getEvents().getBatchInterval();
        this.batchMaxEvents = properties.getEvents().getBatchMaxEvents();
        this.batchMaxBytes = properties.getEvents().getBatchMaxBytes();
        if (preparationTimeout.isNegative() || preparationTimeout.isZero()) {
            throw new IllegalStateException(
                    "Managed Runtime preparation timeout must be positive");
        }
        if (batchInterval.isNegative() || batchInterval.isZero()
                || batchMaxEvents <= 0 || batchMaxBytes <= 0) {
            throw new IllegalStateException(
                    "Managed event batch limits must be positive");
        }
        int maxOperationRetries = properties.getDispatch()
                .getMaxOperationRetries();
        if (retryInitialDelay.isNegative() || retryInitialDelay.isZero()
                || retryMaxDelay.compareTo(retryInitialDelay) < 0) {
            throw new IllegalStateException(
                    "Managed dispatch retry delays are invalid:"
                            + " retry-initial-delay=" + retryInitialDelay
                            + " retry-max-delay=" + retryMaxDelay);
        }
        if (maxPreAdmissionRetries < 0 || maxPostAdmissionRetries < 0
                || maxOperationRetries < 0) {
            throw new IllegalStateException(
                    "Managed dispatch retry limits are invalid:"
                            + " max-pre-admission-retries="
                            + maxPreAdmissionRetries
                            + " max-post-admission-retries="
                            + maxPostAdmissionRetries
                            + " max-operation-retries=" + maxOperationRetries);
        }
        if (maxPostAdmissionRetries < maxPreAdmissionRetries) {
            throw new IllegalStateException(
                    "Managed dispatch retry limits are invalid:"
                            + " max-pre-admission-retries="
                            + maxPreAdmissionRetries
                            + " exceeds max-post-admission-retries="
                            + maxPostAdmissionRetries);
        }
        // The scheduler receives toMillis(): a renew interval that is
        // positive but below a millisecond still dies on the worker thread,
        // and one without margin against the lease loses the lease to the
        // first late renewal, surfacing later as hosted_harness_unavailable.
        if (renewInterval.toMillis() <= 0
                || renewInterval.toMillis() > leaseDuration.toMillis() / 2) {
            throw new IllegalStateException(
                    "Managed dispatch lease limits are invalid: renew"
                            + " interval must be at least one millisecond and"
                            + " at most half the lease duration");
        }
    }

    public void dispatch(String tenantId, String sessionId, String turnId) {
        runner.dispatchOnce(executor, key(tenantId, sessionId, turnId),
                () -> coordinate(tenantId, sessionId, turnId));
    }

    public void cancel(String tenantId, String sessionId, String turnId) {
        dispatch(tenantId, sessionId, turnId);
        executor.execute(() -> cancelAdmittedTurn(tenantId, sessionId,
                turnId, false));
    }

    private boolean worktreeReady(String tenantId, String sessionId) {
        var worktree = store.findSessionWorktree(tenantId, sessionId);
        return worktree == null || "ready".equals(worktree.state());
    }

    @Scheduled(scheduler = "managedAgentScheduler", fixedDelayString =
            "${qwen.managed-agent.dispatch.scan-delay:1s}")
    public void recoverExpiredTurns() {
        if (!harness.isAvailable()) {
            return;
        }
        for (DispatchTarget target : store.findDispatchable(50)) {
            dispatch(target.tenantId(), target.sessionId(), target.turnId());
        }
        for (DispatchTarget target : store.findRuntimeRecoveryParked(50)) {
            executor.execute(() -> recoverParkedRuntime(target));
        }
        for (DispatchTarget target : store.findPullHeldCancels(50)) {
            executor.execute(() -> cancelAdmittedTurn(target.tenantId(), target.sessionId(),
                    target.turnId(), false));
        }
    }

    public boolean recheckRecovery(String tenantId, String sessionId, String turnId) {
        if (!store.requestRecoveryRecheck(tenantId, sessionId, turnId)) {
            return false;
        }
        executor.execute(() -> {
            TurnRecord turn = store.findTurn(tenantId, sessionId, turnId).orElse(null);
            if (turn != null && "CANCELLING".equals(turn.status())) {
                dispatch(tenantId, sessionId, turnId);
            } else if (turn != null && AgentStateStore.RUNTIME_RECOVERY_BLOCKED.equals(turn.errorCode())) {
                recoverParkedRuntime(new DispatchTarget(tenantId, sessionId, turnId));
            }
        });
        return true;
    }

    @PreDestroy
    public void close() {
        runner.close();
    }

    private TurnRecord claimTurn(String tenantId, String sessionId, String turnId) {
        for (int attempt = 1; ; attempt++) {
            try {
                return store.claimTurn(tenantId, sessionId, turnId, owner, leaseDuration)
                        .orElse(null);
            } catch (DeadlockLoserDataAccessException error) {
                if (TransactionSynchronizationManager.isActualTransactionActive()) {
                    throw error;
                }
                if (attempt == CLAIM_DEADLOCK_ATTEMPTS) {
                    LOG.warn("Managed Turn claim deadlocked after {} attempts tenant={}"
                                    + " session={} turn={}",
                            attempt, tenantId, sessionId, turnId, error);
                    return null;
                }
                pauseBeforeClaimRetry(attempt, error);
            }
        }
    }

    private static void pauseBeforeClaimRetry(int attempt, DeadlockLoserDataAccessException error) {
        try {
            Thread.sleep(CLAIM_DEADLOCK_BACKOFF_MS << (attempt - 1));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw error;
        }
    }

    private void coordinate(String tenantId, String sessionId,
            String turnId) {
        TurnRecord claimed = claimTurn(tenantId, sessionId, turnId);
        if (claimed == null) {
            return;
        }
        try {
            actionParkingMetrics.recordTurnClaimed(tenantId, sessionId, turnId, clock.millis(), claimed.retryAfter());
        } catch (RuntimeException error) {
            LOG.warn("Action parking metrics failed on turn claim tenant={} session={} turn={}",
                    tenantId, sessionId, turnId, error);
        }
        boolean initialDispatch = !claimed.submissionAttempted()
                && claimed.retryCount() == 0
                && "ACCEPTED".equals(claimed.status())
                && claimed.traceContext() != null;
        var spanBuilder = tracer.spanBuilder("managed_agent.turn.dispatch")
                .attribute("managed_agent.tenant_id", tenantId)
                .attribute("session.id", sessionId)
                .attribute("managed_agent.turn_id", turnId)
                .attribute("managed_agent.prompt_id", claimed.promptId())
                .attribute("managed_agent.attempt", claimed.retryCount() + 1L)
                .attribute("managed_agent.turn_status", claimed.status());
        if (initialDispatch) {
            spanBuilder.parent(claimed.traceContext());
        } else {
            spanBuilder.root().link(claimed.traceContext());
        }
        try (var span = spanBuilder.start()) {
            coordinateClaimed(claimed, span);
        }
    }

    private static final class DispatchSpanState {
        private String outcome;
        private String errorCode;
        private boolean terminal;
        private boolean error;
        private TurnPhaseTimingCollector.Scope timingScope;
        private TurnPhaseTimings lastFlushedTimings;
    }

    private final ThreadLocal<DispatchSpanState> dispatchSpanState = new ThreadLocal<>();

    private void flushPhaseTimings(String tenantId, String sessionId, String turnId) {
        if (!phaseTimingsPersistenceEnabled) {
            return;
        }
        DispatchSpanState state = dispatchSpanState.get();
        if (state == null || state.timingScope == null) {
            return;
        }
        TurnPhaseTimings snapshot = state.timingScope.snapshot();
        if (snapshot.isEmpty() || snapshot.equals(state.lastFlushedTimings)) {
            return;
        }
        try {
            store.mergeTurnPhaseTimings(tenantId, sessionId, turnId, snapshot);
            state.lastFlushedTimings = snapshot;
        } catch (RuntimeException error) {
            LOG.debug("Best-effort Turn phase timings write skipped tenant={} session={} turn={}",
                    tenantId, sessionId, turnId, error);
        }
    }

    private void recordDispatchState(String outcome, String errorCode, boolean terminal, boolean error) {
        DispatchSpanState state = dispatchSpanState.get();
        if (state != null) {
            state.outcome = outcome;
            state.errorCode = errorCode;
            state.terminal = terminal;
            state.error = error;
        }
    }

    private void coordinateClaimed(TurnRecord claimed, ManagedTracer.SpanScope span) {
        String tenantId = claimed.tenantId();
        String sessionId = claimed.sessionId();
        String turnId = claimed.turnId();
        Runnable cancelOnLostLease = tracer.wrap(() -> cancelAdmittedTurn(
                tenantId, sessionId, turnId, true));
        var renewal = runner.startFixedRate(
                renewInterval.toMillis(),
                () -> store.renewTurn(tenantId, sessionId, turnId, owner,
                        leaseDuration),
                () -> executor.execute(cancelOnLostLease),
                error -> LOG.warn("Managed Turn lease renewal failed tenant={}"
                                + " session={} turn={} failure={}",
                        tenantId, sessionId, turnId,
                        error.getClass().getSimpleName()));
        AtomicBoolean leaseLost = renewal.leaseLost();
        boolean keepLease = false;
        AtomicBoolean submissionAttempted = new AtomicBoolean(
                claimed.submissionAttempted());
        AtomicBoolean recoveryPath = new AtomicBoolean();
        Throwable failure = null;
        DispatchSpanState state = new DispatchSpanState();
        TurnPhaseTimingCollector.Scope timingScope = phaseTimingsPersistenceEnabled
                ? TurnPhaseTimingCollector.open() : null;
        state.timingScope = timingScope;
        if (timingScope != null) {
            TurnPhaseTimingCollector.recordDispatchAttempts(claimed.retryCount() + 1);
        }
        dispatchSpanState.set(state);
        try {
            try {
                keepLease = runClaimed(claimed, leaseLost, submissionAttempted, recoveryPath);
            } catch (HarnessAttachmentLostFailure lost) {
                requireLease(leaseLost);
                TurnRecord current = store.findTurn(tenantId, sessionId, turnId).orElseThrow();
                // Re-enter binding, snapshot and watermark handling; never replay a leaf submit blindly.
                // The claim gated the worktree the first pass saw; this pass checks it again.
                keepLease = ("CANCELLING".equals(current.status()) || worktreeReady(tenantId, sessionId))
                        && runClaimed(current, leaseLost, submissionAttempted, recoveryPath);
            }
        } catch (HarnessCapabilityFailure error) {
            failure = error;
            keepLease = failTerminally(claimed, error.getCode(),
                    "Hosted Harness capability policy changed.", error);
        } catch (HostedHarnessRecoveryDeclinedException error) {
            failure = error;
            // #17260: a Session shape this Harness can never open (a
            // public-child Session on a topology without public child
            // agents) is terminal on the FIRST drive, cancellation
            // included. The journal-state declines below keep their
            // settlement lanes because a live or later Harness can still
            // pay them; nothing can pay this one, so neither the
            // approval-timeout wait, the CANCELLING retry lane nor the
            // unproven-execution park may re-offer it. The turn settles
            // FAILED with the decline recorded, leaving the dispatchable
            // and parked recovery sets for good.
            if (HostedHarnessRecoveryDeclinedException
                    .REASON_PUBLIC_CHILD_UNSUPPORTED.equals(
                            error.getReason())) {
                if (recoveryPath.get()) {
                    metrics.recordRecovery("takeover", "blocked");
                }
                keepLease = abandonUnsupportedRecovery(claimed, leaseLost,
                        recoveryPath.get(), error);
            } else if ("await_action".equals(error.getReason())) {
                // An approval wait is not a durable verdict: the decision
                // is still deliverable through the attached Session, so
                // the Turn must never die while the Action is requested —
                // the approval timeout bounds the retry like the
                // predecessor's lease does. The daemon itself now answers
                // await_action plain, so this guard only catches a Harness
                // that still declines it.
                keepLease = transientFailure(claimed,
                        submissionAttempted.get(), error, true);
            } else if (recoveryPath.get()
                    && !"CANCELLING".equals(claimed.status())
                    && isWorkflowLaunchTurn(claimed)) {
                // #14387: a decline is terminal for a workflow Turn — the
                // in-process executor died with its generation and no
                // retry re-creates it — so the Turn parks blocked, never
                // FAILED as if its outcome were observed. A CANCELLING
                // Turn keeps the cancel's own bounded path: the mark
                // cannot park it (the sweep re-admits CANCELLING rows),
                // so writing it would only spin the cancel forever.
                metrics.recordRecovery("takeover", "blocked");
                keepLease = blockWorkflowRecovery(claimed, leaseLost);
            } else {
                // The reason is remote-supplied; the terminal write lands
                // in managed_agent_turn.error_message VARCHAR(2048), so bound it
                // instead of letting one oversized body throw the terminal
                // write itself.
                if (recoveryPath.get()) {
                    metrics.recordRecovery("takeover", "blocked");
                }
                String declineReason = StringUtils.truncate(
                        Objects.requireNonNull(error.getReason()), 1024);
                keepLease = failTerminally(claimed,
                        "managed_runtime_recovery_blocked",
                        "The prior Harness generation parked a Turn this"
                                + " Harness cannot take over ("
                                + declineReason + ").", error);
            }
        } catch (HarnessGenerationFailure error) {
            failure = error;
            // G3: a generation change is adopted, not failed. The next
            // dispatch attempt re-attaches through the takeover load; on a
            // bound Session the wait is bounded by the prior generation's
            // lease, so only that path escapes the retry budget — up to the
            // churn cap transientFailure applies to generation waits.
            keepLease = transientFailure(claimed,
                    submissionAttempted.get(), error, recoveryPath.get());
        } catch (HarnessProtocolFailure error) {
            failure = error;
            keepLease = failTerminally(claimed, "hosted_harness_protocol_error",
                    "Hosted Harness returned an invalid protocol response.",
                    error);
        } catch (HarnessSessionRefusedFailure error) {
            failure = error;
            // A named load refusal is fail-closed and known, but the Turn
            // still awaits a Harness that can open the Session (a mixed
            // fleet rolls forward), so it retries like any transient
            // failure — with the refusal code recorded when retries run
            // out. Not a writer-lease wait, so the budget still applies.
            keepLease = transientFailure(claimed, submissionAttempted.get(),
                    error, false);
        } catch (HarnessHttpFailure error) {
            failure = error;
            // An uncertain teardown is a refusal, not a wait: only an
            // operator or the lifecycle authority reconciles the Session,
            // so no retry budget buys progress. The terminal record keeps
            // the code that names the recovery it needs.
            if ("hosted_session_teardown_blocked".equals(
                    error.getErrorCode())) {
                keepLease = failTerminally(claimed,
                        "hosted_session_teardown_blocked",
                        "Hosted Harness Session teardown needs operator"
                                + " recovery.", error);
            // #14387: a takeover refusal for a workflow Turn with the
            // takeover_unrecovered verdict is terminal in effect — the
            // workflow's in-process executor died with the generation, and
            // no retry re-creates it — so the Turn parks blocked instead
            // of retrying into a budget-exhausted FAILED. Every other
            // reason (a transient restore read hiccup, a takeover still in
            // flight) keeps the retry path: it is not evidence the
            // workflow cannot be observed, and a committed result may
            // already sit journaled behind it.
            } else if (recoveryPath.get() && !"CANCELLING".equals(claimed.status())
                    && isWorkflowLaunchTurn(claimed)
                    && "hosted_turn_recovery_required".equals(
                            error.getErrorCode())
                    && "takeover_unrecovered".equals(
                            error.getBodyField("reason"))) {
                metrics.recordRecovery("takeover", "blocked");
                keepLease = blockWorkflowRecovery(claimed, leaseLost);
            } else if (error.getStatusCode() >= 400
                    && error.getStatusCode() < 500
                    && error.getStatusCode() != 409) {
                keepLease = failTerminally(claimed, "hosted_harness_rejected",
                        "Hosted Harness rejected the Turn.", error);
            } else {
                // Only a live predecessor's guardrails may stretch past
                // the pre-admission budget: a lease-bounded 409 on the
                // recovery attach of a bound Session is a wait bounded by
                // that predecessor's own lease. Configuration-shaped 409s
                // (the code says so) and every other failure meet it — and
                // a codeless body must never take the contains() NPE hostage.
                // A duplicate-admission 409 from the submit call itself is
                // pre-admission too: no new admission happened on this
                // pass, so the mark taken moments ago must not exempt the
                // failure from the budget — without the exemption any
                // Turn stuck behind another Session Turn's unsettled input
                // would re-mark and re-POST the identical refusal forever.
                // The session-level wedge code is pre-admission as well
                // when the Turn provably never recorded an epoch (a
                // continue past admission keeps the budget exempt — and
                // the prompt-scoped naming stays what it was (R11-1).
                String errorCode = error.getErrorCode();
                keepLease = transientFailure(claimed,
                        submissionAttempted.get()
                                && !"hosted_prompt_recovery_required"
                                        .equals(errorCode)
                                && !(("hosted_turn_recovery_required"
                                                        .equals(errorCode)
                                                || "hosted_turn_recovery_in_progress"
                                                        .equals(errorCode))
                                        && claimed.harnessEventEpoch()
                                                == null),
                        error,
                        (recoveryPath.get() && errorCode != null
                                && LEASE_BOUNDED_409_CODES.contains(
                                        errorCode))
                                || "hosted_turn_recovery_in_progress"
                                        .equals(errorCode));
            }
        } catch (RuntimeBrokerException error) {
            failure = error;
            keepLease = !submissionAttempted.get() && !error.isRetryable()
                    ? failTerminally(claimed, error.getCode(),
                            error.getMessage(), error)
                    : transientFailure(claimed, submissionAttempted.get(),
                            error, false);
        } catch (RuntimeException error) {
            failure = error;
            keepLease = transientFailure(claimed,
                    submissionAttempted.get(), error, false);
        } finally {
            if (timingScope != null) {
                flushPhaseTimings(tenantId, sessionId, turnId);
                timingScope.close();
            }
            dispatchSpanState.remove();
            boolean isTerminal = state.outcome != null ? state.terminal : keepLease;
            String resolvedOutcome = state.outcome != null
                    ? state.outcome : (keepLease ? "completed" : "released");
            span.setAttribute("managed_agent.terminal", isTerminal);
            span.setAttribute("managed_agent.outcome", resolvedOutcome);
            if (state.errorCode != null) {
                span.setAttribute("managed_agent.error_code", state.errorCode);
            }
            if (failure != null) {
                span.recordSafeError(failure);
            } else if (state.error) {
                span.setError(state.errorCode != null ? state.errorCode : resolvedOutcome, null);
            }
            renewal.close();
            if (!keepLease) {
                store.releaseTurnLease(tenantId, sessionId, turnId, owner);
            }
        }
    }

    /**
     * In pull-only mode a Turn not yet submitted waits for its claim in this
     * drive, pass after pass, until the claim deadline: a claim that lands
     * while it waits reaches it within a tick, before the claimer suspends
     * the Session at idle. Only a virtual thread waits in the gate, so only
     * there does another pass wait rather than spin. Null when the Turn
     * changed state meanwhile; the next drive handles it.
     */
    private Attachment attach(SessionRecord session, TurnRecord claimed,
            boolean recoveringCancellation, AtomicBoolean leaseLost) {
        int readinessRetries = 0;
        long readinessDeadline = 0;
        while (true) {
            try {
                if (session.harnessBootId() == null) {
                    return harness.createOrLoad(session.tenantId(),
                            session.sessionId(), false);
                }
                // A previously attached Session may hold a parked Turn; the
                // takeover load settles or reports it. Plain loads stay inert.
                return recoveringCancellation && session.workspace() != null
                        ? harness.recoverManagedRuntime(session.tenantId(), session.sessionId(),
                                true, claimed.promptId())
                        : harness.recoverManagedRuntime(session.tenantId(),
                                session.sessionId(), recoveringCancellation);
            } catch (HarnessClaimWait wait) {
                Thread thread = Thread.currentThread();
                if (claimed.submissionAttempted() || !thread.isVirtual()
                        || thread.isInterrupted()
                        || claimWaitLeft(claimed, wait) <= 0) {
                    throw wait;
                }
                requireLease(leaseLost);
                TurnRecord current = store.findTurn(claimed.tenantId(),
                        claimed.sessionId(), claimed.turnId()).orElse(null);
                if (current == null
                        || !claimed.status().equals(current.status())) {
                    return null;
                }
            } catch (HarnessSessionRefusedFailure | HarnessHttpFailure refusal) {
                // Preserve ordinary retries, including on a mixed fleet. Only a
                // known readiness refusal on the prepared, unsubmitted load may
                // outlast them, granted a fresh window measured from the first
                // refusal seen here: the charged retries that opened this gate
                // may already have outlasted several load timeouts.
                if (session.workspace() == null || recoveringCancellation || claimed.submissionAttempted()
                        || claimed.harnessEventEpoch() != null || !isLoadReadinessRefusal(refusal)
                        || claimed.consecutiveFailures() - claimed.budgetExemptFailures() < maxPreAdmissionRetries
                        || !runtimeWarmer.isEnabled()) {
                    throw refusal;
                }
                if (readinessRetries == 0) {
                    readinessDeadline = System.nanoTime() + preparationTimeout.toNanos();
                }
                if (!waitForPreparedLoad(claimed, leaseLost, refusal, readinessDeadline,
                        readinessRetries++)) {
                    return null;
                }
            }
        }
    }

    private static boolean isLoadReadinessRefusal(RuntimeException error) {
        if (error instanceof HarnessSessionRefusedFailure refusal) {
            return refusal.getStatusCode() == 503 && ("workspace_runtime_unavailable".equals(refusal.getCode())
                    || ("managed_session_open_failed".equals(refusal.getCode())
                            && "tenant_guard_contended".equals(refusal.getReason())));
        }
        return error instanceof HarnessHttpFailure http && http.getStatusCode() == 409
                && "workspace_unavailable".equals(http.getErrorCode());
    }

    private boolean waitForPreparedLoad(TurnRecord turn, AtomicBoolean leaseLost,
            RuntimeException refusal, long deadline, int attempt) {
        long retryAt = System.nanoTime()
                + TimeUnit.MILLISECONDS.toNanos(retryDelay(retryInitialDelay, retryMaxDelay, attempt));
        while (true) {
            if (leaseLost.get() || !preparationTurnActive(turn)) {
                return false;
            }
            long now = System.nanoTime();
            long remaining = deadline - now;
            if (remaining <= 0) {
                throw refusal;
            }
            long delay = retryAt - now;
            if (delay <= 0) {
                return true;
            }
            if (delay > remaining) {
                // The next reload cannot fit the remaining window; fail now
                // with the original refusal rather than sleep past it.
                throw refusal;
            }
            try {
                TimeUnit.NANOSECONDS.sleep(Math.min(TimeUnit.SECONDS.toNanos(1), Math.min(delay, remaining)));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
    }

    // A Turn's claim wait starts at the later of its acceptance and the
    // Session's current demand.
    private long claimWaitLeft(TurnRecord turn, HarnessClaimWait wait) {
        return claimWaitLeft(turn, wait.demandAgeMillis());
    }

    private long claimWaitLeft(TurnRecord turn, long demandAgeMillis) {
        long now = clock.millis();
        return Math.max(turn.createdAt(), now - demandAgeMillis)
                + claimDeadline.toMillis() - now;
    }

    private boolean runClaimed(TurnRecord claimed,
            AtomicBoolean leaseLost, AtomicBoolean submissionAttempted,
            AtomicBoolean recoveryPath) {
        SessionRecord session = store.requireSession(claimed.tenantId(),
                claimed.sessionId());
        if (!"CANCELLING".equals(claimed.status())
                && AgentStateStore.HARNESS_RECOVERY_BLOCKED.equals(claimed.errorCode())) {
            return observeBlockedHarness(claimed, session, leaseLost);
        }
        // A bound Session re-attaches through the takeover load: failures
        // here wait on the prior generation's lease, a wait bounded by that
        // lease itself rather than by the pre-admission retry budget.
        recoveryPath.set(session.harnessBootId() != null);
        if (!"CANCELLING".equals(claimed.status())
                && AgentStateStore.RUNTIME_RECOVERY_BLOCKED.equals(claimed.errorCode())) {
            harness.discardManagedRecovery(claimed.tenantId(), claimed.sessionId());
            return fail(claimed, "managed_runtime_recovery_blocked",
                    recoveryDiagnostic(claimed));
        }
        // #14387: a workflow Turn whose recovery was already refused
        // carries the durable mark — end the drive before any attach.
        // The refusal was decided by the drive that found the generation
        // lost; re-attaching on every scan would only repeat a takeover
        // load that must never become a re-execution. A cancel still
        // drives: settling the Turn cancelled is the cancel's own act.
        if (recoveryPath.get() && !"CANCELLING".equals(claimed.status())
                && isWorkflowLaunchTurn(claimed)
                && AgentStateStore.WORKFLOW_RECOVERY_BLOCKED.equals(
                        claimed.errorCode())) {
            return false;
        }
        if (session.workspace() != null && !harness.isWorkspaceFilesAvailable()) {
            if (!claimed.submissionAttempted()) {
                // Before submission a Workspace-files outage holds the Turn
                // like a Harness outage: a replay may already have answered
                // 202 for it. Submitted inputs still require settlement proof.
                return deferOutage(claimed, "workspace_unavailable",
                        "Hosted Workspace execution remained unavailable"
                                + " before Turn admission.");
            }
            return fail(claimed, "workspace_unavailable",
                    "Hosted Workspace execution is not available.");
        }
        if ("CANCELLING".equals(claimed.status())
                && claimed.harnessEventEpoch() == null
                && !claimed.submissionAttempted()) {
            store.cancelBeforeAdmission(claimed.tenantId(),
                    claimed.sessionId(), claimed.turnId(), owner);
            recordDispatchState("cancelled", null, true, false);
            return true;
        }
        if ("CANCELLING".equals(claimed.status())
                && claimed.harnessEventEpoch() == null
                && store.cancelUnadmittedTurn(claimed.tenantId(),
                        claimed.sessionId(), claimed.turnId(), owner)) {
            recordDispatchState("cancelled", null, true, false);
            return true;
        }
        boolean recoveringCancellation =
                "CANCELLING".equals(claimed.status());
        if (!recoveringCancellation
                && !prepareRuntime(session, claimed, leaseLost)) {
            return false;
        }
        requireLease(leaseLost);
        Attachment attachment = attach(session, claimed,
                recoveringCancellation, leaseLost);
        if (attachment == null) {
            return false;
        }
        HarnessRuntimeRecovery runtimeRecovery = attachment.runtimeRecovery();
        if (runtimeRecovery != null
                && runtimeRecovery.hasUnknownOutcome()
                && !recoveringCancellation) {
            metrics.recordRecovery("takeover", "blocked");
            return fail(claimed, "managed_runtime_recovery_blocked",
                    "A prior tool execution has an unknown outcome; the"
                            + " Session was blocked without replaying it.");
        }
        TurnRecord current;
        boolean recoveredCancellation = false;
        boolean cancelledOnAttach = false;
        // Unbound submissions reconcile by prompt id, not by adopting a Session snapshot.
        if (runtimeRecovery != null
                && (recoveringCancellation || claimed.harnessEventEpoch() != null)) {
            // #14387: continuing a workflow Turn re-runs its deterministic
            // in-process script while the first run's outcome stays
            // unwitnessed — the parked snapshot proves nothing about the
            // in-process subagents the lost generation dispatched. Refuse
            // the re-execution and mark the Turn so the child result relay
            // settles the record blocked. A cancel still drives: settling
            // the Turn cancelled is the cancel's own act, not a re-run.
            if (!recoveringCancellation && isWorkflowLaunchTurn(claimed)) {
                metrics.recordRecovery("takeover", "blocked");
                return blockWorkflowRecovery(claimed, leaseLost);
            }
            if (recoveringCancellation
                    ? !runtimeRecovery.isCancellationReady()
                    : !runtimeRecovery.isContinuationReady()) {
                metrics.recordRecovery("takeover", "blocked");
                return fail(claimed, runtimeRecovery.hasUnknownOutcome()
                                ? "managed_runtime_recovery_blocked"
                                : "managed_runtime_recovery_incomplete",
                        "A prior tool execution is not ready for safe"
                                + (recoveringCancellation
                                        ? " cancellation."
                                        : " continuation."));
            }
            if (attachment.eventEpoch() == null
                    || attachment.lastEventId() == null) {
                metrics.recordRecovery("takeover", "blocked");
                return fail(claimed,
                        "managed_runtime_recovery_watermark_missing",
                        "Hosted Harness recovery did not return an event"
                                + " watermark.");
            }
            recoveredCancellation = "CANCELLING".equals(claimed.status());
            if (!recoveredCancellation && session.harnessBootId() != null
                    && claimed.harnessEventEpoch() != null) {
                store.retractContinuationOutput(session.tenantId(),
                        session.sessionId(), claimed.turnId(), owner,
                        session.harnessBootId(), claimed.harnessEventEpoch());
            }
            if (!store.bindRecoveredHarness(session.tenantId(),
                    session.sessionId(), claimed.turnId(), owner,
                    session.harnessBootId(), attachment.bootId())) {
                metrics.recordRecovery("takeover", "blocked");
                return fail(claimed,
                        "hosted_harness_recovery_generation_mismatch",
                        "Hosted Harness recovery generation changed.");
            }
            requireLease(leaseLost);
            current = store.findTurn(claimed.tenantId(),
                    claimed.sessionId(), claimed.turnId()).orElseThrow();
            String previousEventEpoch = current.harnessEventEpoch();
            if (!attachment.eventEpoch().equals(previousEventEpoch)) {
                // Only the epoch moves here, same rule as the plain-attach
                // arms (R10-3): the consumed watermark stays put so a
                // committed-but-undelivered journal tail still replays
                // before this recovery's own commit.
                store.recordRecoveryAdmission(current.tenantId(),
                        current.sessionId(), current.turnId(), owner,
                        previousEventEpoch, previousEventEpoch,
                        attachment.eventEpoch(),
                        current.harnessLastEventId() == null ? 0
                                : current.harnessLastEventId());
                requireLease(leaseLost);
                current = store.findTurn(current.tenantId(),
                        current.sessionId(), current.turnId()).orElseThrow();
            }
            try {
                if (recoveredCancellation) {
                    Admission admission = harness.cancelManagedRuntime(
                            session.tenantId(), session.sessionId(),
                            current.promptId(), runtimeRecovery.getCheckpointId(),
                            runtimeRecovery.getActivationId());
                    requireLease(leaseLost);
                    if (!attachment.eventEpoch().equals(admission.eventEpoch())) {
                        throw new IllegalStateException(
                                "Hosted Harness recovery epoch changed");
                    }
                } else {
                    Admission admission = harness.continueManagedRuntime(
                            session.tenantId(), session.sessionId(),
                            current.promptId(), runtimeRecovery.getCheckpointId(),
                            runtimeRecovery.getActivationId());
                    requireLease(leaseLost);
                    if (!attachment.eventEpoch().equals(admission.eventEpoch())
                            || admission.lastEventId()
                                    < attachment.lastEventId()) {
                        throw new IllegalStateException(
                                "Hosted Harness recovery watermark changed");
                    }
                    store.recordRecoveryAdmission(current.tenantId(),
                            current.sessionId(), current.turnId(), owner,
                            attachment.eventEpoch(), attachment.eventEpoch(),
                            admission.eventEpoch(), admission.lastEventId());
                    current = store.findTurn(current.tenantId(),
                            current.sessionId(), current.turnId()).orElseThrow();
                }
                metrics.recordRecovery("takeover", "ok");
            } catch (HostedHarnessRecoveryDeclinedException declined) {
                throw declined;
            } catch (RuntimeException recoveryFailure) {
                metrics.recordRecovery("takeover", "error");
                throw recoveryFailure;
            }
        } else if ("CANCELLING".equals(claimed.status())) {
            // A CANCELLING Turn does not submit, so generation bind is not
            // its gate: the plain attach holds the replacement Session, and
            // the cancel itself is the terminal act — the next Turn's
            // takeover adopt moves the generation when anything continues
            // (bindCAS would otherwise fail boot-old != boot-new, failing
            // the Turn as hosted_harness_generation_mismatch while the
            // cancel was never issued, wedging every later prompt and the
            // Session close).
            try {
                cancelOriginalTurn(session, claimed);
                requireLease(leaseLost);
            } catch (HarnessHttpFailure error) {
                // The plain cancel route aborts only a live, in-memory
                // Turn; on a freshly attached Session whose parked Turn its
                // old generation owned (a requested approval died with that
                // owner), a coded 409 is the honest answer and re-issuing
                // the same cancel cannot settle the Turn either. Adopt the
                // attach epoch below and open the stream instead: the
                // replay surfaces the pending Action, whose durable
                // resolution the next redispatch settles as this cancel.
                if (error.getStatusCode() != 409
                        || !"hosted_turn_recovery_required"
                                .equals(error.getErrorCode())) {
                    throw error;
                }
                LOG.info("Hosted Harness cancel lands on no live Turn;"
                                + " streaming the parked Turn instead"
                                + " tenant={} session={} turn={}",
                        claimed.tenantId(), claimed.sessionId(),
                        claimed.turnId());
            }
            // The plain attach minted this generation's own epoch: the
            // SSE that follows must stream THAT epoch, or the daemon
            // rejects the channel on epoch mismatch (R8-1'). Only the epoch
            // moves, though — the consumed watermark must NOT jump to the
            // attach's journal tail, or a committed-but-undelivered tail
            // (including this Turn's own turn.settled) is skipped forever
            // while no action left can produce another terminal event
            // (R10-3).
            current = claimed;
            String priorEpoch = current.harnessEventEpoch();
            if (!attachment.eventEpoch().equals(priorEpoch)) {
                // Turn and Session epochs are expected separately: on a
                // CANCELLING Turn whose own epoch was never recorded the
                // Session may still carry an earlier Turn's, and the CAS
                // must name each as it stands rather than assume equality.
                store.recordRecoveryAdmission(current.tenantId(),
                        current.sessionId(), current.turnId(), owner,
                        priorEpoch, session.harnessEventEpoch(),
                        attachment.eventEpoch(),
                        current.harnessLastEventId() == null ? 0
                                : current.harnessLastEventId());
                requireLease(leaseLost);
                current = store.findTurn(current.tenantId(),
                        current.sessionId(), current.turnId()).orElseThrow();
            }
            cancelledOnAttach = true;
        } else {
            // #14387: a workflow Turn re-submitted onto a different
            // generation may double-run its script — its prior submission
            // may have been admitted by the lost generation without
            // recording it (R10-4). The same live boot is safe: the
            // daemon dedupes the replayed admission, so the drive falls
            // through to the 409 adopt and the stream. Refuse only with
            // evidence the generation changed.
            if (claimed.harnessEventEpoch() == null
                    && claimed.submissionAttempted()
                    && isWorkflowLaunchTurn(claimed)
                    && !attachment.bootId().equals(session.harnessBootId())) {
                return blockWorkflowRecovery(claimed, leaseLost);
            }
            boolean bound;
            if (claimed.submissionAttempted()
                    && claimed.harnessEventEpoch() != null
                    && session.harnessBootId() != null
                    && !attachment.bootId().equals(session.harnessBootId())) {
                // A plain attach after adoption: bindHarness provably
                // refuses this shape because the Turn already posted an
                // epoch, so the generation must move on its own store CAS
                // first — owner, live lease, expected = the row's boot id.
                // Losing that CAS means someone else adopted meanwhile,
                // and no host may keep the Turn through here (R8-1).
                if (!store.bindRecoveredHarness(session.tenantId(),
                        session.sessionId(), claimed.turnId(), owner,
                        session.harnessBootId(), attachment.bootId())) {
                    return fail(claimed,
                            "hosted_harness_recovery_generation_mismatch",
                            "Hosted Harness recovery generation changed.");
                }
                session = store.requireSession(session.tenantId(),
                        session.sessionId());
                // The plain attach minted its own epoch: the stream's
                // epoch must move to this generation as well, or the
                // follow-on SSE is rejected (R8-1').
                current = store.findTurn(claimed.tenantId(),
                        claimed.sessionId(), claimed.turnId()).orElseThrow();
                String priorEpoch = current.harnessEventEpoch();
                if (!attachment.eventEpoch().equals(priorEpoch)) {
                    // Only the epoch moves: the consumed watermark must NOT
                    // jump to the attach's journal tail — anything the
                    // prior generation committed but never delivered
                    // (including this Turn's turn.settled) would be skipped
                    // forever, and nothing left can produce another
                    // terminal event (R10-3).
                    store.recordRecoveryAdmission(current.tenantId(),
                            current.sessionId(), current.turnId(), owner,
                            priorEpoch, priorEpoch, attachment.eventEpoch(),
                            current.harnessLastEventId() == null ? 0
                                    : current.harnessLastEventId());
                    requireLease(leaseLost);
                    current = store.findTurn(current.tenantId(),
                            current.sessionId(), current.turnId())
                            .orElseThrow();
                }
            }
            bound = store.bindHarness(session.tenantId(),
                    session.sessionId(), claimed.turnId(), owner,
                    attachment.bootId());
            if (!bound && claimed.submissionAttempted()
                    && claimed.harnessEventEpoch() == null
                    && session.harnessBootId() != null
                    && !attachment.bootId().equals(session.harnessBootId())
                    && store.withdrawSubmissionAttempted(claimed.tenantId(),
                            claimed.sessionId(), claimed.turnId(), owner)) {
                // G3: the Turn carries no event epoch, so the mark's
                // generation never consumed an admission reply; withdraw
                // it so the adopted generation may submit. A null epoch
                // does not prove non-admission (R10-4): a settled admission
                // from the old generation replays idempotently on the
                // journal under the same commandId, and an admission still
                // unsettled answers the resubmit with a coded 409 the
                // submit block adopts into an epoch migration instead of
                // withdrawing a second time.
                LOG.info("Withdrew the submission mark of a never-replied"
                                + " Turn tenant={} session={} turn={}"
                                + " formerGeneration={} adoptedGeneration={}",
                        claimed.tenantId(), claimed.sessionId(),
                        claimed.turnId(), session.harnessBootId(),
                        attachment.bootId());
                submissionAttempted.set(false);
                // Read the row again: a cancel that landed after the claim
                // is invisible in `claimed`, and acting on that stale status
                // would submit a live execution only to cancel it below.
                TurnRecord afterWithdraw = store.findTurn(claimed.tenantId(),
                        claimed.sessionId(), claimed.turnId())
                        .orElse(claimed);
                if ("CANCELLING".equals(afterWithdraw.status())) {
                    // Cancelled before any generation admitted durably:
                    // with the mark withdrawn the Turn is exactly the case
                    // the early gate fast-cancels, so it must not be
                    // re-dispatched into a live execution at the adopted
                    // generation first.
                    store.cancelBeforeAdmission(claimed.tenantId(),
                            claimed.sessionId(), claimed.turnId(), owner);
                    recordDispatchState("cancelled", null, true, false);
                    return true;
                }
                bound = store.bindHarness(session.tenantId(),
                        session.sessionId(), claimed.turnId(), owner,
                        attachment.bootId());
            }
            if (!bound) {
                // The lost bind/withdraw CAS usually proves another owner
                // holds the Turn (R8-1); fail() re-reads the row and its
                // reconcile re-binds under this host's lease, so a recorded
                // admission is cancelled only while this host still owns
                // the dispatch.
                return fail(claimed, "hosted_harness_generation_mismatch",
                        "Hosted Harness generation changed.");
            }
            requireLease(leaseLost);
            current = store.findTurn(claimed.tenantId(),
                    claimed.sessionId(), claimed.turnId()).orElseThrow();
            if (current.harnessEventEpoch() == null) {
                store.markSubmissionAttempted(current.tenantId(),
                        current.sessionId(), current.turnId(), owner);
                submissionAttempted.set(true);
                boolean ingest = harness.supportsEventIngest();
                Admission admission = null;
                try {
                    admission = ingest
                            ? harness.submit(session.tenantId(), session.sessionId(),
                                    current.promptId(), current.input(),
                                    current.payloadDigest(), current.turnId(),
                                    () -> !leaseLost.get())
                            : harness.submit(session.tenantId(),
                                    session.sessionId(), current.promptId(),
                                    current.input(), current.payloadDigest());
                    requireLease(leaseLost);
                } catch (HarnessHttpFailure error) {
                    // A coded 409 on this prompt proves the mark's lineage:
                    // a prior generation's admission reply was lost, so no
                    // epoch was ever recorded, yet the daemon durably holds
                    // THIS prompt accepted and unsettled — re-POSTing can
                    // never replay it. Adopt the attach's epoch with the
                    // consumed watermark kept, then open the stream: the
                    // replay surfaces the parked Turn (a requested Action
                    // resolves durably, and a later redispatch drives what
                    // it unlocks — R10-4). Without the prior mark this code
                    // names a different Turn's work, so it stays a failure.
                    if (error.getStatusCode() != 409
                            || !"hosted_prompt_recovery_required"
                                    .equals(error.getErrorCode())
                            || !claimed.submissionAttempted()) {
                        throw error;
                    }
                    LOG.info("Hosted Harness already holds the Turn's"
                                    + " prompt tenant={} session={} turn={}"
                                    + " adoptedGeneration={}",
                            current.tenantId(), current.sessionId(),
                            current.turnId(), attachment.bootId());
                    store.recordRecoveryAdmission(current.tenantId(),
                            current.sessionId(), current.turnId(), owner,
                            null, session.harnessEventEpoch(),
                            attachment.eventEpoch(),
                            current.harnessLastEventId() == null ? 0
                                    : current.harnessLastEventId());
                    requireLease(leaseLost);
                    current = store.findTurn(current.tenantId(),
                            current.sessionId(), current.turnId())
                            .orElseThrow();
                    // The attach may have driven this prompt's parked
                    // execution to a continuation-ready phase. Opening the
                    // stream alone never settles such a park — the daemon's
                    // only continuation entry is the continue route — so
                    // drive it here under the same watermark guards as the
                    // bound recovery arm (#17521). A park that is not
                    // continuation-ready (a requested Action) keeps the
                    // stream semantics: its durable resolution drives a
                    // later redispatch.
                    if (runtimeRecovery != null
                            && runtimeRecovery.isContinuationReady()) {
                        // #14387: continuing a workflow re-runs its
                        // deterministic in-process script while the first
                        // run's outcome stays unwitnessed.
                        if (isWorkflowLaunchTurn(claimed)) {
                            return blockWorkflowRecovery(claimed, leaseLost);
                        }
                        if (attachment.eventEpoch() == null
                                || attachment.lastEventId() == null) {
                            return fail(claimed,
                                    "managed_runtime_recovery_watermark_missing",
                                    "Hosted Harness recovery did not return an"
                                            + " event watermark.");
                        }
                        Admission continuation = harness.continueManagedRuntime(
                                session.tenantId(), session.sessionId(),
                                current.promptId(),
                                runtimeRecovery.getCheckpointId(),
                                runtimeRecovery.getActivationId());
                        requireLease(leaseLost);
                        if (!attachment.eventEpoch()
                                        .equals(continuation.eventEpoch())
                                || continuation.lastEventId()
                                        < attachment.lastEventId()) {
                            throw new IllegalStateException(
                                    "Hosted Harness recovery watermark changed");
                        }
                        store.recordRecoveryAdmission(current.tenantId(),
                                current.sessionId(), current.turnId(), owner,
                                attachment.eventEpoch(), attachment.eventEpoch(),
                                continuation.eventEpoch(),
                                continuation.lastEventId());
                        current = store.findTurn(current.tenantId(),
                                current.sessionId(), current.turnId())
                                .orElseThrow();
                    }
                }
                if (admission != null) {
                    if (!ingest) {
                        store.recordAdmission(current.tenantId(),
                                current.sessionId(), current.turnId(), owner,
                                admission.eventEpoch(), admission.lastEventId());
                    } else if (store.recordAdmissionHandOff(current.tenantId(),
                            current.sessionId(), current.turnId(), owner,
                            admission.eventEpoch(), admission.lastEventId(),
                            AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX + attachment.bootId(),
                            leaseDuration)) {
                        // The Harness now holds the lease and pushes the
                        // Turn's events; no stream opens here.
                        recordDispatchState("handed_off", null, false, false);
                        return true;
                    }
                    current = store.findTurn(current.tenantId(),
                            current.sessionId(), current.turnId())
                            .orElseThrow();
                }
            }
        }
        if ("CANCELLING".equals(current.status())
                && !recoveredCancellation && !cancelledOnAttach) {
            cancelOriginalTurn(session, current);
        }
        String holder = harness.pullHolderBoot(session.tenantId(), session.sessionId());
        if (holder != null) {
            return handOffToHolder(current, holder, leaseLost);
        }
        if (harness.supportsEventIngest()) {
            throw new ManagedAgentException(409, "harness_placement_released",
                    "The Session waits for a Harness poller to claim it.");
        }
        long lastEventId = current.harnessLastEventId() == null ? 0
                : current.harnessLastEventId();
        try (SourceStream stream = harness.stream(
                session.tenantId(), session.sessionId(), lastEventId,
                current.harnessEventEpoch())) {
            return consumeStream(current, attachment.bootId(), stream,
                    leaseLost);
        }
    }

    private boolean observeBlockedHarness(TurnRecord turn, SessionRecord session,
            AtomicBoolean leaseLost) {
        long lastEventId = turn.harnessLastEventId() == null ? 0 : turn.harnessLastEventId();
        try {
            String holder = harness.pullHolderBoot(turn.tenantId(), turn.sessionId());
            if (holder != null) {
                // The holder's pusher reports a block that persists with its own end marker.
                return handOffToHolder(turn, holder, leaseLost);
            }
            if (!harness.supportsEventIngest()) {
                try (SourceStream stream = harness.observeStream(turn.tenantId(), turn.sessionId(),
                        session.harnessBootId(), lastEventId, turn.harnessEventEpoch())) {
                    requireLease(leaseLost);
                    if (!Objects.equals(turn.harnessEventEpoch(), stream.eventEpoch())) {
                        throw new IllegalStateException("Hosted Harness event epoch changed");
                    }
                    if (!stream.recoveryBlocked(lastEventId)) {
                        return consumeStream(turn, session.harnessBootId(), stream, leaseLost);
                    }
                }
            }
        } catch (RuntimeException error) {
            LOG.warn("Managed Harness recovery observation deferred tenant={} session={} turn={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(), error);
        }
        // No execution takeover, submit or continuation belongs to this
        // lane. Unavailable evidence retains the original unsettled park.
        if (leaseLost.get()) {
            return false;
        }
        boolean parked = store.markTurnRecoveryBlocked(turn.tenantId(), turn.sessionId(),
                turn.turnId(), owner, AgentStateStore.HARNESS_RECOVERY_BLOCKED,
                "The Hosted Harness outcome remains unconfirmed; awaiting its journal.");
        if (parked) {
            recordDispatchState("parked_harness_recovery",
                    AgentStateStore.HARNESS_RECOVERY_BLOCKED, false, true);
        }
        return parked;
    }

    // A Session whose work poller is reached only through its poll never streams. The holder takes the Turn's
    // lease first, since a pusher that starts before it would be refused, and then pushes from the consumed
    // cursor. A failed push leaves the lease to lapse into today's recovery.
    private boolean handOffToHolder(TurnRecord turn, String holderBoot, AtomicBoolean leaseLost) {
        requireLease(leaseLost);
        long deadlineNanos = System.nanoTime() + leaseDuration.toNanos();
        if (!store.recordStreamHandOff(turn.tenantId(), turn.sessionId(), turn.turnId(), owner,
                turn.harnessEventEpoch(), AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX + holderBoot,
                leaseDuration)) {
            throw new IllegalStateException("Turn dispatch lease was lost before the hand-off");
        }
        try {
            harness.pushEvents(turn.tenantId(), turn.sessionId(), holderBoot, turn.turnId(), turn.promptId(),
                    turn.harnessEventEpoch(), turn.harnessLastEventId() == null ? 0 : turn.harnessLastEventId(),
                    deadlineNanos);
            recordDispatchState("handed_off", null, false, false);
        } catch (RuntimeException failure) {
            recordDispatchState("handed_off_push_failed", ManagedTracer.errorCodeOf(failure), false, true);
            LOG.warn("Managed Harness event push failed; the Turn waits for its lease to lapse tenant={}"
                            + " session={} turn={} failure={}", turn.tenantId(), turn.sessionId(),
                    turn.turnId(), failure.getClass().getSimpleName());
        }
        return true;
    }

    private boolean consumeStream(TurnRecord turn, String bootId,
            SourceStream stream, AtomicBoolean leaseLost) {
        flushPhaseTimings(turn.tenantId(), turn.sessionId(), turn.turnId());
        int capacity = Math.max(128, batchMaxEvents * 2);
        BlockingQueue<StreamItem> incoming =
                new ArrayBlockingQueue<>(capacity);
        Future<?> reader = executor.submit(() -> readStream(stream,
                incoming));
        HarnessEventRecorder recorder = new HarnessEventRecorder(store,
                projector, turn, owner, bootId, stream.eventEpoch(),
                batchMaxEvents, batchMaxBytes, true, () -> requireLease(leaseLost));
        long flushAt = 0;
        long statusAt = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        long lastEventId = turn.harnessLastEventId() == null ? 0 : turn.harnessLastEventId();
        try {
            while (true) {
                if (System.nanoTime() >= statusAt) {
                    recorder.flush();
                    flushAt = 0;
                    // An unavailable advisory read must not replace the stream's
                    // authoritative terminal event or its bounded idle failure.
                    boolean recoveryBlocked = false;
                    try {
                        recoveryBlocked = incoming.isEmpty() && stream.recoveryBlocked(lastEventId);
                    } catch (HarnessTransportFailure error) {
                        LOG.warn("Managed Harness recovery probe is unavailable"
                                        + " tenant={} session={} turn={} failure={}",
                                turn.tenantId(), turn.sessionId(), turn.turnId(),
                                error.getClass().getSimpleName());
                    }
                    if (recoveryBlocked && incoming.isEmpty()) {
                        requireLease(leaseLost);
                        boolean parked = store.markTurnRecoveryBlocked(turn.tenantId(),
                                turn.sessionId(), turn.turnId(), owner,
                                AgentStateStore.HARNESS_RECOVERY_BLOCKED,
                                "The Hosted Harness stopped with recovery blocked;"
                                        + " reconcile its saved execution before continuing.");
                        if (parked) {
                            recordDispatchState("parked_harness_recovery",
                                    AgentStateStore.HARNESS_RECOVERY_BLOCKED, false, true);
                        } else {
                            LOG.warn("Managed Harness recovery-blocked mark lost to a lease CAS"
                                            + " tenant={} session={} turn={}",
                                    turn.tenantId(), turn.sessionId(), turn.turnId());
                        }
                        return parked;
                    }
                    statusAt = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
                }
                StreamItem item = take(incoming, recorder.isEmpty(), flushAt, statusAt);
                if (item == null) {
                    recorder.flush();
                    flushAt = 0;
                    continue;
                }
                if (item.error() != null) {
                    throw item.error();
                }
                if (item.end()) {
                    recorder.flush();
                    if (store.parkTurnForAction(turn.tenantId(), turn.sessionId(),
                            turn.turnId(), owner)) {
                        recordDispatchState("parked_action", null, false, false);
                        return true;
                    }
                    throw new IllegalStateException(
                            "Hosted Harness stream ended before a terminal"
                                    + " event");
                }
                SourceEvent source = item.event();
                requireLease(leaseLost);
                if (source.id() != null) {
                    lastEventId = Math.max(lastEventId, source.id());
                }
                boolean wasEmpty = recorder.isEmpty();
                if (recorder.accept(source)) {
                    return true;
                }
                if (recorder.isEmpty()) {
                    flushAt = 0;
                } else if (wasEmpty) {
                    flushAt = System.nanoTime() + batchInterval.toNanos();
                }
            }
        } finally {
            reader.cancel(true);
        }
    }

    private static void readStream(SourceStream stream,
            BlockingQueue<StreamItem> incoming) {
        try {
            for (SourceEvent event = stream.next(); event != null;
                    event = stream.next()) {
                incoming.put(new StreamItem(event, null, false));
            }
            incoming.put(new StreamItem(null, null, true));
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        } catch (RuntimeException error) {
            try {
                incoming.put(new StreamItem(null, error, false));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private StreamItem take(BlockingQueue<StreamItem> incoming,
            boolean batchEmpty, long flushAt, long statusAt) {
        try {
            long deadline = batchEmpty ? statusAt : Math.min(flushAt, statusAt);
            long remaining = Math.max(1, deadline - System.nanoTime());
            return incoming.poll(remaining, TimeUnit.NANOSECONDS);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(
                    "Managed event batching was interrupted", error);
        }
    }

    private record StreamItem(SourceEvent event, RuntimeException error,
            boolean end) {
    }

    private CompletableFuture<Void> warmRuntime(SessionRecord session,
            TurnRecord turn) {
        if (session.workspace() == null || !runtimeWarmer.isEnabled()) {
            return null;
        }
        String startKey = "runtime:start:" + turn.turnId();
        store.appendPublicEventIfAbsent(session.tenantId(),
                session.sessionId(), turn.turnId(),
                "environment.provisioning", Map.of(), false, startKey);
        try {
            return runtimeWarmer.warm(session.sessionId()).whenComplete(
                    (ignored, error) -> runtimeWarmResult(session, turn,
                            error)).toCompletableFuture();
        } catch (RuntimeException error) {
            runtimeWarmResult(session, turn, error);
            return CompletableFuture.failedFuture(error);
        }
    }

    private boolean prepareRuntime(SessionRecord session, TurnRecord turn,
            AtomicBoolean leaseLost) {
        if (session.workspace() == null) {
            return true;
        }
        long started = System.nanoTime();
        CompletableFuture<Void> warming = warmRuntime(session, turn);
        if (warming == null || turn.submissionAttempted()) {
            return true;
        }
        long retryAt = 0;
        int placementDrainRetries = 0;
        boolean ready = false;
        try {
            while (true) {
                requireLease(leaseLost);
                if (!preparationTurnActive(turn)) {
                    return false;
                }
                if (ready) {
                    return true;
                }
                Long demandAge = warming != null && warming.isDone() ? null
                        : harness.unclaimedDemandAgeMillis(
                                session.tenantId(), session.sessionId());
                long claimLeft = demandAge == null ? Long.MAX_VALUE
                        : claimWaitLeft(turn, demandAge);
                if (claimLeft <= 0) {
                    throw new HarnessClaimWait(demandAge);
                }
                long remaining = preparationTimeout.toNanos()
                        - (System.nanoTime() - started);
                if (remaining <= 0) {
                    if (placementDrainRetries > 0) {
                        LOG.warn("Managed Runtime preparation timed out while"
                                        + " waiting on draining placement"
                                        + " tenant={} session={} turn={}"
                                        + " retries={}",
                                session.tenantId(), session.sessionId(),
                                turn.turnId(), placementDrainRetries);
                    }
                    throw new RuntimeBrokerException(503,
                            "runtime_preparation_timeout",
                            placementDrainRetries > 0
                                    ? "Managed Runtime preparation timed out"
                                            + " while waiting on draining"
                                            + " placement."
                                    : "Managed Runtime preparation timed out.",
                            false);
                }
                long waitNanos = Math.min(remaining, TimeUnit.SECONDS.toNanos(1));
                if (claimLeft < 1_000) {
                    waitNanos = Math.min(waitNanos,
                            TimeUnit.MILLISECONDS.toNanos(claimLeft));
                }
                if (warming == null) {
                    long delay = retryAt - System.nanoTime();
                    if (delay > 0) {
                        TimeUnit.NANOSECONDS.sleep(Math.min(waitNanos, delay));
                        continue;
                    }
                    warming = warmRuntime(session, turn);
                }
                try {
                    warming.get(waitNanos, TimeUnit.NANOSECONDS);
                    ready = true;
                } catch (TimeoutException pending) {
                    // Recheck cancellation and the dispatch lease while waiting.
                } catch (ExecutionException error) {
                    Throwable cause = error.getCause();
                    while (cause instanceof CompletionException
                            && cause.getCause() != null) {
                        cause = cause.getCause();
                    }
                    if (!(cause instanceof RuntimeBrokerException broker)) {
                        throw new RuntimeBrokerException(503, "runtime_warm_failed",
                                "Managed Runtime preparation failed.", false, cause);
                    }
                    if (!broker.isRetryable()) {
                        throw broker;
                    }
                    long retryDelayNanos;
                    if (isRetryablePlacementDrain(broker)) {
                        if (placementDrainRetries == 0) {
                            LOG.info("Managed Runtime warm waiting on draining"
                                            + " placement tenant={} session={}"
                                            + " turn={}",
                                    session.tenantId(), session.sessionId(),
                                    turn.turnId());
                        }
                        retryDelayNanos = placementDrainRetryDelayNanos(
                                placementDrainRetries++);
                    } else {
                        placementDrainRetries = 0;
                        retryDelayNanos = retryInitialDelay.toNanos();
                    }
                    retryAt = System.nanoTime() + retryDelayNanos;
                    warming = null;
                }
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Managed Runtime preparation was interrupted", error);
        } finally {
            long provisionMs = TimeUnit.NANOSECONDS.toMillis(
                    Math.max(0L, System.nanoTime() - started));
            TurnPhaseTimingCollector.recordEnvironmentProvisionMs(provisionMs);
        }
    }

    private boolean preparationTurnActive(TurnRecord turn) {
        TurnRecord current = store.findTurn(turn.tenantId(), turn.sessionId(), turn.turnId()).orElse(null);
        if (current == null || !owner.equals(current.dispatchOwner()) || current.dispatchLeaseUntil() == null
                || current.dispatchLeaseUntil() < store.databaseNow()) {
            return false;
        }
        if ("CANCELLING".equals(current.status())) {
            store.cancelBeforeAdmission(turn.tenantId(), turn.sessionId(), turn.turnId(), owner);
            return false;
        }
        return "ACCEPTED".equals(current.status()) || "RUNNING".equals(current.status());
    }

    long placementDrainRetryDelayNanos(int retryCount) {
        Duration initial = retryInitialDelay.compareTo(
                PLACEMENT_DRAIN_RETRY_DELAY) < 0
                ? retryInitialDelay : PLACEMENT_DRAIN_RETRY_DELAY;
        long baseMillis = retryDelay(initial, retryInitialDelay, retryCount);
        if (baseMillis <= 0) {
            return 0L;
        }
        long baseNanos = TimeUnit.MILLISECONDS.toNanos(baseMillis);
        long jitterWindow = baseNanos / 4;
        return jitterWindow <= 0 ? baseNanos
                : baseNanos - jitterWindow
                        + ThreadLocalRandom.current().nextLong(
                                jitterWindow + 1);
    }

    static boolean isRetryablePlacementDrain(Throwable error) {
        Throwable cause = error;
        while (cause instanceof CompletionException && cause.getCause() != null) {
            cause = cause.getCause();
        }
        return cause instanceof RuntimeBrokerException broker
                && broker.isRetryable()
                && "runtime_placement_recovery_required".equals(broker.getCode());
    }

    static boolean identityProbeTimedOut(Throwable error) {
        // Control-plane does not depend on runtime-host. The probe type is
        // the stable name of MacOsIdentityProbeTimeoutException.
        for (Throwable current = error; current != null; current = current.getCause()) {
            if ("MacOsIdentityProbeTimeoutException"
                    .equals(current.getClass().getSimpleName())) {
                return true;
            }
        }
        return false;
    }

    void runtimeWarmResult(SessionRecord session, TurnRecord turn,
            Throwable error) {
        if (error != null && isRetryablePlacementDrain(error)) {
            // Suppress environment.failed while retrying a draining placement;
            // the event uses the per-Turn idempotency key runtime:failed:<turnId>
            // and would pollute the stream even when the next attempt succeeds.
            LOG.debug(
                    "Managed Runtime warm waiting on draining placement"
                            + " tenant={} session={} turn={}",
                    session.tenantId(), session.sessionId(), turn.turnId(),
                    error);
            return;
        }
        if (error != null && identityProbeTimedOut(error)) {
            LOG.warn(
                    "Managed Runtime warm probe timed out tenant={} session={} turn={}",
                    session.tenantId(), session.sessionId(), turn.turnId(),
                    error);
            return;
        }
        String suffix = error == null ? "ready" : "failed";
        String type = "environment." + suffix;
        Map<String, Object> data = error == null ? Map.of()
                : Map.of("code", "runtime_warm_failed");
        if (error != null) {
            LOG.warn("Managed Runtime warm failed tenant={} session={} turn={}",
                    session.tenantId(), session.sessionId(), turn.turnId(),
                    error);
        }
        store.appendPublicEventIfAbsent(session.tenantId(),
                session.sessionId(), turn.turnId(), type, data, false,
                "runtime:" + suffix + ":" + turn.turnId());
    }

    private void cancelOriginalTurn(SessionRecord session, TurnRecord turn) {
        if (session.workspace() == null) {
            harness.cancel(session.tenantId(), session.sessionId());
        } else {
            harness.cancelOriginalTurn(session.tenantId(), session.sessionId(), turn.promptId());
        }
    }

    private Attachment recoverOriginalCancellation(SessionRecord session, TurnRecord turn) {
        return session.workspace() == null
                ? harness.recoverManagedCancellation(session.tenantId(), session.sessionId())
                : harness.recoverManagedCancellation(session.tenantId(), session.sessionId(), turn.promptId());
    }

    private void cancelAdmittedTurn(String tenantId, String sessionId,
            String turnId, boolean renewalDriven) {
        try {
            TurnRecord turn = store.findTurn(tenantId, sessionId, turnId)
                    .orElse(null);
            if (turn == null || !"CANCELLING".equals(turn.status())
                    || turn.harnessEventEpoch() == null) {
                return;
            }
            SessionRecord session = store.requireSession(tenantId,
                    sessionId);
            // A bound Session's Turn is cancelled like any other once
            // Workspace files are enabled: the Hosted Harness aborts the
            // Turn and settles its Runtime calls through their original
            // identities. Without the opt-in nothing may reach it.
            if (session.workspace() != null
                    && !harness.isWorkspaceFilesAvailable()) {
                return;
            }
            // A pull holder keeps the Turn it pushes: the cancel reaches it
            // through its poll, paced across Java instances, and its pusher
            // ingests the terminal. It targets the prompt, so a late delivery
            // cannot stop a later Turn.
            boolean held = turn.dispatchOwner() != null && turn.dispatchOwner()
                    .startsWith(AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX);
            if (held && !turn.dispatchOwner().equals(AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX
                    + harness.pullHolderBoot(tenantId, sessionId))) {
                return;
            }
            // Reuse the admitted owner; a cold connector cache re-attaches
            // only for the persisted cancellation, without requiring the
            // authority that admits new work.
            if (held ? store.paceHeldCancel(tenantId, sessionId, turnId, HELD_CANCEL_PACE)
                    : session.harnessBootId() != null && store.bindHarness(tenantId,
                            sessionId, turnId, owner, session.harnessBootId())) {
                // Renewal requeues this poller while the Turn is still
                // settling, so only one renewal-driven poller may send the
                // cancel once per event epoch; a failed send releases the
                // claim so the next renewal retries it. A public cancel()
                // call always pays its own send: a takeover load re-armed
                // after a transient failure must be settled by the send it
                // re-requests, and the plain cancel is idempotent at the
                // daemon under the same identities.
                String cancelKey = key(tenantId, sessionId, turnId) + "\n"
                        + turn.harnessEventEpoch();
                if (!renewalDriven || cancellations.add(cancelKey)) {
                    try {
                        if (held) {
                            harness.cancelOriginalTurn(tenantId, sessionId, turn.promptId());
                        } else {
                            cancelOriginalTurn(session, turn);
                        }
                    } catch (HarnessHttpFailure error) {
                        if (error.getStatusCode() != 409
                                || !"hosted_turn_recovery_required"
                                        .equals(error.getErrorCode())) {
                            throw error;
                        }
                        // The coded refusal is a failed plain send: release
                        // the claim here and let the paced takeover below,
                        // not the claim, gate re-sends of this path.
                        if (renewalDriven) {
                            cancellations.remove(cancelKey);
                        }
                        // The plain cancel route aborts only a live, in-memory
                        // Turn: a parked Turn its dead generation owned answers
                        // the coded refusal, and re-issuing that same cancel
                        // settles nothing (the round-9 wedge). The cancellation
                        // takeover load is the only route that pays it, so it
                        // goes out inline over THIS attachment — the stream the
                        // coordination already runs, or a pull holder's pusher,
                        // then lands the settle. A
                        // load the daemon can only answer with a plain attach
                        // pays nothing at that moment, and this method runs
                        // once per lease-renewal tick (~500ms): pace the load
                        // per Turn or every wedged wait costs ~4 requests/s of
                        // daemon work against the same Session (the round-10
                        // hot loop).
                        String paceKey = tenantId + '/' + sessionId + '/'
                                + turnId;
                        long now = clock.millis();
                        Long lastAttempt = takeoverPace.get(paceKey);
                        if (lastAttempt != null
                                && now - lastAttempt
                                        < TAKEOVER_LOAD_MIN_INTERVAL_MS) {
                            return;
                        }
                        if (takeoverPace.size() >= TAKEOVER_PACE_PRUNE_THRESHOLD) {
                            takeoverPace.entrySet().removeIf(entry ->
                                    now - entry.getValue() >= TAKEOVER_LOAD_MIN_INTERVAL_MS);
                        }
                        takeoverPace.put(paceKey, now);
                        Attachment takeover =
                                recoverOriginalCancellation(session, turn);
                        HarnessRuntimeRecovery recovery =
                                takeover.runtimeRecovery();
                        if (recovery != null) {
                            if (!recovery.isCancellationReady()) {
                                throw new IllegalStateException("Hosted Harness"
                                        + " reported a cancellation recovery"
                                        + " that is not ready");
                            }
                            harness.cancelManagedRuntime(tenantId,
                                    sessionId, turn.promptId(),
                                    recovery.getCheckpointId(),
                                    recovery.getActivationId());
                        }
                    } catch (RuntimeException error) {
                        if (renewalDriven) {
                            cancellations.remove(cancelKey);
                        }
                        throw error;
                    }
                }
            }
        } catch (RuntimeException error) {
            LOG.warn("Managed Turn cancellation awaits lease renewal tenant={}"
                            + " session={} turn={} failure={}",
                    tenantId, sessionId, turnId,
                    error.getClass().getSimpleName());
        }
    }

    // Reconcile possible execution before retiring the Java driver. Legacy
    // cancellation remains Session-scoped; Workspace cancellation carries
    // this Turn's prompt through delivery so a delayed request cannot stop a
    // later Turn. Re-read the row because admission may have landed after
    // the original claim. A missing epoch still cannot authorize a cancel:
    // the submission mark may describe a refused, unadmitted input.
    private boolean cancelAdmittedTurnBeforeTerminalFail(TurnRecord turn,
            boolean recoveryBlocked) {
        try {
            TurnRecord current = store.findTurn(turn.tenantId(),
                    turn.sessionId(), turn.turnId()).orElse(null);
            if (current == null) {
                return true;
            }
            SessionRecord session = store.requireSession(turn.tenantId(),
                    turn.sessionId());
            if (session.workspace() != null && inputSettlementConfirmed(session, current)) {
                return true;
            }
            if (current.harnessEventEpoch() == null) {
                // A missing admission reply cannot authorize a Session-scoped cancel.
                return false;
            }
            if (session.workspace() != null
                    && !harness.isWorkspaceFilesAvailable()) {
                return false;
            }
            if (recoveryBlocked && session.workspace() != null
                    && "RUNNING".equals(current.status())) {
                Attachment takeover = harness.recoverManagedFailureCancellation(
                        session.tenantId(), session.sessionId(), current.turnId(), owner,
                        current.promptId());
                HarnessRuntimeRecovery recovery = takeover.runtimeRecovery();
                if (recovery != null) {
                    if (!recovery.isCancellationReady()) {
                        return false;
                    }
                    harness.cancelManagedRuntime(session.tenantId(), session.sessionId(),
                            current.promptId(), recovery.getCheckpointId(), recovery.getActivationId());
                } else {
                    cancelOriginalTurn(session, current);
                }
                return session.workspace() == null || inputSettlementConfirmed(session, current);
            }
            if (session.harnessBootId() != null
                    && store.bindHarness(turn.tenantId(), turn.sessionId(),
                            turn.turnId(), owner, session.harnessBootId())) {
                try {
                    cancelOriginalTurn(session, current);
                } catch (HarnessHttpFailure parked) {
                    if (parked.getStatusCode() != 409
                            || !"hosted_turn_recovery_required".equals(parked.getErrorCode())) {
                        throw parked;
                    }
                    Attachment takeover = recoverOriginalCancellation(session, current);
                    HarnessRuntimeRecovery recovery = takeover.runtimeRecovery();
                    if (recovery != null) {
                        if (!recovery.isCancellationReady()) {
                            return false;
                        }
                        harness.cancelManagedRuntime(session.tenantId(), session.sessionId(),
                                current.promptId(), recovery.getCheckpointId(), recovery.getActivationId());
                    }
                }
                return session.workspace() == null || inputSettlementConfirmed(session, current);
            }
            return false;
        } catch (RuntimeException error) {
            LOG.warn("Managed Turn post-admission cancel failed tenant={}"
                            + " session={} turn={} failure={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(),
                    error.getClass().getSimpleName());
            return false;
        }
    }

    private static void requireLease(AtomicBoolean leaseLost) {
        if (leaseLost.get()) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
    }

    private boolean inputSettlementConfirmed(SessionRecord session, TurnRecord turn) {
        HarnessConnector.RecoveryStatus status = harness.inspectRecovery(
                session.tenantId(), session.sessionId(), turn.promptId());
        return status != null && turn.promptId().equals(status.promptId())
                && status.inputSettled() && status.continuationReady();
    }

    private boolean replaySettledTurn(TurnRecord turn, String diagnostic) {
        try {
            SessionRecord session = store.requireSession(turn.tenantId(), turn.sessionId());
            Attachment attachment = harness.cachedRecoveryAttachment(turn.tenantId(), turn.sessionId());
            if (attachment == null || StringUtils.isBlank(attachment.bootId())
                    || StringUtils.isBlank(attachment.eventEpoch())) {
                throw new IllegalStateException("Settled Turn replay identity is unavailable");
            }
            TurnRecord current = store.findTurn(turn.tenantId(), turn.sessionId(), turn.turnId()).orElseThrow();
            if (!attachment.eventEpoch().equals(current.harnessEventEpoch())) {
                store.recordRecoveryAdmission(current.tenantId(), current.sessionId(), current.turnId(), owner,
                        current.harnessEventEpoch(), session.harnessEventEpoch(), attachment.eventEpoch(),
                        current.harnessLastEventId() == null ? 0 : current.harnessLastEventId());
                current = store.findTurn(turn.tenantId(), turn.sessionId(), turn.turnId()).orElseThrow();
            }
            if (!store.bindRecoveredHarness(current.tenantId(), current.sessionId(), current.turnId(), owner,
                    session.harnessBootId(), attachment.bootId())) {
                throw new IllegalStateException("Settled Turn replay lost its dispatch lease");
            }
            String holder = harness.pullHolderBoot(current.tenantId(), current.sessionId());
            if (holder != null) {
                return handOffToHolder(current, holder, new AtomicBoolean());
            }
            if (harness.supportsEventIngest()) {
                throw new ManagedAgentException(409, "harness_placement_released",
                        "The Session waits for a Harness poller to claim it.");
            }
            try (SourceStream stream = harness.stream(current.tenantId(), current.sessionId(),
                    current.harnessLastEventId() == null ? 0 : current.harnessLastEventId(),
                    current.harnessEventEpoch())) {
                return consumeStream(current, attachment.bootId(), stream, new AtomicBoolean());
            }
        } catch (RuntimeException unavailable) {
            LOG.warn("Managed settled Turn projection remains pending tenant={} session={} turn={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(), unavailable);
            TurnRecord current = store.findTurn(turn.tenantId(), turn.sessionId(), turn.turnId()).orElse(turn);
            if ("CANCELLING".equals(current.status())) {
                return transientFailure(current, true, unavailable, true);
            }
            return parkRuntimeRecovery(current, diagnostic);
        }
    }

    private boolean fail(TurnRecord turn, String code, String message) {
        return fail(turn, code, message, null);
    }

    private boolean fail(TurnRecord turn, String code, String message, RuntimeException error) {
        // The terminal record makes an admitted Turn unreachable: failTurn
        // clears the dispatch owner and leaves the active states, so
        // nothing could later cancel it or re-attach to journal its
        // output. Reconcile first through the Session's bound Harness;
        // Workspace Turns require committed settlement evidence. The gate
        // re-reads the row rather than trusting a caller's claim-time
        // record: an admission that landed after the claim is exactly the
        // execution the terminal record would strand (R4-1), and the
        // claim-time flag otherwise differs per route (review round 12,
        // R12-3).
        TurnRecord current = store.findTurn(turn.tenantId(),
                turn.sessionId(), turn.turnId()).orElse(turn);
        boolean recoveryBlocked = "managed_runtime_recovery_blocked".equals(code);
        boolean workspaceFailure = current.submissionAttempted()
                && store.requireSession(turn.tenantId(), turn.sessionId()).workspace() != null;
        String diagnostic = AgentStateStore.RUNTIME_RECOVERY_BLOCKED.equals(current.errorCode())
                ? recoveryDiagnostic(current) : StringUtils.truncate(code + ": " + message, 2048);
        if (workspaceFailure && !"CANCELLING".equals(current.status())
                && !store.markTurnFailureRecovery(turn.tenantId(), turn.sessionId(),
                        turn.turnId(), owner, diagnostic)) {
            return false;
        }
        if (current.submissionAttempted()) {
            boolean reconciled = cancelAdmittedTurnBeforeTerminalFail(current,
                    recoveryBlocked || workspaceFailure);
            if (!reconciled && workspaceFailure) {
                if (!"CANCELLING".equals(current.status())) {
                    return parkRuntimeRecovery(current, diagnostic);
                }
                return transientFailure(current, true,
                        new IllegalStateException("Recovery cancellation remains unsettled"), true);
            }
        }
        if (workspaceFailure) {
            return replaySettledTurn(current, diagnostic);
        }
        if (recoveryBlocked && "CANCELLING".equals(current.status())) {
            // A pending user cancel keeps its own lane: the cancel route may
            // still settle it as CANCELLED, so never write FAILED over it.
            return transientFailure(current, true,
                    new IllegalStateException("Cancellation remains pending"),
                    true);
        }
        if (recoveryBlocked && !"CANCELLING".equals(current.status())) {
            if (!store.failRecoveryBlockedTurn(turn.tenantId(), turn.sessionId(),
                    turn.turnId(), owner, message)) {
                return false;
            }
        } else {
            store.failTurn(turn.tenantId(), turn.sessionId(), turn.turnId(),
                    owner, code, message);
        }
        if (error != null) {
            LOG.warn("Managed Turn failed terminally tenant={} session={}"
                            + " turn={} code={} message={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(), code,
                    message, error);
        }
        recordDispatchState("failed", code, true, true);
        return true;
    }

    // D7-2: a Turn whose parked Runtime execution still cannot be proved
    // either way parks on its own code and waits for the reconciler's
    // recheck. It is never written FAILED, and it no longer spends the
    // budget-exempt retry lane on every backoff.
    private boolean parkRuntimeRecovery(TurnRecord turn) {
        return parkRuntimeRecovery(turn, recoveryDiagnostic(turn));
    }

    private static String recoveryDiagnostic(TurnRecord turn) {
        return turn.errorMessage() == null
                ? "The original Turn's settlement is unconfirmed; reconcile before re-executing."
                : turn.errorMessage();
    }

    private boolean parkRuntimeRecovery(TurnRecord turn, String diagnostic) {
        boolean parked = store.parkTurnForRuntimeRecovery(turn.tenantId(),
                turn.sessionId(), turn.turnId(), owner,
                diagnostic,
                OperationReconciler.RECHECK.toMillis());
        if (parked) {
            recordDispatchState("parked_runtime", AgentStateStore.RUNTIME_RECOVERY_BLOCKED, false, false);
        } else {
            recordDispatchState("cas_lost", null, false, false);
            LOG.warn("Managed runtime recovery park lost to a lease CAS"
                            + " tenant={} session={} turn={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId());
        }
        return true;
    }

    // D7-2: the recheck drives the cancellation load again, never the
    // continuation: the Turn was parked because its evidence was unknown.
    // The cached takeover snapshot is discarded first, so the load asks the
    // Broker instead of answering from the report the park was decided on.
    private void recoverParkedRuntime(DispatchTarget target) {
        TurnRecord claimed = null;
        try {
            claimed = claimTurn(target.tenantId(), target.sessionId(), target.turnId());
            if (claimed == null) {
                return;
            }
            if ("CANCELLING".equals(claimed.status())) {
                // A user cancel landed between the park scan and the claim.
                // The normal sweep owns that lane; releasing the lease lets
                // it drive the cancel instead of settling the Turn as FAILED
                // here.
                store.releaseTurnLease(claimed.tenantId(), claimed.sessionId(),
                        claimed.turnId(), owner);
                return;
            }
            try (var span = tracer.spanBuilder("managed_agent.turn.recover")
                    .root()
                    .link(claimed.traceContext())
                    .attribute("managed_agent.tenant_id", claimed.tenantId())
                    .attribute("session.id", claimed.sessionId())
                    .attribute("managed_agent.turn_id", claimed.turnId())
                    .attribute("managed_agent.recovery_kind", "runtime_recovery")
                    .start()) {
                try {
                    harness.discardManagedRecovery(claimed.tenantId(),
                            claimed.sessionId());
                    fail(claimed, "managed_runtime_recovery_blocked",
                            recoveryDiagnostic(claimed));
                    metrics.recordRecovery("parked_runtime", "ok");
                } catch (RuntimeException error) {
                    metrics.recordRecovery("parked_runtime", "error");
                    span.recordSafeError(error);
                    throw error;
                }
            }
        } catch (RuntimeException error) {
            LOG.warn("Managed runtime recovery recheck failed tenant={}"
                            + " session={} turn={}",
                    target.tenantId(), target.sessionId(), target.turnId(),
                    error);
            if (claimed != null && !"CANCELLING".equals(claimed.status())) {
                parkRuntimeRecovery(claimed);
            }
        }
    }

    // Terminal failures leave the Turn row as their only trace; log the
    // underlying exception once so operators (and fault gates) see the
    // actual cause.
    private boolean failTerminally(TurnRecord turn, String code,
            String message, RuntimeException error) {
        return fail(turn, code, message, error);
    }

    // #17260: the Session's durable shape cannot be opened by this Harness
    // at all. Unlike fail(), no cancel settlement is attempted first: every
    // settlement route re-opens the same Session through the same
    // connector and meets the same typed decline, so the reconcile would
    // only re-enter the park/retry lanes this abandonment exists to close.
    // The Turn settles FAILED (a CANCELLED write would claim a cancel this
    // Harness never observed) under managed_runtime_recovery_blocked, whose
    // command settlement already parks unconfirmed inputs and cancels for
    // reconciliation from the retained journal instead of redelivery. The
    // terminal row leaves findDispatchable and findRuntimeRecoveryParked,
    // so neither the sweep nor a restart's SessionRecoveryService scan
    // re-offers it.
    private boolean abandonUnsupportedRecovery(TurnRecord turn,
            AtomicBoolean leaseLost,
            boolean recoveryPath,
            HostedHarnessRecoveryDeclinedException error) {
        requireLease(leaseLost);
        // The durable verdict is already decided, so only the terminal
        // write is fenced. A cache eviction failure must not hold the
        // terminal back: the next process drops the attachment anyway,
        // and the terminal row keeps every sweep from re-offering the
        // Turn meanwhile.
        // The wording follows what was actually established: a boot-less
        // Session drives createOrLoad, where nothing was parked and the
        // Turn may never have been submitted. Claiming an abandoned park
        // there sends an on-call engineer after a row that never existed.
        store.failTurn(turn.tenantId(), turn.sessionId(), turn.turnId(),
                owner, "managed_runtime_recovery_blocked",
                "The Hosted Harness can no longer open this Session's"
                        + " public child topology; "
                        + (recoveryPath
                                ? "the parked Turn was abandoned without"
                                        + " replay."
                                : "the Turn was settled without dispatch."));
        try {
            harness.discardManagedRecovery(turn.tenantId(), turn.sessionId());
        } catch (RuntimeException unavailable) {
            LOG.warn("Managed unsupported recovery cache discard deferred"
                            + " tenant={} session={} turn={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(),
                    unavailable);
        }
        LOG.warn("Managed Turn recovery abandoned as unsupported tenant={}"
                        + " session={} turn={} reason={}",
                turn.tenantId(), turn.sessionId(), turn.turnId(),
                error.getReason(), error);
        recordDispatchState("abandoned", error.getReason(), true, true);
        return true;
    }

    private boolean transientFailure(TurnRecord turn,
            boolean submissionAttempted, RuntimeException error,
            boolean exemptFromRetryBudget) {
        if (!submissionAttempted && isHarnessDisabled(error)) {
            return deferOutage(turn, "hosted_harness_unavailable",
                    "Hosted Harness remained unavailable before Turn"
                            + " admission.", error);
        }
        // Pull-only mode bounds a Turn's wait for a claim. It starts at the
        // later of the Turn's acceptance and the Session's current demand:
        // a Turn queued behind earlier work, or on a Session that lost its
        // holder later, starts waiting only when the demand is recorded, and
        // demand left by an earlier failed Turn does not shorten its wait.
        long claimWaitLeft = Long.MAX_VALUE;
        if (!submissionAttempted && error instanceof HarnessClaimWait wait) {
            claimWaitLeft = claimWaitLeft(turn, wait);
            if (claimWaitLeft <= 0) {
                LOG.error("Managed Turn found no Hosted Harness claim in time"
                                + " tenant={} session={} turn={}",
                        turn.tenantId(), turn.sessionId(), turn.turnId());
                return fail(turn, "hosted_harness_capacity_unavailable",
                        "No Hosted Harness claimed the Session in time.");
            }
        }
        // The budget counts consecutive failures without journaled
        // progress: the fenced cursor updates reset that counter (the pacing
        // counter retry_count is never reset — the backoff must keep growing
        // across a crash loop that keeps making progress, review round 8
        // R8-3), so the claim-time record is stale for a delivery that
        // admitted or journaled since.
        TurnRecord current = store.findTurn(turn.tenantId(),
                turn.sessionId(), turn.turnId()).orElse(turn);
        // The budget reads only the attempts that could have made progress:
        // exempt waits (a predecessor's lease-bounded conflict, the daemon's
        // recovery window) still count toward the journaled-progress reset
        // but not toward the terminal budget (review round 10, R10-2).
        int chargedFailures =
                current.consecutiveFailures() - current.budgetExemptFailures();
        // A generation or pool wait keeps its exemption only while the
        // Turn's run of failures without journaled progress stays under the
        // churn cap. Past it, the arm for the Turn's phase fails it with
        // that phase's unavailable code, as if the budget were spent
        // (review round 3, R3-6).
        // The wait is read off the failure itself, like every other fact
        // this method derives from it, so no caller can route a generation
        // change or a pool wait here without the cap (review round 1, R1-5).
        boolean generationWait =
                error instanceof HarnessGenerationFailure;
        boolean poolWait = isPoolWait(error);
        int budget = submissionAttempted ? maxPostAdmissionRetries
                : maxPreAdmissionRetries;
        boolean waitChurn = (generationWait && exemptFromRetryBudget || poolWait)
                && current.consecutiveFailures()
                        >= (long) Math.max(1, budget)
                                * WAIT_CHURN_BUDGET_FACTOR;
        boolean exempt = (exemptFromRetryBudget || poolWait) && !waitChurn;
        if (!submissionAttempted
                && !exempt
                && (chargedFailures >= maxPreAdmissionRetries
                        || waitChurn)) {
            LOG.error("Managed Turn coordination exhausted retries tenant={}"
                            + " session={} turn={} failure={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(),
                    failureLabel(error), error);
            if (error instanceof HarnessSessionRefusedFailure refusal) {
                return fail(turn, refusal.getCode(),
                        "Hosted Harness refused to open the Session before"
                                + " Turn admission.");
            }
            if (error instanceof HarnessHttpFailure http
                    && http.getStatusCode() == 409
                    && "workspace_unavailable".equals(http.getErrorCode())) {
                return fail(turn, http.getErrorCode(),
                        "Workspace runtime remained unavailable before Turn"
                                + " admission.");
            }
            if (error instanceof HarnessHttpFailure http
                    && ("hosted_prompt_recovery_required"
                                    .equals(http.getErrorCode())
                            || ("hosted_turn_recovery_required"
                                            .equals(http.getErrorCode())
                                    && turn.submissionAttempted()))) {
                // The coded refusal is a named, fail-closed verdict from
                // the daemon — this prompt's duplicate, or the Session's
                // unsettled wedge against a Turn already claiming a
                // submission — so record its own code like the named load
                // refusal above. Without that mark the same code arrives
                // from the open-LOAD path, whose reviewed exhaustion
                // answer is the generic unavailable.
                return fail(turn, StringUtils.truncate(
                        Objects.requireNonNull(http.getErrorCode()), 128),
                        "Hosted Harness refused the Turn before Turn"
                                + " admission.");
            }
            return fail(turn, "hosted_harness_unavailable",
                    "Hosted Harness remained unavailable before Turn"
                            + " admission.");
        }
        // The lease-bounded exemption exempts the post-admission budget too:
        // the wait it names ends on the predecessor's own lease, so charging
        // it against this Turn would terminally fail a wait that is still
        // resolving on its own.
        if (submissionAttempted
                && !exempt
                && (chargedFailures >= maxPostAdmissionRetries
                        || waitChurn)) {
            LOG.error("Managed Turn coordination exhausted retries tenant={}"
                            + " session={} turn={} failure={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(),
                    failureLabel(error), error);
            // A distinct code from the pre-admission arm: the Turn may have
            // been admitted and executed, so blind retry is not safe. A
            // named load refusal and a Runtime Broker failure each keep
            // their own code — the generic one would name a component that
            // did not fail.
            if (error instanceof HarnessSessionRefusedFailure refusal) {
                return fail(turn, refusal.getCode(),
                        "Hosted Harness refused to open the Session after"
                                + " Turn admission.");
            }
            if (error instanceof RuntimeBrokerException brokerError) {
                return fail(turn, brokerError.getCode(),
                        brokerError.getMessage());
            }
            return fail(turn, "hosted_harness_unavailable_after_admission",
                    "Hosted Harness remained unavailable after Turn"
                            + " admission.");
        }
        long delay = Math.min(retryDelay(retryInitialDelay, retryMaxDelay,
                current.retryCount()), claimWaitLeft);
        store.scheduleTurnRetry(turn.tenantId(), turn.sessionId(),
                turn.turnId(), owner, delay, exempt);
        String reason = retryReason(error);
        metrics.recordDispatchRetry(reason);
        recordDispatchState("retried", reason, false, false);
        LOG.warn("Managed Turn coordination will retry tenant={} session={}"
                        + " turn={} retry={} delayMs={} failure={}",
                turn.tenantId(), turn.sessionId(), turn.turnId(),
                current.retryCount() + 1, delay, failureLabel(error));
        return true;
    }

    // The two outage arms age differently. The Workspace-files arm spends
    // the pre-admission budget: the recovery sweep gates on isAvailable()
    // alone, which the production connector answers true even with files
    // off, so the sweep keeps re-offering the Turn and a permanent files
    // outage terminates with the actionable code instead of an eternal
    // ACCEPTED. The Harness-disabled arm is not budget-bounded: the sweep
    // and the replay dispatch both gate on isAvailable(), so the first
    // defer parks the Turn — retry count frozen — until availability
    // returns. Either way the backoff grows like any other retry.
    private boolean deferOutage(TurnRecord turn, String exhaustionCode,
            String exhaustionMessage) {
        return deferOutage(turn, exhaustionCode, exhaustionMessage, null);
    }

    private boolean deferOutage(TurnRecord turn, String exhaustionCode,
            String exhaustionMessage, RuntimeException cause) {
        if (turn.consecutiveFailures() - turn.budgetExemptFailures()
                >= maxPreAdmissionRetries) {
            LOG.error("Managed Turn coordination exhausted outage deferrals"
                            + " tenant={} session={} turn={} failure={}",
                    turn.tenantId(), turn.sessionId(), turn.turnId(),
                    cause == null ? "none" : failureLabel(cause), cause);
            return fail(turn, exhaustionCode, exhaustionMessage);
        }
        long delay = retryDelay(retryInitialDelay, retryMaxDelay,
                turn.retryCount());
        store.deferTurnRetry(turn.tenantId(), turn.sessionId(),
                turn.turnId(), owner, delay);
        String reason = outageRetryReason(exhaustionCode, cause);
        metrics.recordDispatchRetry(reason);
        recordDispatchState("deferred_outage", reason, false, true);
        LOG.warn("Managed Turn coordination deferred tenant={} session={}"
                        + " turn={} retry={} delayMs={}",
                turn.tenantId(), turn.sessionId(), turn.turnId(),
                turn.retryCount() + 1, delay);
        return true;
    }

    static String retryReason(RuntimeException error) {
        if (error instanceof HarnessClaimWait) {
            return "claim_wait";
        }
        if (error instanceof HarnessGenerationFailure) {
            return "generation_changed";
        }
        if (error instanceof HarnessSessionRefusedFailure) {
            return "session_refused";
        }
        if (error instanceof HostedHarnessRecoveryDeclinedException) {
            return "await_action";
        }
        if (isPoolWait(error)) {
            return "pool_wait";
        }
        if (error instanceof HarnessHttpFailure http) {
            if (http.getStatusCode() == 409) {
                String code = http.getErrorCode();
                if ("hosted_turn_recovery_in_progress".equals(code)) {
                    return "recovery_in_progress";
                }
                if ("hosted_turn_recovery_required".equals(code)
                        || "hosted_prompt_recovery_required".equals(code)) {
                    return "recovery_required";
                }
                if ("workspace_unavailable".equals(code)) {
                    return "workspace_unavailable";
                }
                return "http_conflict";
            }
            return http.getStatusCode() >= 500 ? "http_server_error" : "http_error";
        }
        if (error instanceof RuntimeBrokerException) {
            return "runtime_broker";
        }
        if (error instanceof HarnessTransportFailure) {
            return "transport_error";
        }
        return "transient_error";
    }

    private static String outageRetryReason(String exhaustionCode, RuntimeException cause) {
        if (isHarnessDisabled(cause)) {
            return "harness_disabled";
        }
        if ("workspace_unavailable".equals(exhaustionCode)) {
            return "workspace_unavailable";
        }
        return "outage_deferred";
    }

    private static boolean isHarnessDisabled(RuntimeException error) {
        return error instanceof HarnessDisabledException;
    }

    static boolean isPoolWait(RuntimeException error) {
        if (error instanceof ManagedAgentException managed) {
            return managed.getStatus() == 503
                            && "harness_pool_unavailable".equals(managed.getCode())
                    || managed.getStatus() == 409 && managed.getCode() != null
                            && POOL_OWNERSHIP_WAIT_CODES.contains(managed.getCode());
        }
        return error instanceof HarnessHttpFailure http && http.getStatusCode() == 409
                && ("hosted_harness_quiescing".equals(http.getErrorCode())
                        || "hosted_session_closing".equals(http.getErrorCode())
                        || "hosted_session_open_busy".equals(http.getErrorCode()));
    }

    // #14387: refuse the workflow Turn's unwitnessed re-execution — mark
    // it durably (the child result relay reads the code off the Turn line
    // and settles the record blocked) and end the drive. The Turn itself
    // stays unsettled: its work's outcome was never observed, so no
    // terminal status may claim otherwise. The mark is fenced by the live
    // dispatch lease (the CAS checks dispatch_lease_until), and a locally
    // lost lease skips the decision outright — another owner re-walks the
    // same refusal on its own claim.
    private boolean blockWorkflowRecovery(TurnRecord claimed,
            AtomicBoolean leaseLost) {
        if (leaseLost.get()) {
            recordDispatchState("lease_lost", null, false, false);
            return true;
        }
        boolean blocked = store.markTurnRecoveryBlocked(claimed.tenantId(),
                claimed.sessionId(), claimed.turnId(), owner,
                AgentStateStore.WORKFLOW_RECOVERY_BLOCKED,
                "The Harness generation running this workflow was lost;"
                        + " the in-process run's outcome was never"
                        + " observed.");
        if (blocked) {
            recordDispatchState("blocked_workflow", AgentStateStore.WORKFLOW_RECOVERY_BLOCKED, false, true);
        } else {
            recordDispatchState("cas_lost", null, false, false);
            LOG.warn("Managed workflow Turn recovery-blocked mark lost to"
                            + " a lease CAS tenant={} session={} turn={}",
                    claimed.tenantId(), claimed.sessionId(),
                    claimed.turnId());
        }
        return true;
    }

    // #14387: a workflow Turn's work is one deterministic in-process script
    // — the only Turn kind whose input is a `workflow_launch` block (the
    // Java creation arm mints it, ManagedAgentService). Identified by the
    // block's type, never by re-reading the record or the prompt text.
    private static boolean isWorkflowLaunchTurn(TurnRecord turn) {
        for (Map<String, Object> block : turn.input()) {
            if (block != null && "workflow_launch".equals(block.get("type"))) {
                return true;
            }
        }
        return false;
    }

    private static String failureLabel(RuntimeException error) {
        return error instanceof HarnessSessionRefusedFailure refusal
                ? refusal.getCode()
                : error.getClass().getSimpleName();
    }

    static long retryDelay(Duration initialDelay, Duration maxDelay,
            int retryCount) {
        long initial = initialDelay.toMillis();
        long maximum = maxDelay.toMillis();
        int shift = Math.min(retryCount, 62);
        if (initial > (Long.MAX_VALUE >> shift)) {
            return maximum;
        }
        return Math.min(initial << shift, maximum);
    }

    private static String key(String tenantId, String sessionId,
            String turnId) {
        return tenantId + "\n" + sessionId + "\n" + turnId;
    }
}
