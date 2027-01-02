package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionOptions;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.CommandRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationCommand;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.Function;
import java.util.function.Supplier;

/**
 * Session, Turn and command admission: creation, idempotent replay,
 * mutations and synchronous rename settlement.
 */
public interface SessionAdmissionStore {
    /** The database selected the unbound Session creation transaction as a deadlock victim. */
    final class CreationDeadlockException extends RuntimeException {
        public CreationDeadlockException(Throwable cause) {
            super("Session creation transaction was selected as a deadlock victim.", cause);
        }
    }

    public default Admission insertSessionCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String agentId,
            String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest) {
        return insertSessionCommand(tenantId, null, operation,
                idempotencyKey, requestDigest, agentId, requestedRevision,
                title, input, payloadDigest);
    }

    public Admission insertSessionCommand(String tenantId, String actorId,
            String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest);

    public default Admission insertSessionCommand(String tenantId, String actorId,
            String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest,
            SessionModelConfig modelConfig) {
        if (modelConfig != null) {
            throw new UnsupportedOperationException("Session model configuration is unavailable");
        }
        return insertSessionCommand(tenantId, actorId, operation, idempotencyKey,
                requestDigest, agentId, requestedRevision, title, input, payloadDigest);
    }

    public default Admission insertSessionCommand(String tenantId, String actorId,
            String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest,
            SessionModelConfig modelConfig, String memoryStoreId) {
        if (memoryStoreId != null) {
            throw new UnsupportedOperationException("Session memory is unavailable");
        }
        return insertSessionCommand(tenantId, actorId, operation, idempotencyKey,
                requestDigest, agentId, requestedRevision, title, input, payloadDigest, modelConfig);
    }

    public default Admission insertSessionCommand(String tenantId, String actorId,
            String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest,
            SessionModelConfig modelConfig, String memoryStoreId,
            boolean askUserQuestionEnabled, String hostInstructions, List<String> disabledSkills) {
        if (!askUserQuestionEnabled) {
            throw new UnsupportedOperationException("Per-Session ask_user_question control is unavailable");
        }
        if (hostInstructions != null) {
            throw new UnsupportedOperationException("Host instructions are unavailable");
        }
        if (disabledSkills != null) {
            throw new UnsupportedOperationException("Disabling Skills is unavailable");
        }
        return insertSessionCommand(tenantId, actorId, operation, idempotencyKey,
                requestDigest, agentId, requestedRevision, title, input, payloadDigest, modelConfig, memoryStoreId);
    }

    /**
     * H4b: creates a child Session under its parent's exact binding,
     * stamping the lineage in the same transaction. The idempotency key
     * derives from the parent's committed launch, so a replay returns the
     * original admission and never mints a second Session. The caller is
     * the control plane (the relay), so this path deliberately skips the
     * public actor/workspace checks — the parent's row carries them.
     */
    public default StoreModels.Admission insertChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage) {
        throw new UnsupportedOperationException("Child Session creation is unavailable");
    }

    public default StoreModels.Admission insertPublicChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey, String requestDigest,
            String title, List<Map<String, Object>> input, String payloadDigest,
            StoreModels.SessionLineage lineage, JsonNode snapshot) {
        throw new UnsupportedOperationException("Public child Session creation is unavailable");
    }

    /**
     * The isolation slice (#13753 I1): the same creation, bound to the
     * child run's ready child Workspace. The child's row takes the
     * Workspace's directory instead of the parent's; the creating
     * transaction locks the Workspace row and refuses unless it is ready,
     * unfinished, prepared from the parent's current Workspace and storage,
     * and names {@code childCwdRelative}.
     */
    public default StoreModels.Admission insertChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage,
            String childCwdRelative) {
        throw new UnsupportedOperationException("Child Session creation is unavailable");
    }

    /**
     * The child directory a child run's Workspace recorded, or null before
     * its layout was recorded. Readiness is the creating transaction's to
     * check, so a replay still answers once the Workspace moved on.
     */
    public default String findChildWorkspaceCwd(String tenantId,
            String parentSessionId, String childRunId) {
        return null;
    }

    /** The replay of {@link #insertChildSessionCommand}: same key and
     * digest answers the original admission; either mismatch conflicts. */
    public default StoreModels.Admission replayChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest) {
        throw new UnsupportedOperationException("Child Session creation is unavailable");
    }

    /** A child Session's persisted lineage, or null for a root Session. */
    public default StoreModels.SessionLineage findChildLineage(String tenantId,
            String sessionId) {
        return null;
    }

    /** Persisted child lineages of the given Sessions, keyed by session ID; root Sessions are omitted. */
    public default Map<String, StoreModels.SessionLineage> findChildLineages(
            String tenantId, List<String> sessionIds) {
        Map<String, StoreModels.SessionLineage> lineages = new HashMap<>();
        for (String sessionId : sessionIds) {
            StoreModels.SessionLineage lineage = findChildLineage(tenantId, sessionId);
            if (lineage != null) {
                lineages.put(sessionId, lineage);
            }
        }
        return lineages;
    }

    /**
     * Creates a Workspace-bound Session from one named command. The
     * default fails closed: an implementation that has not opted into
     * workspace creation refuses it wholesale rather than silently
     * accepting a capability it cannot honor.
     */
    public default Admission insertWorkspaceSessionCommand(SessionCreationCommand command) {
        throw new UnsupportedOperationException("Workspace session creation is unavailable");
    }

    public default List<DelegationOrigin.LocalReceipt> resolveLocalDeliveries(String tenantId,
            String parentSessionId, String workspaceId, List<String> referencedSessionIds,
            ChildResultRelayStore records) {
        throw new UnsupportedOperationException("Local delivery lookup is unavailable");
    }

    public Optional<Admission> findWorkspaceCreateReplay(String tenantId,
            String actorId, String idempotencyKey, String requestDigest);

    public default WebShellSessionOptions workspaceSessionOptions(
            String tenantId, String agentId) {
        throw new UnsupportedOperationException("Approval mode selection is unavailable");
    }

    public Admission replayWorkspaceSessionCommand(String tenantId, String actorId,
            String idempotencyKey, String requestDigest);

    public Admission insertTurnCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            List<Map<String, Object>> input, String payloadDigest);

    /**
     * The actor-carrying variant records the caller on the command receipt,
     * so the receipt's replay answers the actor who recorded it — an
     * OPERATOR's own retry of his own key — and not only the creator. The
     * default drops the actor for implementations that cannot record it.
     */
    public default Admission insertTurnCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            List<Map<String, Object>> input, String payloadDigest,
            String actorId) {
        return insertTurnCommand(tenantId, operation, idempotencyKey,
                requestDigest, sessionId, input, payloadDigest);
    }

    /** Run the admission callback after taking the tenant throttle lock, before locking any Session. */
    public default Admission insertTurnCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            List<Map<String, Object>> input, String payloadDigest,
            String actorId, TurnOverrides overrides, Function<Supplier<Admission>, Admission> admit) {
        if (!TurnOverrides.NONE.equals(overrides)) {
            throw new UnsupportedOperationException("Turn overrides are unavailable");
        }
        return admit.apply(() -> insertTurnCommand(tenantId, operation, idempotencyKey,
                requestDigest, sessionId, input, payloadDigest, actorId));
    }

    public Admission insertCancelCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId);

    /** The actor-carrying twin of {@link #insertTurnCommand}. */
    public default Admission insertCancelCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId, String actorId) {
        return insertCancelCommand(tenantId, operation, idempotencyKey,
                requestDigest, sessionId, turnId);
    }

    public SessionMutationCommand beginSessionMutation(String tenantId,
            String operation, String idempotencyKey, String requestDigest,
            String sessionId, SessionMutationKind kind);

    /** The actor-carrying twin of {@link #insertTurnCommand}. */
    public default SessionMutationCommand beginSessionMutation(String tenantId,
            String operation, String idempotencyKey, String requestDigest,
            String sessionId, SessionMutationKind kind, String actorId) {
        return beginSessionMutation(tenantId, operation, idempotencyKey,
                requestDigest, sessionId, kind);
    }

    /**
     * Synchronous rename settlement: the SQL row is the public display
     * authority. No delivery row, claim or lease is created; the returned
     * revision orders the caller's best-effort journal notification.
     */
    public StoreModels.SyncRename settleRenameSync(String tenantId, String idempotencyKey,
            String requestDigest, String sessionId, String title, String actorId);

    public SessionRecord completeSessionMutation(String tenantId, String operation,
            String idempotencyKey, String sessionId,
            SessionMutationKind kind, String title, String harnessBootId);

    /**
     * Retires the command row of a Session mutation the Harness refused
     * before completion, so the refusal does not leave the Session's
     * later lifecycle changes blocked by a {@code PENDING} row nothing
     * completes. The receipt and digest survive for same-content retries
     * and concurrent completion; completed outcomes remain replayable.
     */
    public void abandonSessionMutation(String tenantId, String operation,
            String idempotencyKey, String sessionId);

    public Admission replayCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest);

    public Optional<CommandRecord> findCommand(String tenantId, String operation,
            String idempotencyKey);
}
