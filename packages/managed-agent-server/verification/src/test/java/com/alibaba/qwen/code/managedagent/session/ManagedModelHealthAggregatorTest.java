package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.model.ManagedModelHealthModels.ModelHealthSnapshot;
import com.alibaba.qwen.code.managedagent.model.ManagedModelHealthModels.ModelRouteHealth;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelHealthStore.SessionStatisticsProjection;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.stream.Collectors;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedModelHealthAggregatorTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final long NOW = 1_750_000_000_000L;

    @Test
    void aggregatesAcrossSessionsDeduplicatesExecutionsAndComputesMetrics() {
        ObjectNode stats1 = stats(NOW - 30_000L,
                List.of(
                        modelBucket("m1", "qwen3-coder-plus", 2, 0, 0, 1, 1000, 600, 300, 3_000, 2, 1_400, 2, 2_000, 300),
                        modelBucket("m-null", null, 1, 0, 0, 0, 100, 0, 50, 500, 1, 100, 1, 400, 50)),
                List.of(
                        // Effective duration = ttftMs(400) + generationMs(1600) = 2000ms -> 200 tokens
                        recent("exec-1", "m1", "main", "success", NOW - 120_000L, 2_500L, 400L, 1_600L, 200L, 0, null, null),
                        // Duplicate executionId should only count once across sessions
                        recent("exec-2", "m1", "main", "success", NOW - 60_000L, 1_500L, 600L, 900L, 100L, 1, null, null),
                        // Non-main and cancelled samples must be excluded
                        recent("exec-side", "m1", "side_query", "error", NOW - 50_000L, 100L, null, null, null, 0, 500, "http"),
                        recent("exec-cancel", "m1", "main", "cancelled", NOW - 40_000L, 100L, null, null, null, 0, null, null),
                        // Model with name == null must be ignored
                        recent("exec-null", "m-null", "main", "success", NOW - 30_000L, 500L, 100L, 400L, 50L, 0, null, null)));

        ObjectNode stats2 = stats(NOW - 10_000L,
                List.of(
                        modelBucket("mA", "qwen3-coder-plus", 2, 0, 0, 0, 1000, 200, 150, 1_500, 1, 1_000, 0, 0, 0)),
                List.of(
                        // Duplicate of exec-2 from another snapshot -> deduped
                        recent("exec-2", "mA", "main", "success", NOW - 60_000L, 1_500L, 600L, 900L, 100L, 1, null, null),
                        // Falls back to durationMs=1000ms when generationMs is absent -> 150 tokens
                        recent("exec-3", "mA", "main", "success", NOW - 20_000L, 1_000L, 1_000L, null, 150L, 0, null, null)));

        ModelHealthSnapshot snapshot = ManagedModelHealthAggregator.aggregate(
                List.of(
                        projection("session-1", "ws-1", NOW - 30_000L, stats1),
                        projection("session-2", "ws-1", NOW - 10_000L, stats2),
                        new SessionStatisticsProjection("session-corrupt", "ws-1", NOW, "stats", JSON.createArrayNode())),
                NOW);

        assertThat(snapshot.v()).isEqualTo(1);
        assertThat(snapshot.generatedAt()).isEqualTo(NOW);
        assertThat(snapshot.windowMs()).isEqualTo(900_000L);
        assertThat(snapshot.activeSessionWindowMs()).isEqualTo(300_000L);
        assertThat(snapshot.routes()).hasSize(1);

        ModelRouteHealth route = snapshot.routes().getFirst();
        assertThat(route.routeKey()).isEqualTo("qwen3-coder-plus");
        assertThat(route.authType()).isEqualTo("managed");
        assertThat(route.modelId()).isEqualTo("qwen3-coder-plus");
        assertThat(route.source()).isEqualTo("local");
        assertThat(route.status()).isEqualTo("healthy");
        assertThat(route.requests()).isEqualTo(3);
        assertThat(route.errors()).isEqualTo(0);
        assertThat(route.retries()).isEqualTo(1);
        assertThat(route.consecutiveErrors()).isEqualTo(0);
        assertThat(route.sampleCount()).isEqualTo(3);
        assertThat(route.activeSessions()).isEqualTo(2);
        // outputTokensPerSec: (200 + 100 + 150) / ((2000 + 1500 + 1000) / 1000) = 450 / 4.5 = 100.0
        assertThat(route.outputTokensPerSec()).isEqualTo(100.0);
        // generationTokensPerSec: (200 + 100) / ((1600 + 900) / 1000) = 300 / 2.5 = 120.0
        assertThat(route.generationTokensPerSec()).isEqualTo(120.0);
        // ttfts sorted: [400, 600, 1000] -> median=600, p95 nearest-rank ceil(0.95*3)-1 = 2 -> 1000
        assertThat(route.ttftP50Ms()).isEqualTo(600L);
        assertThat(route.ttftP95Ms()).isEqualTo(1_000L);
        assertThat(route.errorRate()).isEqualTo(0.0);
        assertThat(route.retryRate()).isEqualTo(0.333);
        // cacheReadRate: (600 + 200) / (1000 + 1000) = 0.4
        assertThat(route.cacheReadRate()).isEqualTo(0.4);
        assertThat(route.lastError()).isNull();
        assertThat(route.updatedAt()).isEqualTo(NOW - 20_000L);
    }

    @Test
    void classifiesHardFaultConsecutiveErrorsHighErrorRateDegradedAndUnknownWithBaseline() {
        // Model A: single 401 after a success -> unhealthy (hard fault)
        ObjectNode hardFault = stats(NOW - 5_000L,
                List.of(modelBucket("m", "model-a-hard-fault", 1, 1, 0, 0, 100, 0, 50, 500, 1, 200, 1, 300, 50)),
                List.of(
                        recent("hf-1", "m", "main", "success", NOW - 60_000L, 500L, 200L, 300L, 50L, 0, null, null),
                        recent("hf-2", "m", "main", "error", NOW - 5_000L, 100L, null, null, null, 0, 401, "http")));

        // Model B: hard fault 403 followed by a newer success -> only degraded (errors >= 1), NOT unhealthy
        ObjectNode recovered = stats(NOW - 5_000L,
                List.of(modelBucket("m", "model-b-recovered", 1, 1, 0, 0, 100, 0, 50, 500, 1, 200, 1, 300, 50)),
                List.of(
                        recent("rec-1", "m", "main", "error", NOW - 60_000L, 100L, null, null, null, 0, 403, "http"),
                        recent("rec-2", "m", "main", "success", NOW - 5_000L, 500L, 200L, 300L, 50L, 0, null, null)));

        // Model C: 2 consecutive errors -> unhealthy
        ObjectNode consecutive = stats(NOW - 5_000L,
                List.of(modelBucket("m", "model-c-consecutive", 1, 2, 0, 0, 100, 0, 50, 500, 1, 200, 1, 300, 50)),
                List.of(
                        recent("con-1", "m", "main", "success", NOW - 120_000L, 500L, 200L, 300L, 50L, 0, null, null),
                        recent("con-2", "m", "main", "error", NOW - 60_000L, 100L, null, null, null, 0, 503, "http"),
                        recent("con-3", "m", "main", "error", NOW - 5_000L, 100L, null, null, null, 1, null, "timeout")));

        // Model D: slow TTFT >= 6000ms -> degraded
        ObjectNode slowTtft = stats(NOW - 5_000L,
                List.of(modelBucket("m", "model-d-slow-ttft", 1, 0, 0, 0, 100, 0, 500, 7_000, 1, 6_000, 1, 1_000, 500)),
                List.of(
                        recent("st-1", "m", "main", "success", NOW - 5_000L, 7_000L, 6_000L, 1_000L, 500L, 0, null, null)));

        // Model E: slow outputTokensPerSec < 12 -> degraded (10 tokens / 1s = 10.0)
        ObjectNode slowTps = stats(NOW - 5_000L,
                List.of(modelBucket("m", "model-e-slow-tps", 1, 0, 0, 0, 100, 0, 10, 1_000, 1, 200, 1, 800, 10)),
                List.of(
                        recent("sp-1", "m", "main", "success", NOW - 5_000L, 1_000L, 200L, 800L, 10L, 0, null, null)));

        // Model F: samples outside 15m live window (2 hours ago) -> live status MUST stay unknown, baseline populated
        long twoHoursAgo = NOW - 2L * 60L * 60L * 1000L;
        ObjectNode historicalOnly = stats(twoHoursAgo,
                List.of(modelBucket("m", "model-f-historical", 10, 1, 0, 2, 2_000, 1_000, 1_000, 10_000, 10, 5_000, 10, 5_000, 1_000)),
                List.of(
                        recent("hist-1", "m", "main", "success", twoHoursAgo, 1_000L, 300L, 700L, 100L, 0, null, null)));

        // Model G: requests >= 3 && errorRate >= 0.5 without 2 consecutive errors (err, ok, err, ok -> 2/4 = 0.5)
        ObjectNode halfError = stats(NOW - 5_000L,
                List.of(modelBucket("m", "model-g-half-error", 2, 2, 0, 0, 100, 0, 100, 1_000, 2, 400, 2, 600, 100)),
                List.of(
                        recent("he-1", "m", "main", "error", NOW - 40_000L, 100L, null, null, null, 0, 500, "http"),
                        recent("he-2", "m", "main", "success", NOW - 30_000L, 500L, 200L, 300L, 50L, 0, null, null),
                        recent("he-3", "m", "main", "error", NOW - 20_000L, 100L, null, null, null, 0, 500, "http"),
                        recent("he-4", "m", "main", "success", NOW - 10_000L, 500L, 200L, 300L, 50L, 0, null, null)));

        ModelHealthSnapshot snapshot = ManagedModelHealthAggregator.aggregate(
                List.of(
                        projection("s-a", "ws-1", NOW - 5_000L, hardFault),
                        projection("s-b", "ws-1", NOW - 5_000L, recovered),
                        projection("s-c", "ws-1", NOW - 5_000L, consecutive),
                        projection("s-d", "ws-1", NOW - 5_000L, slowTtft),
                        projection("s-e", "ws-1", NOW - 5_000L, slowTps),
                        projection("s-f", "ws-1", twoHoursAgo, historicalOnly),
                        projection("s-g", "ws-1", NOW - 5_000L, halfError)),
                NOW);

        Map<String, ModelRouteHealth> byModel = snapshot.routes().stream()
                .collect(Collectors.toMap(ModelRouteHealth::modelId, Function.identity()));

        assertThat(byModel.get("model-a-hard-fault").status()).isEqualTo("unhealthy");
        assertThat(byModel.get("model-a-hard-fault").lastError().statusCode()).isEqualTo(401);
        assertThat(byModel.get("model-a-hard-fault").lastError().failureReason()).isEqualTo("authentication_failed");
        assertThat(byModel.get("model-a-hard-fault").lastError().errorType()).isEqualTo("http_401");

        assertThat(byModel.get("model-b-recovered").status()).isEqualTo("degraded");
        assertThat(byModel.get("model-c-consecutive").status()).isEqualTo("unhealthy");
        assertThat(byModel.get("model-c-consecutive").consecutiveErrors()).isEqualTo(2);
        assertThat(byModel.get("model-c-consecutive").lastError().failureReason()).isEqualTo("timeout");

        assertThat(byModel.get("model-d-slow-ttft").status()).isEqualTo("degraded");
        assertThat(byModel.get("model-e-slow-tps").status()).isEqualTo("degraded");
        assertThat(byModel.get("model-g-half-error").status()).isEqualTo("unhealthy");

        ModelRouteHealth historical = byModel.get("model-f-historical");
        assertThat(historical.status()).isEqualTo("unknown");
        assertThat(historical.requests()).isEqualTo(0);
        assertThat(historical.activeSessions()).isEqualTo(0);
        assertThat(historical.cacheReadRate()).isNull();
        assertThat(historical.baseline()).isNotNull();
        assertThat(historical.baseline().requests()).isEqualTo(1);
        assertThat(historical.baseline().updatedAt()).isEqualTo(twoHoursAgo);
        assertThat(historical.baseline().cacheReadRate()).isEqualTo(0.5);
        assertThat(historical.baseline().ttftP50Ms()).isEqualTo(300L);
        assertThat(historical.baseline().outputTokensPerSec()).isEqualTo(100.0);
        assertThat(historical.baseline().generationTokensPerSec()).isEqualTo(142.9);
    }

    @Test
    void activeSessionsTracksOnlyLatestMainModelWithinFiveMinutes() {
        ObjectNode switchedSession = stats(NOW - 10_000L,
                List.of(
                        modelBucket("m1", "model-old", 1, 0, 0, 0, 100, 0, 50, 500, 1, 200, 1, 300, 50),
                        modelBucket("m2", "model-new", 1, 0, 0, 0, 100, 0, 50, 500, 1, 200, 1, 300, 50)),
                List.of(
                        recent("sw-1", "m1", "main", "success", NOW - 120_000L, 500L, 200L, 300L, 50L, 0, null, null),
                        recent("sw-2", "m2", "main", "success", NOW - 30_000L, 500L, 200L, 300L, 50L, 0, null, null)));

        // Session whose latest main sample is 10 minutes ago (inside 15m window, outside 5m active window)
        ObjectNode idleSession = stats(NOW - 600_000L,
                List.of(modelBucket("m1", "model-old", 1, 0, 0, 0, 100, 0, 50, 500, 1, 200, 1, 300, 50)),
                List.of(recent("idle-1", "m1", "main", "success", NOW - 600_000L, 500L, 200L, 300L, 50L, 0, null, null)));

        ModelHealthSnapshot snapshot = ManagedModelHealthAggregator.aggregate(
                List.of(
                        projection("s-switch", "ws-1", NOW - 10_000L, switchedSession),
                        projection("s-idle", "ws-1", NOW - 600_000L, idleSession)),
                NOW);

        Map<String, ModelRouteHealth> byModel = snapshot.routes().stream()
                .collect(Collectors.toMap(ModelRouteHealth::modelId, Function.identity()));

        assertThat(byModel.get("model-old").activeSessions()).isEqualTo(0);
        assertThat(byModel.get("model-new").activeSessions()).isEqualTo(1);
    }

    @Test
    void computesMedianAndNearestRankP95Correctly() {
        assertThat(ManagedModelHealthAggregator.computeMedian(List.of(100L, 300L, 500L, 700L))).isEqualTo(400L);
        assertThat(ManagedModelHealthAggregator.percentileNearestRank(
                List.of(100L, 200L, 300L, 400L, 500L, 600L, 700L, 800L, 900L, 1_000L), 0.95))
                .isEqualTo(1_000L);
        assertThat(ManagedModelHealthAggregator.percentileNearestRank(
                List.of(100L, 200L, 300L, 400L, 500L, 600L, 700L, 800L, 900L, 1_000L,
                        1_100L, 1_200L, 1_300L, 1_400L, 1_500L, 1_600L, 1_700L, 1_800L, 1_900L, 2_000L), 0.95))
                .isEqualTo(1_900L);
    }

    @Test
    void toleratesBoundedClockSkewAndHandlesZeroTimestampHardFault() {
        // +5s skew from another replica must be included; +120s far-future timestamp must be ignored
        ObjectNode skew = stats(NOW + 5_000L,
                List.of(modelBucket("m", "skew-model", 1, 0, 0, 0, 100, 0, 100, 1_000, 1, 200, 1, 800, 100)),
                List.of(
                        recent("skew-ok", "m", "main", "success", NOW + 5_000L, 1_000L, 200L, 800L, 100L, 0, null, null),
                        recent("skew-far", "m", "main", "error", NOW + 120_000L, 100L, null, null, null, 0, 401, "http")));

        ModelHealthSnapshot skewSnap = ManagedModelHealthAggregator.aggregate(
                List.of(projection("s-skew", "ws-1", NOW + 5_000L, skew)),
                NOW);
        assertThat(skewSnap.routes()).hasSize(1);
        assertThat(skewSnap.routes().getFirst().status()).isEqualTo("healthy");
        assertThat(skewSnap.routes().getFirst().requests()).isEqualTo(1);
        assertThat(skewSnap.routes().getFirst().activeSessions()).isEqualTo(1);

        // Single 401 at timestamp 0 with no prior successes must still be classified unhealthy
        ObjectNode zeroTs = stats(0L,
                List.of(modelBucket("m", "epoch-zero-model", 0, 1, 0, 0, 100, 0, 0, 100, 0, 0, 0, 0, 0)),
                List.of(recent("zero-hf", "m", "main", "error", 0L, 100L, null, null, null, 0, 401, "http")));
        ModelHealthSnapshot zeroSnap = ManagedModelHealthAggregator.aggregate(
                List.of(projection("s-zero", "ws-1", 0L, zeroTs)),
                10_000L);
        assertThat(zeroSnap.routes()).hasSize(1);
        assertThat(zeroSnap.routes().getFirst().status()).isEqualTo("unhealthy");
    }

    @Test
    void excludesOlderSwitchedModelFrom24hBaselineWhenSessionObservedAtAdvances() {
        long fortyEightHoursAgo = NOW - 48L * 60L * 60L * 1000L;
        long fiveSecondsAgo = NOW - 5_000L;
        ObjectNode switchedSession = stats(fiveSecondsAgo,
                List.of(
                        modelBucket("m-old", "model-old-48h", 1, 0, 0, 0, 500, 200, 100, 1_000, 1, 300, 1, 700, 100),
                        modelBucket("m-new", "model-new-now", 1, 0, 0, 0, 500, 250, 120, 1_000, 1, 250, 1, 750, 120)),
                List.of(
                        recent("old-1", "m-old", "main", "success", fortyEightHoursAgo, 1_000L, 300L, 700L, 100L, 0, null, null),
                        recent("new-1", "m-new", "main", "success", fiveSecondsAgo, 1_000L, 250L, 750L, 120L, 0, null, null)));

        ModelHealthSnapshot snapshot = ManagedModelHealthAggregator.aggregate(
                List.of(projection("s-switched", "ws-1", fiveSecondsAgo, switchedSession)),
                NOW);

        assertThat(snapshot.routes()).hasSize(1);
        ModelRouteHealth only = snapshot.routes().getFirst();
        assertThat(only.modelId()).isEqualTo("model-new-now");
        assertThat(only.baseline()).isNotNull();
        assertThat(only.baseline().requests()).isEqualTo(1);
        assertThat(only.baseline().updatedAt()).isEqualTo(fiveSecondsAgo);
    }

    @Test
    void omitsCacheReadRateWhenCachedUsageUnknownAndPreservesMeasuredZero() {
        long tenSecondsAgo = NOW - 10_000L;
        ObjectNode unknownCache = stats(tenSecondsAgo,
                List.of(modelBucketWithUsageKnown("m-unk", "model-cache-unknown", 1, 0, 0, 0,
                        100, 0, 50, 1_000, 1, 200, 1, 800, 50, 1, 0)),
                List.of(recent("unk-1", "m-unk", "main", "success", tenSecondsAgo, 1_000L, 200L, 800L, 50L, 0, null, null)));

        ObjectNode measuredZero = stats(tenSecondsAgo,
                List.of(modelBucketWithUsageKnown("m-zero", "model-cache-zero", 1, 0, 0, 0,
                        100, 0, 50, 1_000, 1, 200, 1, 800, 50, 1, 1)),
                List.of(recent("zero-1", "m-zero", "main", "success", tenSecondsAgo, 1_000L, 200L, 800L, 50L, 0, null, null)));

        ModelHealthSnapshot snapshot = ManagedModelHealthAggregator.aggregate(
                List.of(
                        projection("s-unk", "ws-1", tenSecondsAgo, unknownCache),
                        projection("s-zero", "ws-1", tenSecondsAgo, measuredZero)),
                NOW);

        Map<String, ModelRouteHealth> byModel = snapshot.routes().stream()
                .collect(Collectors.toMap(ModelRouteHealth::modelId, Function.identity()));

        assertThat(byModel.get("model-cache-unknown").cacheReadRate()).isNull();
        assertThat(byModel.get("model-cache-unknown").baseline().cacheReadRate()).isNull();

        assertThat(byModel.get("model-cache-zero").cacheReadRate()).isEqualTo(0.0);
        assertThat(byModel.get("model-cache-zero").baseline().cacheReadRate()).isEqualTo(0.0);
    }

    @Test
    void aggregatesSuccessAndPreResponseFailureUnderOneRequestedModelId() {
        ObjectNode stats = stats(NOW - 10_000L,
                List.of(modelBucket("m", "test-model", 2, 1, 0, 0,
                        300, 150, 80, 3_000, 2, 700, 2, 2_000, 80)),
                List.of(
                        recent("fail-1", "m", "main", "error", NOW - 30_000L, 100L, null, null, null, 0, 503, "http"),
                        recent("ok-1", "m", "main", "success", NOW - 20_000L, 2_000L, 300L, 1_700L, 40L, 0, null, null),
                        recent("ok-2", "m", "main", "success", NOW - 10_000L, 2_000L, 400L, 1_600L, 40L, 0, null, null)));

        ModelHealthSnapshot snapshot = ManagedModelHealthAggregator.aggregate(
                List.of(projection("s-alias", "ws-1", NOW - 10_000L, stats)),
                NOW);

        assertThat(snapshot.routes()).hasSize(1);
        ModelRouteHealth route = snapshot.routes().getFirst();
        assertThat(route.modelId()).isEqualTo("test-model");
        assertThat(route.status()).isEqualTo("degraded");
        assertThat(route.requests()).isEqualTo(3);
        assertThat(route.errors()).isEqualTo(1);
        assertThat(route.errorRate()).isEqualTo(0.333);
        assertThat(route.ttftP50Ms()).isEqualTo(350L);
        assertThat(route.ttftP95Ms()).isEqualTo(400L);
        assertThat(route.outputTokensPerSec()).isEqualTo(20.0);
        assertThat(route.generationTokensPerSec()).isEqualTo(24.2);
        assertThat(route.cacheReadRate()).isEqualTo(0.5);
    }

    private static SessionStatisticsProjection projection(
            String sessionId, String workspaceId, long settledAt, JsonNode stats) {
        return new SessionStatisticsProjection(sessionId, workspaceId, settledAt, "session.model_statistics.v1", stats);
    }

    private static ObjectNode stats(long observedAt, List<ObjectNode> models, List<ObjectNode> recent) {
        ObjectNode root = JSON.createObjectNode();
        root.put("schemaVersion", 1);
        root.put("observedAt", observedAt);
        ArrayNode modelsArr = root.putArray("models");
        models.forEach(modelsArr::add);
        ArrayNode recentArr = root.putArray("recent");
        recent.forEach(recentArr::add);
        return root;
    }

    private static ObjectNode modelBucket(
            String key,
            String name,
            long success,
            long error,
            long interrupted,
            long backoffRetries,
            long prompt,
            long cached,
            long candidates,
            long latencyMs,
            long ttftCount,
            long totalTtftMs,
            long generationCount,
            long totalGenerationMs,
            long throughputOutputTokens) {
        long total = success + error + interrupted;
        long known = prompt > 0 ? Math.max(1L, total) : 0L;
        return modelBucketWithUsageKnown(key, name, success, error, interrupted, backoffRetries,
                prompt, cached, candidates, latencyMs, ttftCount, totalTtftMs,
                generationCount, totalGenerationMs, throughputOutputTokens, known, known);
    }

    private static ObjectNode modelBucketWithUsageKnown(
            String key,
            String name,
            long success,
            long error,
            long interrupted,
            long backoffRetries,
            long prompt,
            long cached,
            long candidates,
            long latencyMs,
            long ttftCount,
            long totalTtftMs,
            long generationCount,
            long totalGenerationMs,
            long throughputOutputTokens,
            long promptKnown,
            long cachedKnown) {
        ObjectNode entry = JSON.createObjectNode();
        entry.put("key", key);
        if (name == null) {
            entry.putNull("name");
        } else {
            entry.put("name", name);
        }
        ObjectNode metrics = entry.putObject("metrics");
        ObjectNode reqs = metrics.putObject("requests");
        reqs.put("total", success + error + interrupted);
        reqs.put("success", success);
        reqs.put("error", error);
        reqs.put("cancelled", 0);
        reqs.put("interrupted", interrupted);
        metrics.put("backoffRetries", backoffRetries);
        metrics.put("latencyMs", latencyMs);
        ObjectNode tokens = metrics.putObject("tokens");
        tokens.put("prompt", prompt);
        tokens.put("cached", cached);
        tokens.put("candidates", candidates);
        tokens.put("thoughts", 0);
        tokens.put("tool", 0);
        tokens.put("total", prompt + candidates);
        ObjectNode usageKnown = metrics.putObject("usageKnown");
        usageKnown.put("prompt", promptKnown);
        usageKnown.put("cached", cachedKnown);
        usageKnown.put("candidates", promptKnown);
        usageKnown.put("thoughts", promptKnown);
        usageKnown.put("total", promptKnown);
        ObjectNode timing = metrics.putObject("timing");
        timing.put("ttftCount", ttftCount);
        timing.put("totalTtftMs", totalTtftMs);
        timing.put("generationCount", generationCount);
        timing.put("totalGenerationMs", totalGenerationMs);
        timing.put("throughputOutputTokens", throughputOutputTokens);
        return entry;
    }

    private static ObjectNode recent(
            String executionId,
            String modelKey,
            String source,
            String outcome,
            long at,
            long durationMs,
            Long ttftMs,
            Long generationMs,
            Long outputTokens,
            int backoffRetryOrdinal,
            Integer statusCode,
            String failureKind) {
        ObjectNode item = JSON.createObjectNode();
        item.put("executionId", executionId);
        item.put("modelKey", modelKey);
        item.put("source", source);
        item.put("outcome", outcome);
        item.put("at", at);
        item.put("durationMs", durationMs);
        if (ttftMs != null) {
            item.put("ttftMs", ttftMs);
        }
        if (generationMs != null) {
            item.put("generationMs", generationMs);
        }
        if (outputTokens != null) {
            item.put("outputTokens", outputTokens);
        }
        item.put("backoffRetryOrdinal", backoffRetryOrdinal);
        if (statusCode != null) {
            item.put("statusCode", statusCode);
        }
        if (failureKind != null) {
            item.put("failureKind", failureKind);
        }
        return item;
    }
}
