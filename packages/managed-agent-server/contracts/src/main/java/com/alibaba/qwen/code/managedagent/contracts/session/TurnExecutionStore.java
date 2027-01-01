package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.LeasedTurn;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;

import java.time.Duration;
import java.util.List;
import java.util.Optional;

/**
 * Turn dispatch, leases, Harness journal writes and recovery marks.
 */
public interface TurnExecutionStore {
    public default void failWorktreeInitialTurns(String tenantId, String sessionId, String code) {
        throw new UnsupportedOperationException("Session worktrees are unavailable");
    }

    /**
     * #14387: the durable error code a workflow Turn carries once its
     * recovery was refused — the Harness generation running it was lost
     * and its deterministic in-process work must never be re-executed
     * while the first run's outcome stays unwitnessed. The Turn is never
     * settled: the code stays on the active row for the child result
     * relay to classify the record blocked from, and the dispatch sweep
     * parks the row (a cancel still scans it — settling the Turn
     * cancelled is the cancel's own act).
     */
    String WORKFLOW_RECOVERY_BLOCKED = "hosted_workflow_recovery_blocked";

    /**
     * D7-2: the durable code a Turn carries while its parked Runtime
     * execution's acceptance is still unknown. The dispatch sweep parks it,
     * and the reconciler re-drives the cancellation load on its RECHECK
     * cadence; the code never settles the Turn by itself. A cancel still
     * scans it — settling the Turn cancelled is the cancel's own act.
     */
    String RUNTIME_RECOVERY_BLOCKED = "hosted_runtime_recovery_blocked";

    String HARNESS_RECOVERY_BLOCKED = "hosted_harness_recovery_blocked";

    String HARNESS_ACTION_PARKED = "hosted_action_parked";

    /**
     * Prefixes the Harness boot ID in {@code dispatch_owner} while the Harness
     * holds an admitted Turn and pushes its events. Dispatcher owners are
     * UUIDs, so the prefix never collides with one.
     */
    String HARNESS_DISPATCH_OWNER_PREFIX = "harness:";

    /** The database time in epoch milliseconds, the clock every Turn lease and retry is stamped on. */
    public long databaseNow();

    /** Reads a Turn and checks its dispatch lease against database time in one statement. */
    public Optional<LeasedTurn> findLeasedTurn(String tenantId, String sessionId, String turnId);

    public List<DispatchTarget> findDispatchable(int limit);

    /**
     * D7-2: active Turns parked on an unresolved Runtime execution whose
     * recheck is due. They are never dispatched; the reconciler drives a
     * fresh cancellation load instead.
     */
    public List<DispatchTarget> findRuntimeRecoveryParked(int limit);

    public Optional<TurnRecord> claimTurn(String tenantId, String sessionId,
            String turnId, String owner, Duration leaseDuration);

    public boolean renewTurn(String tenantId, String sessionId, String turnId,
            String owner, Duration leaseDuration);

    public void releaseTurnLease(String tenantId, String sessionId, String turnId,
            String owner);

    /**
     * Releases the lease of a Turn that its Harness left between two steps. Its
     * published output is complete, so the next Harness must not retract it.
     */
    public void handOverTurn(String tenantId, String sessionId, String turnId,
            String owner, String harnessBootId);

    /**
     * #14387: durably marks an active Turn whose recovery was refused —
     * the error code stays on the still-active row for the child result
     * relay to classify from, and the dispatch lease is released so the
     * drive ends without settling the Turn. Never a terminal status: the
     * unwitnessed execution's outcome was never observed. A Harness park
     * backs off before read-only journal observation; it may still settle
     * from later authoritative evidence without replaying execution.
     */
    public boolean markTurnRecoveryBlocked(String tenantId, String sessionId,
            String turnId, String owner, String errorCode,
            String errorMessage);

    /**
     * D7-2: parks an active Turn on {@link #RUNTIME_RECOVERY_BLOCKED} for
     * {@code recheckDelayMillis}, releasing the dispatch lease. The Turn keeps its
     * status: only a proven cancel may settle it.
     */
    public boolean parkTurnForRuntimeRecovery(String tenantId, String sessionId,
            String turnId, String owner, String message, long recheckDelayMillis);

    /**
     * Parks a running Turn only against its current Harness seal certificate.
     * The certificate and all admission guards are checked under the shared
     * Session-root/head/Turn lock order; no retry budget is consumed.
     */
    public boolean parkTurnForAction(String tenantId, String sessionId,
            String turnId, String owner);

    public boolean markTurnFailureRecovery(String tenantId, String sessionId,
            String turnId, String owner, String message);

    public boolean requestRecoveryRecheck(String tenantId, String sessionId,
            String turnId);

    public void deferTurnRetry(String tenantId, String sessionId, String turnId,
            String owner, long retryDelayMillis);

    public void scheduleTurnRetry(String tenantId, String sessionId, String turnId,
            String owner, long retryDelayMillis, boolean budgetExempt);

    public boolean bindHarness(String tenantId, String sessionId, String turnId,
            String owner, String harnessBootId);

    public boolean bindRecoveredHarness(String tenantId, String sessionId,
            String turnId, String owner, String expectedHarnessBootId,
            String harnessBootId);

    public void markSubmissionAttempted(String tenantId, String sessionId,
            String turnId, String owner);

    public boolean withdrawSubmissionAttempted(String tenantId, String sessionId,
            String turnId, String owner);

    public boolean cancelUnadmittedTurn(String tenantId, String sessionId,
            String turnId, String owner);

    public void recordAdmission(String tenantId, String sessionId, String turnId,
            String owner, String eventEpoch, long lastEventId);

    /**
     * Records the admission and, unless the Turn is already cancelling, hands
     * its dispatch lease to {@code harnessOwner} in the same transaction.
     * Returns whether the Turn was handed off.
     */
    public boolean recordAdmissionHandOff(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch, long lastEventId,
            String harnessOwner, Duration leaseDuration);

    /**
     * Records the admission whose 202 the dispatcher never recorded, from a push by the Session writer the Turn
     * was submitted to, and hands that writer the lease. Returns false, writing nothing, unless the Turn is an
     * accepted, submitted Turn without a recorded epoch or a recovery block, its Session is bound to
     * {@code writerId}, and no dispatcher holds a live lease.
     */
    public boolean adoptIngestAdmission(String tenantId, String sessionId,
            String turnId, String promptId, String writerId, String eventEpoch,
            long lastEventId, Duration leaseDuration);

    /**
     * Hands a running or cancelling Turn's live dispatch lease to the pull holder {@code harnessOwner} at the
     * recorded event epoch so it can push the Turn's events.
     */
    public boolean recordStreamHandOff(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch, String harnessOwner,
            Duration leaseDuration);

    /** Cancelling Turns a pull holder holds whose cancel delivery is due; the holder keeps them. */
    public List<DispatchTarget> findPullHeldCancels(int limit);

    /** Claims one cancel delivery to a Harness-held Turn and defers the next one by {@code pace}. */
    public boolean paceHeldCancel(String tenantId, String sessionId, String turnId, Duration pace);

    public void recordRecoveryAdmission(String tenantId, String sessionId,
            String turnId, String owner, String expectedTurnEventEpoch,
            String expectedSessionEventEpoch, String eventEpoch,
            long lastEventId);

    /**
     * Clears non-terminal text from a continuation epoch that did not reach
     * a public terminal event, so the replacement stream is the only copy.
     * Text with a source id before {@code fromSourceId} belongs to replies the
     * Session saved. The replacement does not send those again, so it stays.
     */
    public void retractContinuationOutput(String tenantId, String sessionId,
            String turnId, String owner, String harnessBootId,
            String eventEpoch, long fromSourceId);

    /**
     * Retracts the published text of the in-flight message a restarted model
     * attempt replaces (#13319): deltas of the Turn in the live epoch with a
     * source id at or after {@code fromSourceId} are emptied, projections are
     * rebuilt, and a {@code stream.reconciled} event is appended. The Harness
     * cursor advances past {@code retractionSourceId} either way.
     */
    public void retractHarnessTurnOutput(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long fromSourceId, long retractionSourceId);

    public void retractHarnessTurnOutput(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long fromSourceId, long retractionSourceId, String sourceBootId,
            String sourceEventEpoch, Long throughSourceId);

    public default void retractHarnessTurnOutput(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long fromSourceId, long retractionSourceId, String sourceBootId,
            String sourceEventEpoch, Long throughSourceId, String messageId) {
        retractHarnessTurnOutput(tenantId, sessionId, turnId, owner, eventEpoch,
                fromSourceId, retractionSourceId, sourceBootId, sourceEventEpoch, throughSourceId);
    }

    public void recordHarnessEvents(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            List<HarnessEvent> events);

    /**
     * Whether the Turn of this prompt ended on a terminal event from the
     * Harness journal, which proves the Harness finished it. A Turn that
     * Java failed or cancelled itself answers false.
     */
    public boolean isHarnessSettledPrompt(String tenantId, String sessionId,
            String promptId);

    public void cancelBeforeAdmission(String tenantId, String sessionId,
            String turnId, String owner);

    public void failTurn(String tenantId, String sessionId, String turnId,
            String owner, String code, String message);

    public boolean failRecoveryBlockedTurn(String tenantId, String sessionId,
            String turnId, String owner, String message);

    /**
     * Merges sanitized Turn phase timings into {@code ma_turn.phase_timings_json} without
     * altering Turn status, optimistic version, digests, or journal state.
     */
    default void mergeTurnPhaseTimings(String tenantId, String sessionId,
            String turnId, TurnPhaseTimings timings) {
    }
}
