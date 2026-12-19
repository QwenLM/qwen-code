package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ManagedModelHealthModels.ModelHealthSnapshot;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelHealthStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelHealthStore.SessionStatisticsProjection;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;

import java.time.Clock;
import java.util.List;
import java.util.Objects;

/**
 * Control-plane service enforcing tenant, actor, and optional workspace visibility
 * before aggregating cross-session model health metrics.
 */
public class ManagedModelHealthService {
    public static final int MAX_SESSIONS_SCANNED = 64;
    private static final int MAX_WORKSPACE_ID_LENGTH = 512;

    private final ManagedModelHealthStore store;
    private final ManagedWorkspaceRegistry workspaces;
    private final Clock clock;

    public ManagedModelHealthService(
            ManagedModelHealthStore store,
            ManagedWorkspaceRegistry workspaces) {
        this(store, workspaces, Clock.systemUTC());
    }

    public ManagedModelHealthService(
            ManagedModelHealthStore store,
            ManagedWorkspaceRegistry workspaces,
            Clock clock) {
        this.store = Objects.requireNonNull(store, "store");
        this.workspaces = Objects.requireNonNull(workspaces, "workspaces");
        this.clock = Objects.requireNonNull(clock, "clock");
    }

    public ModelHealthSnapshot query(String tenantId, String actorId, String workspaceId) {
        String normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
        if (normalizedWorkspaceId != null) {
            if (workspaces.findReadable(tenantId, actorId, normalizedWorkspaceId) == null) {
                throw new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
            }
        }
        List<SessionStatisticsProjection> projections = store.findRecentVisibleStatistics(
                tenantId,
                actorId,
                normalizedWorkspaceId,
                MAX_SESSIONS_SCANNED);
        return ManagedModelHealthAggregator.aggregate(projections, clock.millis());
    }

    private static String normalizeWorkspaceId(String workspaceId) {
        if (workspaceId == null) {
            return null;
        }
        String trimmed = workspaceId.trim();
        if (trimmed.isEmpty() || trimmed.length() > MAX_WORKSPACE_ID_LENGTH
                || trimmed.chars().anyMatch(Character::isISOControl)) {
            throw new ManagedAgentException(400, "invalid_request", "workspaceId is invalid.");
        }
        return trimmed;
    }
}
