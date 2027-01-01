package com.alibaba.qwen.code.managedagent.repository;

import com.fasterxml.jackson.databind.JsonNode;

import java.util.List;

/** Read-only query boundary for cross-session Managed model health projections. */
public interface ManagedModelHealthStore {
    /**
     * Reads recent {@code hosted_session_statistics} projections from sessions visible to
     * {@code actorId} inside {@code tenantId}, optionally narrowed to a single {@code workspaceId}.
     */
    List<SessionStatisticsProjection> findRecentVisibleStatistics(
            String tenantId,
            String actorId,
            String workspaceId,
            int limit);

    record SessionStatisticsProjection(
            String sessionId,
            String workspaceId,
            Long settledAt,
            String resourceKind,
            JsonNode statistics) {
    }
}
