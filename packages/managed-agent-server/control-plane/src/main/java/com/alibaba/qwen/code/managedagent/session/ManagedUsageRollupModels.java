package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository.AsyncWorkloadSnapshot;

import java.util.List;

/**
 * Input, query, and wire-safe response models for Surface A hourly usage rollup
 * and tenant performance SLO endpoints.
 */
public final class ManagedUsageRollupModels {
    private ManagedUsageRollupModels() {
    }

    public record RollupRecordInput(
            String tenantId,
            String workspaceId,
            String sourceKind,
            String modelKey,
            String modelDisplayName,
            long occurredAtMs,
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

    public record UsageQuery(
            String workspaceId,
            String range,
            Long fromMs,
            Long toMs,
            Integer utcOffsetMinutes,
            String sourceKind,
            String modelKey,
            Integer heatmapDays) {
        public UsageQuery(
                String workspaceId,
                String range,
                Long fromMs,
                Long toMs,
                Integer utcOffsetMinutes,
                String sourceKind,
                String modelKey) {
            this(workspaceId, range, fromMs, toMs, utcOffsetMinutes, sourceKind, modelKey, null);
        }

        public static final UsageQuery EMPTY =
                new UsageQuery(null, null, null, null, null, null, null, null);
    }

    public record PerformanceQuery(
            String workspaceId,
            String range,
            Long fromMs,
            Long toMs,
            Integer utcOffsetMinutes,
            String sourceKind,
            String modelKey) {
        public static final PerformanceQuery EMPTY =
                new PerformanceQuery(null, null, null, null, null, null, null);
    }

    public record UsageTotals(
            long requestsTotal,
            long requestsSuccess,
            long requestsError,
            long promptTokens,
            long outputTokens,
            long totalTokens,
            long cachedTokens,
            long cacheKnownPromptTokens,
            long unknownCachePromptTokens,
            long cacheKnownRequests,
            boolean cacheHitUnknown,
            Double cacheHitRate) {
    }

    public record ModelUsageEntry(
            String modelKey,
            String modelDisplayName,
            long requestsTotal,
            long requestsSuccess,
            long requestsError,
            long promptTokens,
            long outputTokens,
            long totalTokens,
            long cachedTokens,
            long cacheKnownPromptTokens,
            long unknownCachePromptTokens,
            long cacheKnownRequests,
            boolean cacheHitUnknown,
            Double cacheHitRate,
            double tokenShare) {
    }

    public record SourceUsageEntry(
            String sourceKind,
            long requestsTotal,
            long requestsSuccess,
            long requestsError,
            long promptTokens,
            long outputTokens,
            long totalTokens,
            long cachedTokens,
            long cacheKnownPromptTokens,
            long unknownCachePromptTokens,
            long cacheKnownRequests,
            boolean cacheHitUnknown,
            Double cacheHitRate) {
    }

    public record WorkspaceUsageEntry(
            String workspaceId,
            String displayName,
            long requestsTotal,
            long requestsSuccess,
            long requestsError,
            long promptTokens,
            long outputTokens,
            long totalTokens,
            long cachedTokens,
            long cacheKnownPromptTokens,
            long unknownCachePromptTokens,
            long cacheKnownRequests,
            boolean cacheHitUnknown,
            Double cacheHitRate) {
    }

    public record HourlyUsagePoint(
            long bucketHourMs,
            long requestsTotal,
            long requestsError,
            long promptTokens,
            long outputTokens,
            long totalTokens,
            long cachedTokens,
            long cacheKnownPromptTokens,
            long unknownCachePromptTokens,
            long cacheKnownRequests,
            boolean cacheHitUnknown,
            Double cacheHitRate) {
    }

    public record DailyUsagePoint(
            String date,
            long requestsTotal,
            long requestsError,
            long promptTokens,
            long outputTokens,
            long totalTokens,
            long cachedTokens,
            long cacheKnownPromptTokens,
            long unknownCachePromptTokens,
            long cacheKnownRequests,
            boolean cacheHitUnknown,
            Double cacheHitRate) {
    }

    public record UsageQueryResult(
            String schemaVersion,
            String range,
            long fromMs,
            long toMs,
            int utcOffsetMinutes,
            String workspaceScope,
            int authorizedWorkspaceCount,
            UsageTotals totals,
            List<ModelUsageEntry> models,
            List<SourceUsageEntry> bySource,
            List<WorkspaceUsageEntry> byWorkspace,
            List<HourlyUsagePoint> hourlySeries,
            List<DailyUsagePoint> dailySeries,
            List<DailyUsagePoint> heatmap) {
    }

    public record PerformanceSummary(
            long requestsTotal,
            long requestsSuccess,
            long requestsError,
            Double avgTtftMs,
            Double avgGenerationMs,
            Double effectiveOutputTokensPerSec,
            Double errorRate,
            Double retryRate,
            long backoffRetries,
            boolean cacheHitUnknown,
            Double cacheHitRate) {
    }

    public record FailureBreakdown(
            long rateLimit429,
            long provider5xx,
            long timeout,
            long other,
            long backoffRetries) {
    }

    public record QueueAndProvisionMetrics(
            Double avgRuntimeProvisionMs,
            long runtimeProvisionSamples,
            Double avgClaimWaitMs,
            long claimWaitSamples) {
    }

    public record ModelPerformanceEntry(
            String modelKey,
            String modelDisplayName,
            long requestsTotal,
            long requestsSuccess,
            long requestsError,
            Double avgTtftMs,
            Double avgGenerationMs,
            Double effectiveOutputTokensPerSec,
            Double errorRate,
            Double retryRate,
            long backoffRetries,
            FailureBreakdown failures,
            boolean cacheHitUnknown,
            Double cacheHitRate) {
    }

    public record HourlyPerformancePoint(
            long bucketHourMs,
            long requestsTotal,
            long requestsError,
            Double avgTtftMs,
            Double avgGenerationMs,
            Double effectiveOutputTokensPerSec,
            Double errorRate,
            Double retryRate,
            long backoffRetries,
            Double avgRuntimeProvisionMs,
            Double avgClaimWaitMs) {
    }

    public record PerformanceQueryResult(
            String schemaVersion,
            String range,
            long fromMs,
            long toMs,
            int utcOffsetMinutes,
            String workspaceScope,
            int authorizedWorkspaceCount,
            PerformanceSummary summary,
            FailureBreakdown failures,
            QueueAndProvisionMetrics queueAndProvision,
            AsyncWorkloadSnapshot asyncWorkloads,
            List<ModelPerformanceEntry> models,
            List<HourlyPerformancePoint> hourlySeries) {
    }
}
