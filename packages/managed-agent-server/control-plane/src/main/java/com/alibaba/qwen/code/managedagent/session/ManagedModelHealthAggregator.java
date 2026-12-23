package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.model.ManagedModelHealthModels.ModelHealthLastError;
import com.alibaba.qwen.code.managedagent.model.ManagedModelHealthModels.ModelHealthSnapshot;
import com.alibaba.qwen.code.managedagent.model.ManagedModelHealthModels.ModelRouteHealth;
import com.alibaba.qwen.code.managedagent.model.ManagedModelHealthModels.ModelRouteHealthBaseline;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelHealthStore.SessionStatisticsProjection;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Pure, stateless aggregator that turns per-session {@code hosted_session_statistics} projections
 * into the cross-session model route health read model.
 */
public final class ManagedModelHealthAggregator {
    public static final int VERSION = 1;
    public static final long DEFAULT_WINDOW_MS = 15L * 60L * 1000L;
    public static final long DEFAULT_ACTIVE_SESSION_WINDOW_MS = 5L * 60L * 1000L;
    public static final long BASELINE_WINDOW_MS = 24L * 60L * 60L * 1000L;
    private static final long MAX_CLOCK_SKEW_MS = 60_000L;

    static final String AUTH_TYPE_MANAGED = "managed";
    static final String SOURCE_LOCAL = "local";
    static final String STATUS_HEALTHY = "healthy";
    static final String STATUS_DEGRADED = "degraded";
    static final String STATUS_UNHEALTHY = "unhealthy";
    static final String STATUS_UNKNOWN = "unknown";

    private static final double DEGRADED_MIN_TOKENS_PER_SEC = 12.0;
    private static final double DEGRADED_TTFT_P50_MS = 6_000.0;
    private static final double UNHEALTHY_ERROR_RATE = 0.5;
    private static final int UNHEALTHY_MIN_REQUESTS = 3;
    private static final int UNHEALTHY_CONSECUTIVE_ERRORS = 2;
    private static final Set<Integer> HARD_FAULT_STATUS_CODES = Set.of(401, 402, 403);

    private ManagedModelHealthAggregator() {
    }

    public static ModelHealthSnapshot aggregate(
            List<SessionStatisticsProjection> projections,
            long nowMs) {
        return aggregate(projections, nowMs, DEFAULT_WINDOW_MS, DEFAULT_ACTIVE_SESSION_WINDOW_MS);
    }

    public static ModelHealthSnapshot aggregate(
            List<SessionStatisticsProjection> projections,
            long nowMs,
            long windowMs,
            long activeSessionWindowMs) {
        long effectiveWindowMs = windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS;
        long effectiveActiveWindowMs = activeSessionWindowMs > 0
                ? activeSessionWindowMs : DEFAULT_ACTIVE_SESSION_WINDOW_MS;
        long windowCutoff = nowMs - effectiveWindowMs;
        long activeCutoff = nowMs - effectiveActiveWindowMs;
        long baselineCutoff = nowMs - BASELINE_WINDOW_MS;
        long maxAcceptedAt = nowMs + MAX_CLOCK_SKEW_MS;

        Map<String, RecentSample> dedupedRecent = new LinkedHashMap<>();
        Map<String, Map<String, TokenCounts>> sessionModelTokens = new HashMap<>();
        Map<String, LatestSessionSample> latestMainBySession = new HashMap<>();

        if (projections != null) {
            for (SessionStatisticsProjection projection : projections) {
                if (projection == null || projection.statistics() == null || !projection.statistics().isObject()) {
                    continue;
                }
                collectProjection(
                        projection,
                        maxAcceptedAt,
                        dedupedRecent,
                        sessionModelTokens,
                        latestMainBySession);
            }
        }

        Map<String, List<RecentSample>> windowSamplesByModel = new LinkedHashMap<>();
        Map<String, List<RecentSample>> baselineSamplesByModel = new LinkedHashMap<>();
        Map<String, Set<String>> windowSessionsByModel = new HashMap<>();
        Map<String, Set<String>> baselineSessionsByModel = new HashMap<>();
        for (RecentSample sample : dedupedRecent.values()) {
            if (sample.at() > maxAcceptedAt) {
                continue;
            }
            if (sample.at() >= windowCutoff) {
                windowSamplesByModel.computeIfAbsent(sample.modelId(), key -> new ArrayList<>()).add(sample);
                if (sample.sessionId() != null && !sample.sessionId().isBlank()) {
                    windowSessionsByModel.computeIfAbsent(sample.modelId(), key -> new HashSet<>())
                            .add(sample.sessionId());
                }
            }
            if (sample.at() >= baselineCutoff) {
                baselineSamplesByModel.computeIfAbsent(sample.modelId(), key -> new ArrayList<>()).add(sample);
                if (sample.sessionId() != null && !sample.sessionId().isBlank()) {
                    baselineSessionsByModel.computeIfAbsent(sample.modelId(), key -> new HashSet<>())
                            .add(sample.sessionId());
                }
            }
        }

        Map<String, Set<String>> activeSessionsByModel = new HashMap<>();
        for (Map.Entry<String, LatestSessionSample> entry : latestMainBySession.entrySet()) {
            LatestSessionSample latest = entry.getValue();
            if (latest.at() >= activeCutoff && latest.at() <= maxAcceptedAt) {
                activeSessionsByModel.computeIfAbsent(latest.modelId(), key -> new HashSet<>())
                        .add(entry.getKey());
            }
        }

        Set<String> allModels = new HashSet<>();
        allModels.addAll(windowSamplesByModel.keySet());
        allModels.addAll(baselineSamplesByModel.keySet());
        allModels.addAll(activeSessionsByModel.keySet());

        List<ModelRouteHealth> routes = new ArrayList<>(allModels.size());
        for (String modelId : allModels) {
            List<RecentSample> windowSamples = windowSamplesByModel.getOrDefault(modelId, List.of());
            List<RecentSample> baselineSamples = baselineSamplesByModel.getOrDefault(modelId, List.of());
            Double liveCacheReadRate = computeCacheReadRate(
                    modelId,
                    windowSessionsByModel.getOrDefault(modelId, Set.of()),
                    sessionModelTokens);
            Double baselineCacheReadRate = computeCacheReadRate(
                    modelId,
                    baselineSessionsByModel.getOrDefault(modelId, Set.of()),
                    sessionModelTokens);
            int activeSessions = activeSessionsByModel.getOrDefault(modelId, Set.of()).size();
            ModelRouteHealth route = buildRoute(
                    modelId,
                    windowSamples,
                    baselineSamples,
                    liveCacheReadRate,
                    baselineCacheReadRate,
                    activeSessions,
                    nowMs);
            if (route != null) {
                routes.add(route);
            }
        }

        routes.sort(Comparator.comparing(ModelRouteHealth::modelId));
        return new ModelHealthSnapshot(
                VERSION,
                nowMs,
                effectiveWindowMs,
                effectiveActiveWindowMs,
                List.copyOf(routes));
    }

    private static void collectProjection(
            SessionStatisticsProjection projection,
            long maxAcceptedAt,
            Map<String, RecentSample> dedupedRecent,
            Map<String, Map<String, TokenCounts>> sessionModelTokens,
            Map<String, LatestSessionSample> latestMainBySession) {
        JsonNode stats = projection.statistics();
        String sessionId = projection.sessionId();

        Map<String, String> modelKeyToName = new HashMap<>();
        JsonNode modelsNode = stats.get("models");
        if (modelsNode != null && modelsNode.isArray()) {
            for (JsonNode entry : modelsNode) {
                if (entry == null || !entry.isObject()) {
                    continue;
                }
                String modelKey = readNonBlankText(entry.get("key"));
                String name = normalizeModelId(readNonBlankText(entry.get("name")));
                if (modelKey != null && name != null) {
                    modelKeyToName.put(modelKey, name);
                }
                if (name != null && sessionId != null && !sessionId.isBlank()) {
                    JsonNode metricsNode = entry.path("metrics");
                    if (bucketCacheKnown(metricsNode)) {
                        JsonNode tokensNode = metricsNode.path("tokens");
                        long prompt = readNonNegativeLong(tokensNode.get("prompt"), 0L);
                        long cached = readNonNegativeLong(tokensNode.get("cached"), 0L);
                        if (prompt > 0L) {
                            sessionModelTokens
                                    .computeIfAbsent(sessionId, key -> new HashMap<>())
                                    .merge(name, new TokenCounts(prompt, Math.min(cached, prompt)), TokenCounts::add);
                        }
                    }
                }
            }
        }

        JsonNode recentNode = stats.get("recent");
        if (recentNode == null || !recentNode.isArray()) {
            return;
        }
        for (JsonNode item : recentNode) {
            RecentSample sample = parseRecentSample(item, modelKeyToName, sessionId);
            if (sample == null) {
                continue;
            }
            // ManagedModelDiagnostics enforces UUID executionId globally across attempts.
            RecentSample existing = dedupedRecent.get(sample.executionId());
            if (existing == null || sample.at() >= existing.at()) {
                dedupedRecent.put(sample.executionId(), sample);
            }
            if (sessionId != null && !sessionId.isBlank() && sample.at() <= maxAcceptedAt) {
                LatestSessionSample current = latestMainBySession.get(sessionId);
                if (current == null || sample.at() > current.at()) {
                    latestMainBySession.put(sessionId, new LatestSessionSample(sample.modelId(), sample.at()));
                }
            }
        }
    }

    /**
     * Mirrors Web Shell {@code bucketCacheKnown}: {@code usageKnown} counts requests reporting each
     * field, so equal non-zero prompt and cached counts certify both came from the same responses.
     */
    private static boolean bucketCacheKnown(JsonNode metricsNode) {
        if (metricsNode == null || !metricsNode.isObject()) {
            return false;
        }
        JsonNode usageKnown = metricsNode.get("usageKnown");
        if (usageKnown == null || !usageKnown.isObject()) {
            return false;
        }
        long promptKnown = readNonNegativeLong(usageKnown.get("prompt"), 0L);
        long cachedKnown = readNonNegativeLong(usageKnown.get("cached"), 0L);
        return promptKnown > 0L && cachedKnown == promptKnown;
    }

    private static Double computeCacheReadRate(
            String modelId,
            Set<String> sessionIds,
            Map<String, Map<String, TokenCounts>> sessionModelTokens) {
        if (sessionIds.isEmpty()) {
            return null;
        }
        long prompt = 0L;
        long cached = 0L;
        for (String sessionId : sessionIds) {
            Map<String, TokenCounts> perModel = sessionModelTokens.get(sessionId);
            if (perModel == null) {
                continue;
            }
            TokenCounts counts = perModel.get(modelId);
            if (counts != null && counts.prompt() > 0L) {
                prompt += counts.prompt();
                cached += counts.cached();
            }
        }
        if (prompt <= 0L) {
            return null;
        }
        return round3(Math.min(1.0, (double) cached / prompt));
    }

    private static RecentSample parseRecentSample(
            JsonNode item,
            Map<String, String> modelKeyToName,
            String sessionId) {
        if (item == null || !item.isObject()) {
            return null;
        }
        if (!"main".equals(readNonBlankText(item.get("source")))) {
            return null;
        }
        String outcome = readNonBlankText(item.get("outcome"));
        if (outcome == null || "cancelled".equals(outcome)) {
            return null;
        }
        boolean success;
        if ("success".equals(outcome)) {
            success = true;
        } else if ("error".equals(outcome) || "interrupted".equals(outcome)) {
            success = false;
        } else {
            return null;
        }
        String executionId = readNonBlankText(item.get("executionId"));
        String modelKey = readNonBlankText(item.get("modelKey"));
        if (executionId == null || modelKey == null) {
            return null;
        }
        String modelId = modelKeyToName.get(modelKey);
        if (modelId == null) {
            return null;
        }
        Long at = readNullableNonNegativeLong(item.get("at"));
        if (at == null) {
            return null;
        }
        Long durationMs = readNullableNonNegativeLong(item.get("durationMs"));
        Long ttftMs = readNullableNonNegativeLong(item.get("ttftMs"));
        Long generationMs = readNullableNonNegativeLong(item.get("generationMs"));
        Long outputTokens = readNullableNonNegativeLong(item.get("outputTokens"));
        long retryOrdinal = readNonNegativeLong(item.get("backoffRetryOrdinal"), 0L);
        Integer statusCode = readNullableStatusCode(item.get("statusCode"));
        String failureKind = readNonBlankText(item.get("failureKind"));
        return new RecentSample(
                executionId,
                sessionId,
                modelId,
                at,
                success,
                "interrupted".equals(outcome),
                durationMs,
                ttftMs,
                generationMs,
                outputTokens,
                retryOrdinal > 0,
                statusCode,
                failureKind);
    }

    private static ModelRouteHealth buildRoute(
            String modelId,
            List<RecentSample> windowSamples,
            List<RecentSample> baselineSamples,
            Double liveCacheReadRate,
            Double baselineCacheReadRate,
            int activeSessions,
            long nowMs) {
        List<RecentSample> sortedWindow = new ArrayList<>(windowSamples);
        sortedWindow.sort(Comparator.comparingLong(RecentSample::at)
                .thenComparing(RecentSample::executionId));

        WindowStats live = computeSampleStats(sortedWindow);
        ModelRouteHealthBaseline baseline = buildBaseline(baselineSamples, baselineCacheReadRate);

        if (live.requests() == 0 && baseline == null) {
            return null;
        }

        String status = classifyStatus(live);
        long updatedAt = live.latestAt() > 0
                ? live.latestAt()
                : (baseline != null ? baseline.updatedAt() : nowMs);

        return new ModelRouteHealth(
                modelId,
                AUTH_TYPE_MANAGED,
                modelId,
                SOURCE_LOCAL,
                status,
                live.outputTokensPerSec(),
                live.generationTokensPerSec(),
                live.ttftP50Ms(),
                live.ttftP95Ms(),
                live.errorRate(),
                live.retryRate(),
                live.requests() > 0 ? liveCacheReadRate : null,
                live.requests(),
                live.errors(),
                live.retries(),
                live.consecutiveErrors(),
                live.sampleCount(),
                activeSessions,
                live.lastError(),
                updatedAt,
                baseline);
    }

    private static WindowStats computeSampleStats(List<RecentSample> sortedSamples) {
        int requests = sortedSamples.size();
        if (requests == 0) {
            return new WindowStats(0, 0, 0, 0, 0, 0.0, null, null, null, null, null, null, 0L, null, null);
        }

        int errors = 0;
        int retries = 0;
        int consecutiveErrors = 0;
        int sampleCount = 0;
        long totalOutputTokens = 0L;
        long totalEffectiveDurationMs = 0L;
        long totalGenOutputTokens = 0L;
        long totalGenerationMs = 0L;
        List<Long> ttfts = new ArrayList<>();
        long latestAt = 0L;
        Long lastSuccessAt = null;
        RecentSample latestErrorSample = null;

        for (RecentSample sample : sortedSamples) {
            if (sample.at() > latestAt) {
                latestAt = sample.at();
            }
            if (sample.isRetry()) {
                retries++;
            }
            if (sample.success()) {
                consecutiveErrors = 0;
                if (lastSuccessAt == null || sample.at() > lastSuccessAt) {
                    lastSuccessAt = sample.at();
                }
                if (sample.ttftMs() != null && sample.ttftMs() >= 0L) {
                    ttfts.add(sample.ttftMs());
                }
                if (sample.outputTokens() != null && sample.outputTokens() > 0L) {
                    Long effectiveDurationMs = resolveEffectiveDurationMs(sample);
                    if (effectiveDurationMs != null && effectiveDurationMs > 0L) {
                        totalOutputTokens += sample.outputTokens();
                        totalEffectiveDurationMs += effectiveDurationMs;
                        sampleCount++;
                    }
                    if (sample.generationMs() != null && sample.generationMs() > 0L) {
                        totalGenOutputTokens += sample.outputTokens();
                        totalGenerationMs += sample.generationMs();
                    }
                }
            } else {
                errors++;
                consecutiveErrors++;
                if (latestErrorSample == null || sample.at() >= latestErrorSample.at()) {
                    latestErrorSample = sample;
                }
            }
        }

        Double outputTokensPerSec = totalEffectiveDurationMs > 0L && totalOutputTokens > 0L
                ? round1(totalOutputTokens / (totalEffectiveDurationMs / 1000.0))
                : null;
        Double generationTokensPerSec = totalGenerationMs > 0L && totalGenOutputTokens > 0L
                ? round1(totalGenOutputTokens / (totalGenerationMs / 1000.0))
                : null;
        Long ttftP50Ms = computeMedian(ttfts);
        Long ttftP95Ms = percentileNearestRank(ttfts, 0.95);
        double errorRate = round3((double) errors / requests);
        Double retryRate = round3((double) retries / requests);
        ModelHealthLastError lastError = latestErrorSample == null ? null : toLastError(latestErrorSample);

        return new WindowStats(
                requests,
                errors,
                retries,
                consecutiveErrors,
                sampleCount,
                errorRate,
                retryRate,
                outputTokensPerSec,
                generationTokensPerSec,
                ttftP50Ms,
                ttftP95Ms,
                lastError,
                latestAt,
                lastSuccessAt,
                latestErrorSample);
    }

    private static ModelRouteHealthBaseline buildBaseline(
            List<RecentSample> baselineSamples,
            Double cacheReadRate) {
        if (baselineSamples.isEmpty()) {
            return null;
        }
        List<RecentSample> sorted = new ArrayList<>(baselineSamples);
        sorted.sort(Comparator.comparingLong(RecentSample::at)
                .thenComparing(RecentSample::executionId));
        WindowStats sampleStats = computeSampleStats(sorted);
        if (sampleStats.requests() <= 0) {
            return null;
        }
        return new ModelRouteHealthBaseline(
                BASELINE_WINDOW_MS,
                sampleStats.latestAt(),
                sampleStats.outputTokensPerSec(),
                sampleStats.generationTokensPerSec(),
                sampleStats.ttftP50Ms(),
                sampleStats.ttftP95Ms(),
                sampleStats.errorRate(),
                sampleStats.retryRate(),
                cacheReadRate,
                sampleStats.requests(),
                sampleStats.sampleCount());
    }

    private static String classifyStatus(WindowStats stats) {
        if (stats.requests() <= 0) {
            return STATUS_UNKNOWN;
        }
        if (stats.consecutiveErrors() >= UNHEALTHY_CONSECUTIVE_ERRORS) {
            return STATUS_UNHEALTHY;
        }
        RecentSample latestError = stats.latestErrorSample();
        if (latestError != null
                && (stats.lastSuccessAt() == null || latestError.at() > stats.lastSuccessAt())
                && isHardFaultStatusCode(latestError.statusCode())) {
            return STATUS_UNHEALTHY;
        }
        if (stats.requests() >= UNHEALTHY_MIN_REQUESTS && stats.errorRate() >= UNHEALTHY_ERROR_RATE) {
            return STATUS_UNHEALTHY;
        }
        if (stats.errors() >= 1) {
            return STATUS_DEGRADED;
        }
        if (stats.ttftP50Ms() != null && stats.ttftP50Ms() >= DEGRADED_TTFT_P50_MS) {
            return STATUS_DEGRADED;
        }
        if (stats.outputTokensPerSec() != null && stats.outputTokensPerSec() < DEGRADED_MIN_TOKENS_PER_SEC) {
            return STATUS_DEGRADED;
        }
        return STATUS_HEALTHY;
    }

    private static boolean isHardFaultStatusCode(Integer statusCode) {
        return statusCode != null && HARD_FAULT_STATUS_CODES.contains(statusCode);
    }

    private static Long resolveEffectiveDurationMs(RecentSample sample) {
        if (sample.ttftMs() != null && sample.generationMs() != null) {
            long sum = sample.ttftMs() + sample.generationMs();
            if (sum > 0L) {
                return sum;
            }
        }
        if (sample.durationMs() != null && sample.durationMs() > 0L) {
            return sample.durationMs();
        }
        return null;
    }

    static ModelHealthLastError toLastError(RecentSample sample) {
        String failureReason = mapFailureReason(sample.failureKind(), sample.statusCode(), sample.interrupted());
        String errorType = mapErrorType(sample.failureKind(), sample.statusCode(), sample.interrupted());
        return new ModelHealthLastError(
                sample.at(),
                sample.statusCode(),
                failureReason,
                errorType);
    }

    private static String mapFailureReason(String failureKind, Integer statusCode, boolean interrupted) {
        if (statusCode != null) {
            if (statusCode == 401) {
                return "authentication_failed";
            }
            if (statusCode == 402) {
                return "payment_required";
            }
            if (statusCode == 403) {
                return "permission_denied";
            }
            if (statusCode == 404) {
                return "not_found";
            }
            if (statusCode == 429) {
                return "rate_limited";
            }
            if (statusCode == 408 || statusCode == 504) {
                return "timeout";
            }
            if (statusCode == 503) {
                return "service_unavailable";
            }
            if (statusCode >= 500 && statusCode <= 599) {
                return "server_error";
            }
            if (statusCode >= 400 && statusCode <= 499) {
                return "invalid_request";
            }
        }
        if (failureKind != null) {
            return switch (failureKind.toLowerCase(Locale.ROOT)) {
                case "timeout" -> "timeout";
                case "transport" -> "network_error";
                case "http" -> "server_error";
                case "other" -> "unknown";
                default -> "unknown";
            };
        }
        return "unknown";
    }

    private static String mapErrorType(String failureKind, Integer statusCode, boolean interrupted) {
        if (statusCode != null) {
            return "http_" + statusCode;
        }
        if (failureKind != null) {
            return switch (failureKind.toLowerCase(Locale.ROOT)) {
                case "timeout" -> "timeout";
                case "transport" -> "transport";
                case "http" -> "http";
                case "other" -> interrupted ? "interrupted" : "error";
                default -> "error";
            };
        }
        return interrupted ? "interrupted" : null;
    }

    static Long computeMedian(List<Long> values) {
        if (values == null || values.isEmpty()) {
            return null;
        }
        List<Long> sorted = new ArrayList<>(values);
        sorted.sort(Long::compareTo);
        int mid = sorted.size() / 2;
        if (sorted.size() % 2 == 1) {
            return sorted.get(mid);
        }
        return Math.round((sorted.get(mid - 1) + sorted.get(mid)) / 2.0);
    }

    static Long percentileNearestRank(List<Long> values, double percentile) {
        if (values == null || values.isEmpty()) {
            return null;
        }
        List<Long> sorted = new ArrayList<>(values);
        sorted.sort(Long::compareTo);
        int index = Math.max(0, Math.min(sorted.size() - 1, (int) Math.ceil(percentile * sorted.size()) - 1));
        return sorted.get(index);
    }

    private static double round1(double value) {
        return Math.round(value * 10.0) / 10.0;
    }

    private static double round3(double value) {
        return Math.round(value * 1000.0) / 1000.0;
    }

    private static String normalizeModelId(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static String readNonBlankText(JsonNode node) {
        if (node == null || !node.isTextual()) {
            return null;
        }
        String trimmed = node.textValue().trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static long readNonNegativeLong(JsonNode node, long fallback) {
        Long value = readNullableNonNegativeLong(node);
        return value == null ? fallback : value;
    }

    private static Long readNullableNonNegativeLong(JsonNode node) {
        if (node == null || node.isNull() || !node.isNumber()) {
            return null;
        }
        double raw = node.doubleValue();
        if (!Double.isFinite(raw) || raw < 0.0) {
            return null;
        }
        return Math.round(raw);
    }

    private static Integer readNullableStatusCode(JsonNode node) {
        Long value = readNullableNonNegativeLong(node);
        if (value == null || value < 100L || value > 599L) {
            return null;
        }
        return value.intValue();
    }

    private record RecentSample(
            String executionId,
            String sessionId,
            String modelId,
            long at,
            boolean success,
            boolean interrupted,
            Long durationMs,
            Long ttftMs,
            Long generationMs,
            Long outputTokens,
            boolean isRetry,
            Integer statusCode,
            String failureKind) {
    }

    private record LatestSessionSample(String modelId, long at) {
    }

    private record TokenCounts(long prompt, long cached) {
        TokenCounts add(TokenCounts other) {
            return new TokenCounts(prompt + other.prompt, cached + other.cached);
        }
    }

    private record WindowStats(
            int requests,
            int errors,
            int retries,
            int consecutiveErrors,
            int sampleCount,
            double errorRate,
            Double retryRate,
            Double outputTokensPerSec,
            Double generationTokensPerSec,
            Long ttftP50Ms,
            Long ttftP95Ms,
            ModelHealthLastError lastError,
            long latestAt,
            Long lastSuccessAt,
            RecentSample latestErrorSample) {
    }
}
