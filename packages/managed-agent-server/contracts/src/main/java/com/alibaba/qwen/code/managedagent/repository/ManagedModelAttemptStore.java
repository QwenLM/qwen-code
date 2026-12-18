package com.alibaba.qwen.code.managedagent.repository;

import com.fasterxml.jackson.databind.JsonNode;

import java.util.Collection;
import java.util.List;
import java.util.Map;

/** Read store for persisted per-request model attempt telemetry and Turn windows. */
public interface ManagedModelAttemptStore {
    record AttemptPage(List<JsonNode> items, boolean hasMore, boolean partial, Long lastTime, String lastKey) { }

    record RecentAttempts(List<JsonNode> items, boolean truncated) { }

    record TurnWindow(String turnId, long createdAt, Long completedAt, String modelId, String status) { }

    /**
     * Attempt records carry the Harness prompt identity ({@code ma_turn.prompt_id}) in their turn field, not the
     * public Turn id. {@code promptId} filters on that stored identity; callers translate at the boundary.
     */
    AttemptPage listAttempts(String tenantId, String sessionId, String promptId, String source,
            long upperSequence, Long beforeAt, String beforeExecutionId, int limit);

    RecentAttempts listRecentAttempts(String tenantId, String sessionId, long upperSequence, int limit);

    long countSessionTurns(String tenantId, String sessionId);

    List<TurnWindow> listSessionTurns(String tenantId, String sessionId, int limit);

    List<Long> listCompactionTimestamps(String tenantId, String sessionId, long upperSequence, int limit);

    /** Maps the given Harness prompt ids of this Session to their public Turn ids; unknown ids are absent. */
    Map<String, String> publicTurnIds(String tenantId, String sessionId, Collection<String> promptIds);

    /** The Harness prompt id of a public Turn of this Session, or {@code null} when there is no such Turn. */
    String promptIdOf(String tenantId, String sessionId, String turnId);
}
