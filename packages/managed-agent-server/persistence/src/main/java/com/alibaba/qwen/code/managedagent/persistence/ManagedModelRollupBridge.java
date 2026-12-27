package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository.RollupDelta;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Projects monotonic deltas from committed native model-statistics snapshots
 * into {@code ma_usage_rollup_hourly} under the existing Session fence.
 */
final class ManagedModelRollupBridge {
    private ManagedModelRollupBridge() {
    }

    static void projectStatisticsDelta(
            JdbcTemplate jdbc,
            ManagedUsageRollupRepository rollupStore,
            String tenantId,
            String workspaceId,
            String sessionId,
            JsonNode previousStats,
            JsonNode currentStats,
            long occurredAtMs) {
        if (rollupStore == null || currentStats == null || !currentStats.isObject()
                || tenantId == null || tenantId.isBlank()
                || workspaceId == null || workspaceId.isBlank()) {
            return;
        }
        JsonNode models = currentStats.path("models");
        if (!models.isArray() || models.isEmpty()) {
            return;
        }
        Map<String, JsonNode> prevModels = indexModels(previousStats);
        Map<String, long[]> recentHttpCodes = newHttpFailuresByModel(previousStats, currentStats);
        SessionAttribution attribution =
                resolveSessionAttribution(jdbc, tenantId, sessionId, previousStats, currentStats);
        if (attribution == null || (attribution.ownerOnly()
                && (attribution.ownerActorKey() == null
                || attribution.ownerActorKey().isBlank()))) {
            return;
        }
        String sourceKind = attribution.sourceKind();
        String ownerActorKey = attribution.ownerOnly()
                ? attribution.ownerActorKey() : "";
        long safeTimestamp = Math.max(0L, occurredAtMs);
        long bucketHourMs = ManagedUsageRollupRepository.floorToHour(safeTimestamp);

        for (JsonNode model : models) {
            String key = model.path("key").asText("");
            if (key.length() != 64) {
                continue;
            }
            String displayName = model.path("name").isTextual()
                    ? model.path("name").textValue() : key.substring(0, 12);
            JsonNode cur = model.path("metrics");
            JsonNode prev = prevModels.get(key);

            long reqTotal = delta(cur.path("requests").path("total"), prev, "requests", "total");
            long reqSuccess = delta(cur.path("requests").path("success"), prev, "requests", "success");
            long reqError = delta(cur.path("requests").path("error"), prev, "requests", "error");
            long promptTokens = delta(cur.path("tokens").path("prompt"), prev, "tokens", "prompt");
            long outputTokens = delta(cur.path("tokens").path("candidates"), prev, "tokens", "candidates");
            long cachedTokens = delta(cur.path("tokens").path("cached"), prev, "tokens", "cached");
            long cacheKnownReqs = delta(cur.path("usageKnown").path("cached"), prev, "usageKnown", "cached");
            long cacheKnownPrompt;
            if (cacheKnownReqs <= 0L) {
                cacheKnownPrompt = 0L;
            } else if (reqTotal <= 0L || cacheKnownReqs >= reqTotal) {
                cacheKnownPrompt = promptTokens;
            } else {
                long estimated = (promptTokens * cacheKnownReqs) / reqTotal;
                cacheKnownPrompt = Math.min(promptTokens, Math.max(cachedTokens, estimated));
            }

            long ttftCount = delta(cur.path("timing").path("ttftCount"), prev, "timing", "ttftCount");
            long totalTtftMs = delta(cur.path("timing").path("totalTtftMs"), prev, "timing", "totalTtftMs");
            long genCount = delta(cur.path("timing").path("generationCount"), prev, "timing", "generationCount");
            long totalGenMs = delta(cur.path("timing").path("totalGenerationMs"), prev, "timing", "totalGenerationMs");
            long throughputOut = delta(cur.path("timing").path("throughputOutputTokens"),
                    prev, "timing", "throughputOutputTokens");
            long throughputTtftMs = (throughputOut > 0L && ttftCount > 0L && genCount > 0L) ? totalTtftMs : 0L;
            long throughputGenMs = (throughputOut > 0L && ttftCount > 0L && genCount > 0L) ? totalGenMs : 0L;

            long backoffRetries = delta(cur.path("backoffRetries"), prev, "backoffRetries", null);
            long httpFail = delta(cur.path("failures").path("http"), prev, "failures", "http");
            long transportFail = delta(cur.path("failures").path("transport"), prev, "failures", "transport");
            long timeoutFail = delta(cur.path("failures").path("timeout"), prev, "failures", "timeout");
            long otherFail = delta(cur.path("failures").path("other"), prev, "failures", "other");

            long[] httpSplit = recentHttpCodes.getOrDefault(key, new long[]{0L, 0L});
            long fail429 = Math.min(httpFail, httpSplit[0]);
            long fail5xx = Math.min(Math.max(0L, httpFail - fail429), httpSplit[1]);
            long failOther = Math.max(0L, httpFail - fail429 - fail5xx) + transportFail + otherFail;

            if (reqTotal == 0L && promptTokens == 0L && outputTokens == 0L && backoffRetries == 0L) {
                continue;
            }
            rollupStore.upsertIncrement(new RollupDelta(
                    tenantId,
                    bucketHourMs,
                    workspaceId,
                    ownerActorKey,
                    sourceKind,
                    key,
                    displayName,
                    reqTotal,
                    reqSuccess,
                    reqError,
                    promptTokens,
                    outputTokens,
                    cachedTokens,
                    cacheKnownPrompt,
                    cacheKnownReqs,
                    totalTtftMs,
                    ttftCount,
                    totalGenMs,
                    genCount,
                    throughputOut,
                    throughputTtftMs,
                    throughputGenMs,
                    backoffRetries,
                    fail429,
                    fail5xx,
                    timeoutFail,
                    failOther,
                    0L,
                    0L,
                    0L,
                    0L,
                    safeTimestamp));
        }
    }

    private static Map<String, JsonNode> indexModels(JsonNode stats) {
        Map<String, JsonNode> index = new HashMap<>();
        if (stats == null || !stats.path("models").isArray()) {
            return index;
        }
        for (JsonNode model : stats.path("models")) {
            String key = model.path("key").asText("");
            if (!key.isEmpty()) {
                index.put(key, model.path("metrics"));
            }
        }
        return index;
    }

    private static Map<String, long[]> newHttpFailuresByModel(JsonNode previousStats, JsonNode currentStats) {
        Set<String> seen = new HashSet<>();
        if (previousStats != null && previousStats.path("recent").isArray()) {
            for (JsonNode sample : previousStats.path("recent")) {
                String execId = sample.path("executionId").asText("");
                if (!execId.isEmpty()) {
                    seen.add(execId);
                }
            }
        }
        Map<String, long[]> counts = new HashMap<>();
        if (currentStats.path("recent").isArray()) {
            for (JsonNode sample : currentStats.path("recent")) {
                String execId = sample.path("executionId").asText("");
                if (execId.isEmpty() || seen.contains(execId)) {
                    continue;
                }
                if (!"http".equals(sample.path("failureKind").asText(""))) {
                    continue;
                }
                int code = sample.path("statusCode").asInt(0);
                String modelKey = sample.path("modelKey").asText("");
                if (modelKey.isEmpty()) {
                    continue;
                }
                long[] pair = counts.computeIfAbsent(modelKey, ignored -> new long[]{0L, 0L});
                if (code == 429) {
                    pair[0]++;
                } else if (code >= 500 && code < 600) {
                    pair[1]++;
                }
            }
        }
        return counts;
    }

    private record SessionAttribution(
            String sourceKind, String ownerActorKey, boolean ownerOnly) {
    }

    private static SessionAttribution resolveSessionAttribution(
            JdbcTemplate jdbc,
            String tenantId,
            String sessionId,
            JsonNode previousStats,
            JsonNode currentStats) {
        List<SessionAttribution> rows = jdbc.query(
                "SELECT parent_session_id, owner_only, owner_actor_key"
                        + " FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                (rs, rowNum) -> {
                    String parent = rs.getString("parent_session_id");
                    boolean hasParent = parent != null && !parent.isBlank();
                    boolean ownerOnly = rs.getInt("owner_only") == 1;
                    return new SessionAttribution(
                            hasParent ? "sub_session" : null,
                            rs.getString("owner_actor_key"),
                            ownerOnly);
                },
                tenantId, sessionId);
        if (rows.isEmpty()) {
            return null;
        }
        SessionAttribution row = rows.getFirst();
        String sourceKind = row.sourceKind() != null
                ? row.sourceKind()
                : resolveSourceKind(previousStats, currentStats);
        return new SessionAttribution(sourceKind, row.ownerActorKey(), row.ownerOnly());
    }

    private static String resolveSourceKind(JsonNode previousStats, JsonNode currentStats) {
        long mainDelta = sourceRequestsDelta(previousStats, currentStats, "main");
        long auxDelta = sourceRequestsDelta(previousStats, currentStats, "hook")
                + sourceRequestsDelta(previousStats, currentStats, "compression");
        if (mainDelta == 0L && auxDelta > 0L) {
            return "side_query";
        }
        return "main";
    }

    private static long sourceRequestsDelta(JsonNode prev, JsonNode cur, String source) {
        long curVal = cur.path("sources").path(source).path("requests").path("total").asLong(0L);
        long prevVal = prev == null
                ? 0L : prev.path("sources").path(source).path("requests").path("total").asLong(0L);
        return Math.max(0L, curVal - prevVal);
    }

    private static long delta(JsonNode currentField, JsonNode prevMetrics, String field, String subField) {
        long curVal = currentField == null ? 0L : currentField.asLong(0L);
        long prevVal = 0L;
        if (prevMetrics != null) {
            JsonNode prevField = subField == null
                    ? prevMetrics.path(field) : prevMetrics.path(field).path(subField);
            prevVal = prevField.asLong(0L);
        }
        return Math.max(0L, curVal - prevVal);
    }
}
