package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellLifecycleOperation;
import com.alibaba.qwen.code.managedagent.model.SessionPrincipal;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ExternalChildModelGrant;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;

import java.util.List;
import java.util.Map;
import java.util.Optional;

/**
 * Session and Turn reads: pages, summaries, worktree descriptors and
 * lifecycle-operation views.
 */
public interface SessionQueryStore {
    String EXTERNAL_PACKAGE_SESSION_CREATION = "CREATE_EXTERNAL_PACKAGE_AGENT_SESSION";

    /** Whether the creation receipt pinned the external process-package child protocol. */
    default boolean hasExternalPackageChildAdmission(String tenantId, String sessionId) {
        return false;
    }

    /** An admitted root returns empty. An admitted child returns exactly its pinned package's server names. */
    default Optional<List<String>> externalPackageChildMcpServers(SessionRecord session, RuntimeBindingRecord binding,
            List<Map<String, Object>> packages) {
        throw new UnsupportedOperationException("The external child package launch is unavailable");
    }

    default Optional<ExternalChildModelGrant> findExternalChildModelGrant(SessionPrincipal principal,
            SessionRecord root, String rootTurnId, String childSessionId) {
        return Optional.empty();
    }

    default Optional<SessionRecord> findSession(String tenantId, String sessionId) {
        return findSessionById(sessionId).filter(session -> tenantId.equals(session.tenantId()));
    }

    public default SessionWorktreeStore.Descriptor findSessionWorktree(
            String tenantId, String sessionId) {
        return null;
    }

    public default Map<String, SessionWorktreeStore.Descriptor> findSessionWorktrees(
            String tenantId, List<String> sessionIds) {
        return Map.of();
    }

    public Optional<SessionRecord> findSessionById(String sessionId);

    public SessionPage listSessions(String tenantId, String actorId,
            Long beforeCreatedAt,
            String beforeSessionId, int limit);

    public SessionPage listSessions(String tenantId, String actorId, Long beforeCreatedAt,
            String beforeSessionId, int limit, String archiveState);

    public SessionPage listSessions(String tenantId, String actorId, Long beforeCreatedAt,
            String beforeSessionId, int limit, String archiveState, String titleQuery);

    /**
     * A page whose ownership filter runs before the cursor and limit. Bound
     * Sessions retain Workspace grants; unbound Sessions require an exact
     * principal match, while genuine legacy rows that never wrote an
     * ownership row list tenant-wide (anonymous callers included).
     */
    public default SessionPage listSessions(String tenantId,
            SessionPrincipal principal, Long beforeCreatedAt,
            String beforeSessionId, int limit, String archiveState,
            String titleQuery) {
        throw new UnsupportedOperationException(
                "Ownership-filtered Session pages are unavailable");
    }

    public Map<String, WebShellLifecycleOperation> findLatestLifecycleOperations(String tenantId, List<String> sessionIds);

    public Optional<TurnRecord> findTurn(String tenantId, String sessionId,
            String turnId);

    /** The active Turn of each given Session, in one round trip. */
    public Map<String, TurnSummary> findActiveTurns(String tenantId,
            List<String> sessionIds);

    /** The latest Turn of each given Session, in one round trip. */
    public Map<String, TurnSummary> findLatestTurns(String tenantId,
            List<String> sessionIds);

    /**
     * A page of a Session's Turns, newest first: by creation time, then by
     * Turn ID, both descending. A position excludes the Turn it names and
     * every newer one.
     */
    public TurnPage listTurns(String tenantId, String sessionId,
            Long beforeCreatedAt, String beforeTurnId, int limit);

    public Optional<TurnSummary> findTurnSummary(String tenantId, String sessionId,
            String turnId);

    public SessionRecord requireSession(String tenantId, String sessionId);

    public Optional<String> findLastVisibleStatusBeforeDelete(String tenantId,
            String sessionId);
}
