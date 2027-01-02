package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.List;
import java.util.function.Supplier;

/**
 * The ledger of cross-Workspace delegations (#22906) and the facts about the
 * delegating Session that decide one. A delegation has at most one ledger row.
 * The transaction that creates the target Session, or admits a Turn to an
 * existing one, writes it as its last insert; a refusal or an early stop
 * writes one without a target instead, and whichever commits first wins.
 */
public interface SessionDelegationStore {
    /** The failure code of a delegation that was stopped before its target existed. */
    String STOP_REQUESTED = "stop_requested";
    /** The code of a dispatch that found its delegation already recorded. */
    String ALREADY_RECORDED = "delegation_already_recorded";

    record Row(String tenantId, String sessionId, String childRunId,
            String actorId, String targetSessionId, String targetTurnId,
            String state, String failureCode, String message, int attempts,
            long claimGeneration) {
        public boolean hasTarget() {
            return targetSessionId != null;
        }
    }

    /**
     * One delegation the relay owes a step. {@code recorded} says whether it
     * has a ledger row; {@code createdAt} and {@code id} are its place in the list.
     */
    record Pending(String tenantId, String sessionId, String childRunId,
            boolean recorded, long createdAt, long id, long ageMillis) {
    }

    /** What decides whether a Session may delegate. */
    record Source(String status, String workspaceId, String toolProfile,
            boolean ownerOnly, boolean child, boolean delegated,
            String ownerId) {
        public boolean mayDelegate() {
            return "ACTIVE".equals(status) && workspaceId != null && WorkspaceToolProfiles.isPublicShell(toolProfile)
                    && !ownerOnly && !child && !delegated;
        }
    }

    record TargetTurn(String status, Long completedAt) {
        /** Whether the Turn is over; one that waits for its recovery is not. */
        public boolean ended() {
            return "COMPLETED".equals(status) || "FAILED".equals(status) || "CANCELLED".equals(status);
        }

        public boolean cancelling() {
            return "CANCELLING".equals(status);
        }
    }

    record FrozenStack(String actorId, List<String> others, String sourcePromptId,
            DelegationOrigin.LocalStack stack) {
        public FrozenStack {
            others = List.copyOf(others);
        }
    }

    Row find(String tenantId, String sessionId, String childRunId);

    default FrozenStack findLocalStack(String tenantId, String sessionId, String childRunId) {
        return null;
    }

    default boolean ownsLocalTarget(String tenant, String session, String target, ContextBinding project) {
        return false;
    }

    default ContextBinding localProject(String tenantId, String sessionId) { return null; }

    /**
     * Runs {@code admission}, which admits a Turn to an existing Session, and
     * records that Turn as the delegation's target in the same transaction. A
     * delegation that already has an answer takes the Turn back.
     */
    Admission admitTurn(String tenantId, DelegationOrigin origin,
            String actorId, Supplier<Admission> admission);

    /** Records a delegation that never got a target. False when it already has a row. */
    boolean recordWithoutTarget(String tenantId, String sessionId,
            String childRunId, String failureCode, String message);

    /** The delegations with a target that {@code worker} may work on now, oldest first. */
    List<Pending> findRunning(String worker, int limit);

    /**
     * The delegations without a target that {@code worker} may work on now,
     * oldest first: those behind {@code after}, or from the first one on when
     * it is null. One that waits for a busy Session stays in this list.
     */
    List<Pending> findUnstarted(String worker, int limit, Pending after);

    /** The delegations of one Session whose record has not ended. */
    List<String> findLive(String tenantId, String sessionId);

    /** Claims a due row, or returns null while it is settled, parked or held by another worker. */
    Row claim(String tenantId, String sessionId, String childRunId,
            String worker, long leaseMillis);

    boolean renew(Row row, String worker, long leaseMillis);

    void markDelivering(Row row, String worker);

    /** Looks again after a wait that is not a failure. */
    void park(Row row, String worker, long delayMillis);

    void defer(Row row, String worker, long delayMillis);

    /** Ends the row as {@code done}, {@code orphaned} or {@code unknown}. */
    void finish(Row row, String worker, String state);

    /** The delegating Session, or null when there is no such public Session. */
    Source source(String tenantId, String sessionId);

    /**
     * The people whose words started or steered the Turn of one prompt,
     * submitter first, or an empty list when any of them is unknown.
     */
    List<String> actors(String tenantId, String sessionId, String promptId);

    /** Whether a delegation started the Turn of one prompt in an existing Session. */
    boolean isDelegatedTurn(String tenantId, String sessionId, String promptId);

    TargetTurn targetTurn(String tenantId, String sessionId, String turnId);

    /** Whether a Turn waits for someone to answer an Action. */
    boolean awaitsAnswer(String tenantId, String sessionId, String turnId);
}
