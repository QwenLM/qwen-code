package com.alibaba.qwen.code.managedagent.repository;

import com.fasterxml.jackson.databind.JsonNode;

import java.util.List;

/** Read store for persisted per-request model attempt telemetry and Turn windows. */
public interface ManagedModelAttemptStore {
    record AttemptPage(List<JsonNode> items, boolean hasMore, boolean partial, Long lastTime, String lastKey) { }

    record RecentAttempts(List<JsonNode> items, boolean truncated) { }

    record TurnWindow(String turnId, long createdAt, Long completedAt, String modelId, String status) { }

    AttemptPage listAttempts(String tenantId, String sessionId, String turnId, String source,
            long upperSequence, Long beforeAt, String beforeExecutionId, int limit);

    RecentAttempts listRecentAttempts(String tenantId, String sessionId, long upperSequence, int limit);

    long countSessionTurns(String tenantId, String sessionId);

    List<TurnWindow> listSessionTurns(String tenantId, String sessionId, int limit);

    List<Long> listCompactionTimestamps(String tenantId, String sessionId, long upperSequence, int limit);
}
