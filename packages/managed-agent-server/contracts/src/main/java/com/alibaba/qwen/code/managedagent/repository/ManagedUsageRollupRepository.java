package com.alibaba.qwen.code.managedagent.repository;

import java.util.Collection;
import java.util.List;
import java.util.Set;

/**
 * Persistence contract for hourly pre-aggregated tenant and Workspace usage and
 * performance SLO rollup buckets.
 */
public interface ManagedUsageRollupRepository {
    long HOUR_MS = 3_600_000L;

    Set<String> VALID_SOURCE_KINDS = Set.of(
            "main", "side_query", "sub_session", "schedule");

    void upsertIncrement(RollupDelta delta);

    List<RollupRow> queryRange(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            long fromBucketHourMs,
            long toBucketHourMsExclusive,
            String sourceKindFilter,
            String modelKeyFilter);

    AsyncWorkloadSnapshot countAsyncWorkloads(
            String tenantId, String actorId, Collection<String> workspaceIds);

    default List<PhaseTimingSample> queryTurnPhaseSamples(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            long fromMs,
            long toMs,
            String sourceKindFilter) {
        return List.of();
    }

    record PhaseTimingSample(
            long occurredAtMs,
            Long runtimeProvisionMs,
            Long claimWaitMs) {
    }

    static long floorToHour(long timestampMs) {
        if (timestampMs < 0) {
            throw new IllegalArgumentException(
                    "timestampMs must be non-negative: " + timestampMs);
        }
        return Math.floorDiv(timestampMs, HOUR_MS) * HOUR_MS;
    }

    record RollupDelta(
            String tenantId,
            long bucketHourMs,
            String workspaceId,
            String ownerActorKey,
            String sourceKind,
            String modelKey,
            String modelDisplayName,
            long requestsTotal,
            long requestsSuccess,
            long requestsError,
            long promptTokens,
            long outputTokens,
            long cachedTokens,
            long cacheKnownPromptTokens,
            long cacheKnownRequests,
            long totalTtftMs,
            long ttftCount,
            long totalGenerationMs,
            long generationCount,
            long throughputOutputTokens,
            long throughputTtftMs,
            long throughputGenerationMs,
            long backoffRetries,
            long failures429,
            long failures5xx,
            long failuresTimeout,
            long failuresOther,
            long runtimeProvisionMsSum,
            long runtimeProvisionCount,
            long claimWaitMsSum,
            long claimWaitCount,
            long recordedAtMs) {
    }

    record RollupRow(
            long bucketHourMs,
            String workspaceId,
            String sourceKind,
            String modelKey,
            String modelDisplayName,
            long requestsTotal,
            long requestsSuccess,
            long requestsError,
            long promptTokens,
            long outputTokens,
            long cachedTokens,
            long cacheKnownPromptTokens,
            long cacheKnownRequests,
            long totalTtftMs,
            long ttftCount,
            long totalGenerationMs,
            long generationCount,
            long throughputOutputTokens,
            long throughputTtftMs,
            long throughputGenerationMs,
            long backoffRetries,
            long failures429,
            long failures5xx,
            long failuresTimeout,
            long failuresOther,
            long runtimeProvisionMsSum,
            long runtimeProvisionCount,
            long claimWaitMsSum,
            long claimWaitCount) {
    }

    record AsyncWorkloadSnapshot(
            long activeSideQueries,
            long activeWorktrees,
            long activeOutputCaptures) {
        public static final AsyncWorkloadSnapshot EMPTY =
                new AsyncWorkloadSnapshot(0L, 0L, 0L);
    }
}
