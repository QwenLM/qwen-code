package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnosticsPage;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellLifecycleOperation;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionSearchResult;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ChildTaskDetails;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;

import java.util.Collection;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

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

    /** Sessions whose creation receipt pinned the external process-package child protocol. */
    default Set<String> externalPackageChildAdmissions(String tenantId, List<String> sessionIds) {
        Set<String> admitted = new HashSet<>();
        for (String sessionId : sessionIds) {
            if (hasExternalPackageChildAdmission(tenantId, sessionId)) {
                admitted.add(sessionId);
            }
        }
        return Set.copyOf(admitted);
    }

    /** An admitted root returns empty. An admitted child returns exactly its pinned package's server names. */
    default Optional<List<String>> externalPackageChildMcpServers(SessionRecord session, RuntimeBindingRecord binding,
            List<Map<String, Object>> packages) {
        throw new UnsupportedOperationException("The external child package launch is unavailable");
    }

    default String taskDeliverySha(String tenant, String actor, String parent, TaskRow task,
            ChildTaskDetails child, ManagedExtensionRecordStore records) {
        return null;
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

    /** The working directory with a managed worktree mapped to the repository directory that it copies. */
    public String projectRelative(String tenantId, String cwdRelative);

    public Optional<SessionRecord> findSessionById(String sessionId);

    public SessionPage listSessions(String tenantId, String actorId,
            Long beforeCreatedAt,
            String beforeSessionId, int limit);

    public SessionPage listSessions(String tenantId, String actorId, Long beforeCreatedAt,
            String beforeSessionId, int limit, String archiveState);

    public SessionPage listSessions(String tenantId, String actorId, Long beforeCreatedAt,
            String beforeSessionId, int limit, String archiveState, String titleQuery);

    public default SessionSearchResult searchSessions(String tenantId, String actorId,
            String query, String archiveState, String workspaceId,
            boolean unassignedOnly, int limit) {
        throw new UnsupportedOperationException("Session search is unavailable");
    }

    public Map<String, WebShellLifecycleOperation> findLatestLifecycleOperations(String tenantId, List<String> sessionIds);

    public Optional<TurnRecord> findTurn(String tenantId, String sessionId,
            String turnId);

    /**
     * Reads sanitized phase timings and optional validated W3C {@code traceId} (never
     * {@code tracestate} or {@code spanId}) for one Turn.
     */
    default Optional<TurnPhaseDiagnostics> findTurnPhaseDiagnostics(
            String tenantId, String sessionId, String turnId) {
        return Optional.empty();
    }

    /**
     * Lists sanitized phase timings and optional validated W3C {@code traceId} for Turns
     * belonging to a Session ordered by {@code gmt_create ASC, turn_id ASC}.
     */
    default List<TurnPhaseDiagnostics> listTurnPhaseDiagnostics(
            String tenantId, String sessionId) {
        return List.of();
    }

    /**
     * Keyset-paginates sanitized Turn phase diagnostics ordered by {@code gmt_create ASC, turn_id ASC}.
     * When {@code afterTurnId} is non-null, returns {@link Optional#empty()} if that anchor Turn
     * does not exist in the Session; otherwise returns the page immediately following it.
     */
    default Optional<TurnPhaseDiagnosticsPage> listTurnPhaseDiagnosticsPage(
            String tenantId, String sessionId, String afterTurnId, int limit) {
        if (limit < 1) {
            return Optional.of(new TurnPhaseDiagnosticsPage(List.of(), false));
        }
        if (tenantId == null || tenantId.isBlank() || sessionId == null || sessionId.isBlank()) {
            return afterTurnId == null
                    ? Optional.of(new TurnPhaseDiagnosticsPage(List.of(), false))
                    : Optional.empty();
        }
        List<TurnPhaseDiagnostics> all = listTurnPhaseDiagnostics(tenantId, sessionId);
        int start = 0;
        if (afterTurnId != null) {
            int found = -1;
            for (int i = 0; i < all.size(); i++) {
                if (afterTurnId.equals(all.get(i).turnId())) {
                    found = i;
                    break;
                }
            }
            if (found < 0) {
                return Optional.empty();
            }
            start = found + 1;
        }
        if (start >= all.size()) {
            return Optional.of(new TurnPhaseDiagnosticsPage(List.of(), false));
        }
        int end = start + Math.min(limit, all.size() - start);
        List<TurnPhaseDiagnostics> slice = List.copyOf(all.subList(start, end));
        return Optional.of(new TurnPhaseDiagnosticsPage(slice, end < all.size()));
    }

    /**
     * Reads sanitized phase timings and optional validated W3C {@code traceId} for Turns
     * in a Session matching the requested {@code turnIds}, ordered by
     * {@code gmt_create ASC, turn_id ASC}.
     */
    default List<TurnPhaseDiagnostics> findTurnPhaseDiagnosticsByTurnIds(
            String tenantId, String sessionId, Collection<String> turnIds) {
        if (turnIds == null || turnIds.isEmpty()) {
            return List.of();
        }
        Set<String> requested = new HashSet<>();
        for (String turnId : turnIds) {
            if (turnId != null && !turnId.isBlank()) {
                requested.add(turnId);
            }
        }
        if (requested.isEmpty()) {
            return List.of();
        }
        return listTurnPhaseDiagnostics(tenantId, sessionId).stream()
                .filter(entry -> requested.contains(entry.turnId()))
                .toList();
    }

    /**
     * Reads sanitized phase timings and optional validated W3C {@code traceId} for Turns
     * in a Session matching the requested {@code promptId} values.
     */
    default List<TurnPhaseDiagnostics> findTurnPhaseDiagnosticsByPromptIds(
            String tenantId, String sessionId, Collection<String> promptIds) {
        return List.of();
    }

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
