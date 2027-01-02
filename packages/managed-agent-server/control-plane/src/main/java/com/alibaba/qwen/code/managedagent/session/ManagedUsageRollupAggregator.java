package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository.AsyncWorkloadSnapshot;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository.PhaseTimingSample;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository.RollupRow;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.DailyUsagePoint;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.FailureBreakdown;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.HourlyPerformancePoint;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.HourlyUsagePoint;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.ModelPerformanceEntry;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.ModelUsageEntry;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.PerformanceQueryResult;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.PerformanceSummary;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.QueueAndProvisionMetrics;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.SourceUsageEntry;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.UsageQueryResult;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.UsageTotals;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.WorkspaceUsageEntry;

import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Pure aggregation projections for hourly usage ledger and tenant performance
 * SLO responses, upholding S4 cache-honesty and effective output-speed rules.
 */
final class ManagedUsageRollupAggregator {
    private static final DateTimeFormatter ISO_DAY = DateTimeFormatter.ISO_LOCAL_DATE;

    private ManagedUsageRollupAggregator() {
    }

    static UsageQueryResult buildUsageResult(
            String schemaVersion,
            String rangeLabel,
            long fromMs,
            long toMs,
            int utcOffsetMinutes,
            String workspaceScope,
            int authorizedWorkspaceCount,
            Map<String, String> workspaceDisplayNames,
            List<RollupRow> rows,
            List<DailyUsagePoint> heatmap) {
        Accumulator totalAcc = new Accumulator();
        Map<String, ModelAccumulator> byModel = new LinkedHashMap<>();
        Map<String, Accumulator> bySource = new LinkedHashMap<>();
        Map<String, Accumulator> byWorkspace = new LinkedHashMap<>();
        Map<Long, Accumulator> byHour = new LinkedHashMap<>();
        Map<String, Accumulator> byDay = new LinkedHashMap<>();

        ZoneOffset offset = ZoneOffset.ofTotalSeconds(utcOffsetMinutes * 60);
        for (RollupRow row : rows) {
            totalAcc.add(row);
            byModel.computeIfAbsent(row.modelKey(), ignored -> new ModelAccumulator(row.modelKey()))
                    .add(row);
            bySource.computeIfAbsent(row.sourceKind(), ignored -> new Accumulator()).add(row);
            byWorkspace.computeIfAbsent(row.workspaceId(), ignored -> new Accumulator()).add(row);
            byHour.computeIfAbsent(row.bucketHourMs(), ignored -> new Accumulator()).add(row);
            String localDay = localDayKey(row.bucketHourMs(), offset);
            byDay.computeIfAbsent(localDay, ignored -> new Accumulator()).add(row);
        }

        long grandTotalTokens = totalAcc.totalTokens();
        List<ModelUsageEntry> models = byModel.values().stream()
                .sorted(Comparator.comparingLong((ModelAccumulator a) -> a.acc.totalTokens()).reversed()
                        .thenComparing(Comparator.comparingLong(
                                (ModelAccumulator a) -> a.acc.requestsTotal).reversed())
                        .thenComparing(ModelAccumulator::modelKey))
                .map(entry -> toModelUsageEntry(entry, grandTotalTokens))
                .toList();

        List<SourceUsageEntry> sources = bySource.entrySet().stream()
                .sorted(Map.Entry.comparingByKey())
                .map(e -> toSourceUsageEntry(e.getKey(), e.getValue()))
                .toList();

        List<WorkspaceUsageEntry> workspaces = byWorkspace.entrySet().stream()
                .sorted(Comparator.comparingLong((Map.Entry<String, Accumulator> e) ->
                        e.getValue().totalTokens()).reversed()
                        .thenComparing(Map.Entry::getKey))
                .map(e -> toWorkspaceUsageEntry(
                        e.getKey(),
                        workspaceDisplayNames.getOrDefault(e.getKey(), e.getKey()),
                        e.getValue()))
                .toList();

        List<HourlyUsagePoint> hourlySeries = byHour.entrySet().stream()
                .sorted(Map.Entry.comparingByKey())
                .map(e -> toHourlyUsagePoint(e.getKey(), e.getValue()))
                .toList();

        List<DailyUsagePoint> dailySeries = byDay.entrySet().stream()
                .sorted(Map.Entry.comparingByKey())
                .map(e -> toDailyUsagePoint(e.getKey(), e.getValue()))
                .toList();

        return new UsageQueryResult(
                schemaVersion,
                rangeLabel,
                fromMs,
                toMs,
                utcOffsetMinutes,
                workspaceScope,
                authorizedWorkspaceCount,
                toUsageTotals(totalAcc),
                models,
                sources,
                workspaces,
                hourlySeries,
                dailySeries,
                heatmap == null ? dailySeries : heatmap);
    }

    static List<DailyUsagePoint> buildDailySeries(
            List<RollupRow> rows, int utcOffsetMinutes) {
        Map<String, Accumulator> byDay = new LinkedHashMap<>();
        ZoneOffset offset = ZoneOffset.ofTotalSeconds(utcOffsetMinutes * 60);
        for (RollupRow row : rows) {
            String localDay = localDayKey(row.bucketHourMs(), offset);
            byDay.computeIfAbsent(localDay, ignored -> new Accumulator()).add(row);
        }
        return byDay.entrySet().stream()
                .sorted(Map.Entry.comparingByKey())
                .map(e -> toDailyUsagePoint(e.getKey(), e.getValue()))
                .toList();
    }

    private static String localDayKey(long bucketHourMs, ZoneOffset offset) {
        return Instant.ofEpochMilli(bucketHourMs + ManagedUsageRollupRepository.HOUR_MS / 2)
                .atOffset(offset)
                .toLocalDate()
                .format(ISO_DAY);
    }

    static PerformanceQueryResult buildPerformanceResult(
            String schemaVersion,
            String rangeLabel,
            long fromMs,
            long toMs,
            int utcOffsetMinutes,
            String workspaceScope,
            int authorizedWorkspaceCount,
            AsyncWorkloadSnapshot asyncWorkloads,
            List<RollupRow> rows,
            List<PhaseTimingSample> phaseSamples) {
        Accumulator totalAcc = new Accumulator();
        Map<String, ModelAccumulator> byModel = new LinkedHashMap<>();
        Map<Long, Accumulator> byHour = new LinkedHashMap<>();
        for (RollupRow row : rows) {
            totalAcc.add(row);
            byModel.computeIfAbsent(row.modelKey(), ignored -> new ModelAccumulator(row.modelKey()))
                    .add(row);
            byHour.computeIfAbsent(row.bucketHourMs(), ignored -> new Accumulator()).add(row);
        }
        for (PhaseTimingSample sample : phaseSamples) {
            totalAcc.addPhaseSample(sample);
            long bucketHourMs = sample.occurredAtMs() - Math.floorMod(sample.occurredAtMs(), 3_600_000L);
            byHour.computeIfAbsent(bucketHourMs, ignored -> new Accumulator())
                    .addPhaseSample(sample);
        }

        List<ModelPerformanceEntry> models = byModel.values().stream()
                .sorted(Comparator.comparingLong(
                        (ModelAccumulator a) -> a.acc.requestsTotal).reversed()
                        .thenComparing(ModelAccumulator::modelKey))
                .map(ManagedUsageRollupAggregator::toModelPerformanceEntry)
                .toList();

        List<HourlyPerformancePoint> hourlySeries = byHour.entrySet().stream()
                .sorted(Map.Entry.comparingByKey())
                .map(e -> toHourlyPerformancePoint(e.getKey(), e.getValue()))
                .toList();

        return new PerformanceQueryResult(
                schemaVersion,
                rangeLabel,
                fromMs,
                toMs,
                utcOffsetMinutes,
                workspaceScope,
                authorizedWorkspaceCount,
                toPerformanceSummary(totalAcc),
                toFailureBreakdown(totalAcc),
                toQueueAndProvisionMetrics(totalAcc),
                asyncWorkloads,
                models,
                hourlySeries);
    }

    private static UsageTotals toUsageTotals(Accumulator acc) {
        return new UsageTotals(
                acc.requestsTotal, acc.requestsSuccess, acc.requestsError,
                acc.promptTokens, acc.outputTokens, acc.totalTokens(),
                acc.cachedTokens, acc.cacheKnownPromptTokens, acc.unknownCachePromptTokens(),
                acc.cacheKnownRequests, acc.cacheHitUnknown(), acc.cacheHitRate());
    }

    private static ModelUsageEntry toModelUsageEntry(ModelAccumulator entry, long grandTotalTokens) {
        Accumulator acc = entry.acc;
        double share = grandTotalTokens > 0L ? (double) acc.totalTokens() / grandTotalTokens : 0.0;
        return new ModelUsageEntry(
                entry.modelKey, entry.displayName,
                acc.requestsTotal, acc.requestsSuccess, acc.requestsError,
                acc.promptTokens, acc.outputTokens, acc.totalTokens(),
                acc.cachedTokens, acc.cacheKnownPromptTokens, acc.unknownCachePromptTokens(),
                acc.cacheKnownRequests, acc.cacheHitUnknown(), acc.cacheHitRate(), share);
    }

    private static SourceUsageEntry toSourceUsageEntry(String sourceKind, Accumulator acc) {
        return new SourceUsageEntry(
                sourceKind,
                acc.requestsTotal, acc.requestsSuccess, acc.requestsError,
                acc.promptTokens, acc.outputTokens, acc.totalTokens(),
                acc.cachedTokens, acc.cacheKnownPromptTokens, acc.unknownCachePromptTokens(),
                acc.cacheKnownRequests, acc.cacheHitUnknown(), acc.cacheHitRate());
    }

    private static WorkspaceUsageEntry toWorkspaceUsageEntry(
            String workspaceId, String displayName, Accumulator acc) {
        return new WorkspaceUsageEntry(
                workspaceId, displayName,
                acc.requestsTotal, acc.requestsSuccess, acc.requestsError,
                acc.promptTokens, acc.outputTokens, acc.totalTokens(),
                acc.cachedTokens, acc.cacheKnownPromptTokens, acc.unknownCachePromptTokens(),
                acc.cacheKnownRequests, acc.cacheHitUnknown(), acc.cacheHitRate());
    }

    private static HourlyUsagePoint toHourlyUsagePoint(long bucketHourMs, Accumulator acc) {
        return new HourlyUsagePoint(
                bucketHourMs, acc.requestsTotal, acc.requestsError,
                acc.promptTokens, acc.outputTokens, acc.totalTokens(),
                acc.cachedTokens, acc.cacheKnownPromptTokens, acc.unknownCachePromptTokens(),
                acc.cacheKnownRequests, acc.cacheHitUnknown(), acc.cacheHitRate());
    }

    private static DailyUsagePoint toDailyUsagePoint(String date, Accumulator acc) {
        return new DailyUsagePoint(
                date, acc.requestsTotal, acc.requestsError,
                acc.promptTokens, acc.outputTokens, acc.totalTokens(),
                acc.cachedTokens, acc.cacheKnownPromptTokens, acc.unknownCachePromptTokens(),
                acc.cacheKnownRequests, acc.cacheHitUnknown(), acc.cacheHitRate());
    }

    private static PerformanceSummary toPerformanceSummary(Accumulator acc) {
        return new PerformanceSummary(
                acc.requestsTotal, acc.requestsSuccess, acc.requestsError,
                acc.avgTtftMs(), acc.avgGenerationMs(), acc.effectiveOutputTokensPerSec(),
                acc.errorRate(), acc.retryRate(), acc.backoffRetries,
                acc.cacheHitUnknown(), acc.cacheHitRate());
    }

    private static FailureBreakdown toFailureBreakdown(Accumulator acc) {
        return new FailureBreakdown(
                acc.failures429, acc.failures5xx, acc.failuresTimeout,
                acc.failuresOther, acc.backoffRetries);
    }

    private static QueueAndProvisionMetrics toQueueAndProvisionMetrics(Accumulator acc) {
        return new QueueAndProvisionMetrics(
                acc.avgRuntimeProvisionMs(), acc.runtimeProvisionCount,
                acc.avgClaimWaitMs(), acc.claimWaitCount);
    }

    private static ModelPerformanceEntry toModelPerformanceEntry(ModelAccumulator entry) {
        Accumulator acc = entry.acc;
        return new ModelPerformanceEntry(
                entry.modelKey, entry.displayName,
                acc.requestsTotal, acc.requestsSuccess, acc.requestsError,
                acc.avgTtftMs(), acc.avgGenerationMs(), acc.effectiveOutputTokensPerSec(),
                acc.errorRate(), acc.retryRate(), acc.backoffRetries,
                toFailureBreakdown(acc), acc.cacheHitUnknown(), acc.cacheHitRate());
    }

    private static HourlyPerformancePoint toHourlyPerformancePoint(
            long bucketHourMs, Accumulator acc) {
        return new HourlyPerformancePoint(
                bucketHourMs, acc.requestsTotal, acc.requestsError,
                acc.avgTtftMs(), acc.avgGenerationMs(), acc.effectiveOutputTokensPerSec(),
                acc.errorRate(), acc.retryRate(), acc.backoffRetries,
                acc.avgRuntimeProvisionMs(), acc.avgClaimWaitMs());
    }

    private static final class ModelAccumulator {
        private final String modelKey;
        private final Accumulator acc = new Accumulator();
        private String displayName = "unknown";

        private ModelAccumulator(String modelKey) {
            this.modelKey = modelKey;
        }

        private String modelKey() {
            return modelKey;
        }

        private void add(RollupRow row) {
            if (row.modelDisplayName() != null && !row.modelDisplayName().isBlank()) {
                displayName = row.modelDisplayName();
            }
            acc.add(row);
        }
    }

    private static final class Accumulator {
        private long requestsTotal;
        private long requestsSuccess;
        private long requestsError;
        private long promptTokens;
        private long outputTokens;
        private long cachedTokens;
        private long cacheKnownPromptTokens;
        private long cacheKnownRequests;
        private long totalTtftMs;
        private long ttftCount;
        private long totalGenerationMs;
        private long generationCount;
        private long throughputOutputTokens;
        private long throughputTtftMs;
        private long throughputGenerationMs;
        private long backoffRetries;
        private long failures429;
        private long failures5xx;
        private long failuresTimeout;
        private long failuresOther;
        private long runtimeProvisionMsSum;
        private long runtimeProvisionCount;
        private long claimWaitMsSum;
        private long claimWaitCount;

        private void add(RollupRow row) {
            requestsTotal += row.requestsTotal();
            requestsSuccess += row.requestsSuccess();
            requestsError += row.requestsError();
            promptTokens += row.promptTokens();
            outputTokens += row.outputTokens();
            cachedTokens += row.cachedTokens();
            cacheKnownPromptTokens += row.cacheKnownPromptTokens();
            cacheKnownRequests += row.cacheKnownRequests();
            totalTtftMs += row.totalTtftMs();
            ttftCount += row.ttftCount();
            totalGenerationMs += row.totalGenerationMs();
            generationCount += row.generationCount();
            throughputOutputTokens += row.throughputOutputTokens();
            throughputTtftMs += row.throughputTtftMs();
            throughputGenerationMs += row.throughputGenerationMs();
            backoffRetries += row.backoffRetries();
            failures429 += row.failures429();
            failures5xx += row.failures5xx();
            failuresTimeout += row.failuresTimeout();
            failuresOther += row.failuresOther();
            runtimeProvisionMsSum += row.runtimeProvisionMsSum();
            runtimeProvisionCount += row.runtimeProvisionCount();
            claimWaitMsSum += row.claimWaitMsSum();
            claimWaitCount += row.claimWaitCount();
        }

        private void addPhaseSample(PhaseTimingSample sample) {
            if (sample.runtimeProvisionMs() != null) {
                runtimeProvisionMsSum += sample.runtimeProvisionMs();
                runtimeProvisionCount += 1L;
            }
            if (sample.claimWaitMs() != null) {
                claimWaitMsSum += sample.claimWaitMs();
                claimWaitCount += 1L;
            }
        }

        private long totalTokens() {
            return promptTokens + outputTokens;
        }

        private long unknownCachePromptTokens() {
            return Math.max(0L, promptTokens - cacheKnownPromptTokens);
        }

        private boolean cacheHitUnknown() {
            return cacheKnownRequests <= 0L;
        }

        private Double cacheHitRate() {
            if (cacheKnownRequests <= 0L || cacheKnownPromptTokens <= 0L) {
                return null;
            }
            return (double) cachedTokens / (double) cacheKnownPromptTokens;
        }

        private Double avgTtftMs() {
            return ttftCount > 0L ? (double) totalTtftMs / (double) ttftCount : null;
        }

        private Double avgGenerationMs() {
            return generationCount > 0L
                    ? (double) totalGenerationMs / (double) generationCount
                    : null;
        }

        private Double effectiveOutputTokensPerSec() {
            long denomMs = throughputTtftMs + throughputGenerationMs;
            if (denomMs <= 0L || throughputOutputTokens <= 0L) {
                return null;
            }
            return (throughputOutputTokens * 1000.0) / (double) denomMs;
        }

        private Double errorRate() {
            return requestsTotal > 0L
                    ? (double) requestsError / (double) requestsTotal
                    : null;
        }

        private Double retryRate() {
            return requestsTotal > 0L
                    ? (double) backoffRetries / (double) requestsTotal
                    : null;
        }

        private Double avgRuntimeProvisionMs() {
            return runtimeProvisionCount > 0L
                    ? (double) runtimeProvisionMsSum / (double) runtimeProvisionCount
                    : null;
        }

        private Double avgClaimWaitMs() {
            return claimWaitCount > 0L
                    ? (double) claimWaitMsSum / (double) claimWaitCount
                    : null;
        }
    }
}
