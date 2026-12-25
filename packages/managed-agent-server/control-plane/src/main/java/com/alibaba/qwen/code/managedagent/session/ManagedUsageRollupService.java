package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository.AsyncWorkloadSnapshot;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository.PhaseTimingSample;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository.RollupDelta;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository.RollupRow;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.WorkspaceSummary;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.DailyUsagePoint;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.PerformanceQuery;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.PerformanceQueryResult;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.RollupRecordInput;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.UsageQuery;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.UsageQueryResult;
import org.apache.commons.codec.digest.DigestUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/**
 * Control-plane service for Surface A hourly pre-aggregated usage ledger and
 * tenant performance SLO queries, enforcing {@code ma_workspace_access}
 * authorization and S4 cache honesty invariants.
 */
@Service
public class ManagedUsageRollupService implements DisposableBean {
    public static final String USAGE_SCHEMA_VERSION = "managed-usage-rollup.v1";
    public static final String PERFORMANCE_SCHEMA_VERSION = "managed-performance-slo.v1";

    private static final Logger LOG = LoggerFactory.getLogger(ManagedUsageRollupService.class);
    private static final long HOUR_MS = ManagedUsageRollupRepository.HOUR_MS;
    private static final long DAY_MS = 24L * HOUR_MS;
    private static final long MAX_RANGE_MS = 366L * DAY_MS;
    private static final int MIN_UTC_OFFSET_MINUTES = -840;
    private static final int MAX_UTC_OFFSET_MINUTES = 840;
    private static final int WORKSPACE_PAGE_SIZE = 100;
    private static final int MAX_WORKSPACE_PAGES = 20;
    private static final int MAX_DISPLAY_NAME_CHARS = 256;
    private static final int ASYNC_QUEUE_CAPACITY = 4096;
    private static final Pattern HEX_64 = Pattern.compile("^[0-9a-f]{64}$");

    private final ManagedUsageRollupRepository rollupRepository;
    private final ManagedWorkspaceRegistry workspaceRegistry;
    private final Clock clock;
    private final Executor asyncExecutor;
    private final ExecutorService ownedExecutor;

    @Autowired
    public ManagedUsageRollupService(
            ManagedUsageRollupRepository rollupRepository,
            ManagedWorkspaceRegistry workspaceRegistry) {
        this(rollupRepository, workspaceRegistry, Clock.systemUTC(), null);
    }

    public ManagedUsageRollupService(
            ManagedUsageRollupRepository rollupRepository,
            ManagedWorkspaceRegistry workspaceRegistry,
            Clock clock,
            Executor asyncExecutor) {
        this.rollupRepository = Objects.requireNonNull(rollupRepository, "rollupRepository");
        this.workspaceRegistry = Objects.requireNonNull(workspaceRegistry, "workspaceRegistry");
        this.clock = Objects.requireNonNull(clock, "clock");
        if (asyncExecutor != null) {
            this.asyncExecutor = asyncExecutor;
            this.ownedExecutor = null;
        } else {
            ThreadPoolExecutor pool = new ThreadPoolExecutor(
                    1,
                    1,
                    60L,
                    TimeUnit.SECONDS,
                    new ArrayBlockingQueue<>(ASYNC_QUEUE_CAPACITY),
                    runnable -> {
                        Thread thread = new Thread(runnable, "managed-usage-rollup");
                        thread.setDaemon(true);
                        return thread;
                    });
            pool.allowCoreThreadTimeOut(true);
            this.asyncExecutor = pool;
            this.ownedExecutor = pool;
        }
    }

    @Override
    public void destroy() {
        if (ownedExecutor != null) {
            ownedExecutor.shutdown();
            try {
                if (!ownedExecutor.awaitTermination(2L, TimeUnit.SECONDS)) {
                    ownedExecutor.shutdownNow();
                }
            } catch (InterruptedException interrupted) {
                ownedExecutor.shutdownNow();
                Thread.currentThread().interrupt();
            }
        }
    }

    /**
     * Records a settled model request or infrastructure timing sample into its
     * hourly rollup bucket synchronously.
     */
    public void recordSettledUsage(RollupRecordInput input) {
        RollupDelta delta = toRollupDelta(input);
        rollupRepository.upsertIncrement(delta);
    }

    /**
     * Schedules a best-effort asynchronous rollup write after turn or side-query
     * settlement without blocking the caller path.
     */
    public void recordSettledUsageAsync(RollupRecordInput input) {
        RollupDelta delta;
        try {
            delta = toRollupDelta(input);
        } catch (RuntimeException error) {
            LOG.warn("Skipping invalid usage rollup record", error);
            return;
        }
        try {
            asyncExecutor.execute(() -> {
                try {
                    rollupRepository.upsertIncrement(delta);
                } catch (RuntimeException error) {
                    LOG.warn("Failed to persist hourly usage rollup bucket", error);
                }
            });
        } catch (RejectedExecutionException rejected) {
            LOG.warn("Usage rollup async queue saturated; dropping non-critical sample");
        }
    }

    public UsageQueryResult queryUsage(TenantContext context, UsageQuery query) {
        Objects.requireNonNull(context, "context");
        String actorId = context.requireActorId();
        UsageQuery normalized = query == null ? UsageQuery.EMPTY : query;
        AuthorizedScope scope = resolveAuthorizedWorkspaces(
                context.tenantId(), actorId, normalized.workspaceId());
        TimeWindow window = resolveTimeWindow(
                normalized.range(), normalized.fromMs(), normalized.toMs(),
                normalized.utcOffsetMinutes(), "7d");
        String sourceFilter = validateSourceFilter(normalized.sourceKind());
        String modelFilter = validateModelFilter(normalized.modelKey());
        Integer heatmapDays = validateHeatmapDays(normalized.heatmapDays());

        List<RollupRow> rows = scope.workspaceIds().isEmpty()
                ? List.of()
                : rollupRepository.queryRange(
                        context.tenantId(),
                        actorId,
                        scope.workspaceIds(),
                        window.fromBucketHourMs(),
                        window.toBucketHourMsExclusive(),
                        sourceFilter,
                        modelFilter);
        List<DailyUsagePoint> heatmap = null;
        if (heatmapDays != null) {
            long offsetMs = window.utcOffsetMinutes() * 60_000L;
            long localTodayStartMs = Math.floorDiv(clock.millis() + offsetMs, DAY_MS) * DAY_MS
                    - offsetMs;
            long localStartMs = localTodayStartMs - (heatmapDays - 1L) * DAY_MS;
            long heatmapStartMs = Math.max(0L, bucketStartForLocalDay(localStartMs));
            long heatmapEndMs = Math.max(
                    heatmapStartMs + HOUR_MS,
                    bucketStartForLocalDay(localTodayStartMs + DAY_MS));
            List<RollupRow> heatmapRows = scope.workspaceIds().isEmpty()
                    ? List.of()
                    : rollupRepository.queryRange(
                            context.tenantId(),
                            actorId,
                            scope.workspaceIds(),
                            heatmapStartMs,
                            heatmapEndMs,
                            sourceFilter,
                            modelFilter);
            heatmap = ManagedUsageRollupAggregator.buildDailySeries(
                    heatmapRows, window.utcOffsetMinutes());
        }

        return ManagedUsageRollupAggregator.buildUsageResult(
                USAGE_SCHEMA_VERSION,
                window.rangeLabel(),
                window.fromBucketHourMs(),
                window.toBucketHourMsExclusive(),
                window.utcOffsetMinutes(),
                scope.scopeKind(),
                scope.workspaceIds().size(),
                scope.displayNames(),
                rows,
                heatmap);
    }

    public PerformanceQueryResult queryPerformance(
            TenantContext context, PerformanceQuery query) {
        Objects.requireNonNull(context, "context");
        String actorId = context.requireActorId();
        PerformanceQuery normalized = query == null ? PerformanceQuery.EMPTY : query;
        AuthorizedScope scope = resolveAuthorizedWorkspaces(
                context.tenantId(), actorId, normalized.workspaceId());
        TimeWindow window = resolveTimeWindow(
                normalized.range(), normalized.fromMs(), normalized.toMs(),
                normalized.utcOffsetMinutes(), "24h");
        String sourceFilter = validateSourceFilter(normalized.sourceKind());
        String modelFilter = validateModelFilter(normalized.modelKey());

        List<RollupRow> rows = scope.workspaceIds().isEmpty()
                ? List.of()
                : rollupRepository.queryRange(
                        context.tenantId(),
                        actorId,
                        scope.workspaceIds(),
                        window.fromBucketHourMs(),
                        window.toBucketHourMsExclusive(),
                        sourceFilter,
                        modelFilter);

        AsyncWorkloadSnapshot asyncWorkloads = scope.workspaceIds().isEmpty()
                ? AsyncWorkloadSnapshot.EMPTY
                : rollupRepository.countAsyncWorkloads(
                        context.tenantId(), actorId, scope.workspaceIds());
        List<PhaseTimingSample> phaseSamples = scope.workspaceIds().isEmpty() || modelFilter != null
                ? List.of()
                : rollupRepository.queryTurnPhaseSamples(
                        context.tenantId(),
                        actorId,
                        scope.workspaceIds(),
                        window.fromBucketHourMs(),
                        window.toBucketHourMsExclusive(),
                        sourceFilter);

        return ManagedUsageRollupAggregator.buildPerformanceResult(
                PERFORMANCE_SCHEMA_VERSION,
                window.rangeLabel(),
                window.fromBucketHourMs(),
                window.toBucketHourMsExclusive(),
                window.utcOffsetMinutes(),
                scope.scopeKind(),
                scope.workspaceIds().size(),
                asyncWorkloads,
                rows,
                phaseSamples);
    }

    public static String canonicalModelKey(String modelNameOrKey) {
        if (modelNameOrKey == null || modelNameOrKey.isBlank()) {
            throw new IllegalArgumentException("model identifier must not be blank");
        }
        String trimmed = modelNameOrKey.trim();
        if (HEX_64.matcher(trimmed).matches()) {
            return trimmed;
        }
        return DigestUtils.sha256Hex(trimmed.toLowerCase(Locale.ROOT));
    }

    private RollupDelta toRollupDelta(RollupRecordInput input) {
        Objects.requireNonNull(input, "input");
        String tenantId = requireNonBlank(input.tenantId(), "tenantId");
        String workspaceId = requireNonBlank(input.workspaceId(), "workspaceId");
        String sourceKind = requireNonBlank(input.sourceKind(), "sourceKind");
        if (!ManagedUsageRollupRepository.VALID_SOURCE_KINDS.contains(sourceKind)) {
            throw new IllegalArgumentException("Unsupported sourceKind: " + sourceKind);
        }
        String displayName = sanitizeDisplayName(input.modelDisplayName());
        String modelKey = input.modelKey() != null && !input.modelKey().isBlank()
                ? canonicalModelKey(input.modelKey())
                : canonicalModelKey(displayName);
        long occurredAtMs = input.occurredAtMs() > 0 ? input.occurredAtMs() : clock.millis();
        long bucketHourMs = ManagedUsageRollupRepository.floorToHour(occurredAtMs);

        long requestsTotal = clampNonNegative(input.requestsTotal());
        long requestsSuccess = Math.min(requestsTotal, clampNonNegative(input.requestsSuccess()));
        long requestsError = input.requestsError() >= 0
                ? Math.min(requestsTotal, input.requestsError())
                : Math.max(0L, requestsTotal - requestsSuccess);

        long promptTokens = clampNonNegative(input.promptTokens());
        long outputTokens = clampNonNegative(input.outputTokens());

        long cacheKnownRequests = Math.min(requestsTotal, clampNonNegative(input.cacheKnownRequests()));
        long cacheKnownPromptTokens;
        long cachedTokens;
        if (cacheKnownRequests == 0L) {
            cacheKnownPromptTokens = 0L;
            cachedTokens = 0L;
        } else {
            long requestedKnownPrompt = input.cacheKnownPromptTokens() >= 0
                    ? input.cacheKnownPromptTokens()
                    : promptTokens;
            cacheKnownPromptTokens = Math.min(promptTokens, Math.max(0L, requestedKnownPrompt));
            cachedTokens = Math.min(cacheKnownPromptTokens, clampNonNegative(input.cachedTokens()));
        }

        long totalTtftMs = clampNonNegative(input.totalTtftMs());
        long ttftCount = clampNonNegative(input.ttftCount());
        long totalGenerationMs = clampNonNegative(input.totalGenerationMs());
        long generationCount = clampNonNegative(input.generationCount());

        long throughputOutputTokens = clampNonNegative(input.throughputOutputTokens());
        long throughputTtftMs = clampNonNegative(input.throughputTtftMs());
        long throughputGenerationMs = clampNonNegative(input.throughputGenerationMs());
        if (throughputOutputTokens == 0L
                && throughputTtftMs == 0L
                && throughputGenerationMs == 0L
                && outputTokens > 0L
                && ttftCount > 0L
                && generationCount > 0L
                && (totalTtftMs + totalGenerationMs) > 0L) {
            throughputOutputTokens = outputTokens;
            throughputTtftMs = totalTtftMs;
            throughputGenerationMs = totalGenerationMs;
        }

        return new RollupDelta(
                tenantId,
                bucketHourMs,
                workspaceId,
                "",
                sourceKind,
                modelKey,
                displayName,
                requestsTotal,
                requestsSuccess,
                requestsError,
                promptTokens,
                outputTokens,
                cachedTokens,
                cacheKnownPromptTokens,
                cacheKnownRequests,
                totalTtftMs,
                ttftCount,
                totalGenerationMs,
                generationCount,
                throughputOutputTokens,
                throughputTtftMs,
                throughputGenerationMs,
                clampNonNegative(input.backoffRetries()),
                clampNonNegative(input.failures429()),
                clampNonNegative(input.failures5xx()),
                clampNonNegative(input.failuresTimeout()),
                clampNonNegative(input.failuresOther()),
                clampNonNegative(input.runtimeProvisionMsSum()),
                clampNonNegative(input.runtimeProvisionCount()),
                clampNonNegative(input.claimWaitMsSum()),
                clampNonNegative(input.claimWaitCount()),
                occurredAtMs);
    }

    private AuthorizedScope resolveAuthorizedWorkspaces(
            String tenantId, String actorId, String requestedWorkspaceId) {
        if (requestedWorkspaceId != null && !requestedWorkspaceId.isBlank()) {
            WorkspaceSummary readable = workspaceRegistry.findReadable(
                    tenantId, actorId, requestedWorkspaceId.trim());
            if (readable == null) {
                throw new ManagedAgentException(
                        404, "workspace_not_found", "Workspace not found.");
            }
            return new AuthorizedScope(
                    "single",
                    List.of(readable.workspaceId()),
                    Map.of(readable.workspaceId(), readable.displayName()));
        }
        List<String> ids = new ArrayList<>();
        Map<String, String> names = new LinkedHashMap<>();
        String afterId = null;
        for (int page = 0; page < MAX_WORKSPACE_PAGES; page++) {
            List<WorkspaceSummary> batch = workspaceRegistry.listReadable(
                    tenantId, actorId, afterId, WORKSPACE_PAGE_SIZE);
            if (batch.isEmpty()) {
                break;
            }
            for (WorkspaceSummary summary : batch) {
                ids.add(summary.workspaceId());
                names.put(summary.workspaceId(), summary.displayName());
            }
            if (batch.size() < WORKSPACE_PAGE_SIZE) {
                break;
            }
            afterId = batch.getLast().workspaceId();
        }
        return new AuthorizedScope("authorized_all", ids, names);
    }

    private TimeWindow resolveTimeWindow(
            String rawRange,
            Long fromMs,
            Long toMs,
            Integer rawOffsetMinutes,
            String defaultRange) {
        int offsetMinutes = rawOffsetMinutes == null ? 0 : rawOffsetMinutes;
        if (offsetMinutes < MIN_UTC_OFFSET_MINUTES || offsetMinutes > MAX_UTC_OFFSET_MINUTES) {
            throw invalidQuery("utcOffsetMinutes must be between -840 and 840.");
        }
        String range = (rawRange == null || rawRange.isBlank())
                ? defaultRange
                : rawRange.trim().toLowerCase(Locale.ROOT);
        long nowMs = clock.millis();
        long currentHourEnd = ManagedUsageRollupRepository.floorToHour(nowMs) + HOUR_MS;
        return switch (range) {
            case "today" -> {
                ZoneOffset offset = ZoneOffset.ofTotalSeconds(offsetMinutes * 60);
                long localDayStartMs = Instant.ofEpochMilli(nowMs)
                        .atOffset(offset)
                        .toLocalDate()
                        .atStartOfDay()
                        .toInstant(offset)
                        .toEpochMilli();
                long fromHour = Math.max(0L, bucketStartForLocalDay(localDayStartMs));
                long nextDayStartHour = Math.max(
                        fromHour + HOUR_MS,
                        bucketStartForLocalDay(localDayStartMs + DAY_MS));
                long toHour = Math.max(
                        fromHour + HOUR_MS, Math.min(currentHourEnd, nextDayStartHour));
                yield new TimeWindow(
                        "today", fromHour, toHour, offsetMinutes);
            }
            case "1h" -> new TimeWindow(
                    "1h", Math.max(0L, currentHourEnd - HOUR_MS), currentHourEnd, offsetMinutes);
            case "6h" -> new TimeWindow(
                    "6h", Math.max(0L, currentHourEnd - 6L * HOUR_MS), currentHourEnd, offsetMinutes);
            case "24h" -> new TimeWindow(
                    "24h", Math.max(0L, currentHourEnd - DAY_MS), currentHourEnd, offsetMinutes);
            case "7d", "week" -> new TimeWindow(
                    "7d", Math.max(0L, currentHourEnd - 7L * DAY_MS), currentHourEnd, offsetMinutes);
            case "30d", "month" -> new TimeWindow(
                    "30d", Math.max(0L, currentHourEnd - 30L * DAY_MS), currentHourEnd, offsetMinutes);
            case "custom" -> {
                if (fromMs == null || toMs == null || fromMs < 0 || toMs <= fromMs) {
                    throw invalidQuery("custom range requires non-negative fromMs < toMs.");
                }
                if (toMs - fromMs > MAX_RANGE_MS) {
                    throw invalidQuery("Requested time window exceeds 366 days.");
                }
                long alignedFrom = ManagedUsageRollupRepository.floorToHour(fromMs);
                long alignedTo = toMs % HOUR_MS == 0
                        ? toMs
                        : ManagedUsageRollupRepository.floorToHour(toMs) + HOUR_MS;
                yield new TimeWindow("custom", alignedFrom, alignedTo, offsetMinutes);
            }
            default -> throw invalidQuery("Unsupported range: " + rawRange);
        };
    }

    private static long bucketStartForLocalDay(long localDayStartMs) {
        return ceilToHour(localDayStartMs - HOUR_MS / 2);
    }

    private static long ceilToHour(long timestampMs) {
        return -Math.floorDiv(-timestampMs, HOUR_MS) * HOUR_MS;
    }

    private static Integer validateHeatmapDays(Integer heatmapDays) {
        if (heatmapDays == null) {
            return null;
        }
        if (heatmapDays < 1 || heatmapDays > 366) {
            throw new ManagedAgentException(
                    400,
                    "invalid_usage_query",
                    "heatmapDays must be between 1 and 366.");
        }
        return heatmapDays;
    }

    private static String validateSourceFilter(String sourceKind) {
        if (sourceKind == null || sourceKind.isBlank()) {
            return null;
        }
        String trimmed = sourceKind.trim();
        if (!ManagedUsageRollupRepository.VALID_SOURCE_KINDS.contains(trimmed)) {
            throw invalidQuery("Unsupported sourceKind: " + sourceKind);
        }
        return trimmed;
    }

    private static String validateModelFilter(String modelKey) {
        if (modelKey == null || modelKey.isBlank()) {
            return null;
        }
        String trimmed = modelKey.trim();
        if (trimmed.length() > MAX_DISPLAY_NAME_CHARS) {
            throw invalidQuery("modelKey exceeds maximum length.");
        }
        return canonicalModelKey(trimmed);
    }

    private static ManagedAgentException invalidQuery(String message) {
        return new ManagedAgentException(400, "invalid_usage_query", message);
    }

    private static String sanitizeDisplayName(String raw) {
        if (raw == null || raw.isBlank()) {
            return "unknown";
        }
        String trimmed = raw.trim();
        return trimmed.length() <= MAX_DISPLAY_NAME_CHARS
                ? trimmed
                : trimmed.substring(0, MAX_DISPLAY_NAME_CHARS);
    }

    private static String requireNonBlank(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must not be blank");
        }
        return value.trim();
    }

    private static long clampNonNegative(long value) {
        return Math.max(0L, value);
    }

    private record AuthorizedScope(
            String scopeKind,
            List<String> workspaceIds,
            Map<String, String> displayNames) {
    }

    private record TimeWindow(
            String rangeLabel,
            long fromBucketHourMs,
            long toBucketHourMsExclusive,
            int utcOffsetMinutes) {
    }
}
