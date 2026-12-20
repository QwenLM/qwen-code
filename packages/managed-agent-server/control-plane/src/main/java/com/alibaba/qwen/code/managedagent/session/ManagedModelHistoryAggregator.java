package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.repository.ManagedModelAttemptStore.RecentAttempts;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelAttemptStore.TurnWindow;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;

/** Pure bounded aggregator turning persisted model attempts and Turns into stats history. */
final class ManagedModelHistoryAggregator {
    static final int RECENT_ATTEMPT_WINDOW = 500;
    static final int MAX_RECENT_SAMPLES = 200;
    static final int MAX_RECENT_FAILURES = 50;
    static final int MAX_HISTORY_MINUTES = 60;
    static final int MAX_HISTORY_TURNS = 200;
    private static final long MINUTE_MS = 60_000L;
    private static final long MAX_SAFE = 9_007_199_254_740_991L;
    private static final JsonNodeFactory JSON = JsonNodeFactory.instance;

    private ManagedModelHistoryAggregator() { }

    record AggregatedTelemetry(ArrayNode recentSamples, boolean recentSamplesTruncated,
            ArrayNode recentFailures, ObjectNode failuresByKind, ObjectNode usageHistory) { }

    static AggregatedTelemetry aggregate(RecentAttempts recentAttempts, List<TurnWindow> turns,
            boolean turnsTruncated, List<Long> compactionTimestamps, long recordedTotalRequests) {
        List<JsonNode> chronological = new ArrayList<>(recentAttempts.items());
        chronological.sort(Comparator.comparingLong((JsonNode item) -> item.path("at").asLong())
                .thenComparing(item -> item.path("executionId").asText()));

        boolean samplesTruncated = recentAttempts.truncated() || chronological.size() > MAX_RECENT_SAMPLES;
        ArrayNode recentSamples = JSON.arrayNode();
        int sampleStart = Math.max(0, chronological.size() - MAX_RECENT_SAMPLES);
        for (int index = sampleStart; index < chronological.size(); index++) {
            recentSamples.add(chronological.get(index).deepCopy());
        }

        List<ObjectNode> failures = new ArrayList<>();
        Map<String, Long> failuresByKindMap = new TreeMap<>();
        Map<Long, MinuteAcc> minutes = new TreeMap<>();
        Map<String, TurnAcc> turnStats = new LinkedHashMap<>();
        String previousMainModelKey = null;
        boolean unattributedMainAttempts = false;

        for (JsonNode attempt : chronological) {
            long at = attempt.path("at").asLong();
            long durationMs = attempt.path("durationMs").asLong();
            String source = attempt.path("source").asText();
            String outcome = attempt.path("outcome").asText();
            boolean isError = !"success".equals(outcome);
            long minuteStart = Math.floorDiv(at, MINUTE_MS) * MINUTE_MS;
            MinuteAcc minute = minutes.computeIfAbsent(minuteStart, MinuteAcc::new);
            minute.requests++;
            if (isError) {
                minute.errors++;
            }
            minute.durationMs = saturateAdd(minute.durationMs, durationMs);
            JsonNode inputNode = attempt.path("inputTokens");
            JsonNode cachedNode = attempt.path("cachedTokens");
            if (inputNode.isIntegralNumber()) {
                long inputTokens = inputNode.longValue();
                if ("main".equals(source)) {
                    minute.contextTokens = minute.contextTokens == null
                            ? inputTokens : Math.max(minute.contextTokens, inputTokens);
                }
                if (cachedNode.isIntegralNumber()) {
                    minute.cacheInput = saturateAdd(minute.cacheInput, inputTokens);
                    minute.cached = saturateAdd(minute.cached, cachedNode.longValue());
                }
            }
            if (attempt.path("backoffRetryOrdinal").asLong() > 0) {
                minute.retryCount++;
            }
            if ("compression".equals(source)) {
                minute.compressionAttemptCount++;
            }
            if ("main".equals(source)) {
                String modelKey = attempt.path("modelKey").asText();
                if (previousMainModelKey != null && !Objects.equals(previousMainModelKey, modelKey)) {
                    minute.modelChangeCount++;
                }
                previousMainModelKey = modelKey;
            }

            JsonNode turnNode = attempt.path("turnId");
            if (turnNode.isTextual()) {
                String turnId = turnNode.textValue();
                TurnAcc acc = turnStats.computeIfAbsent(turnId, ignored -> new TurnAcc());
                acc.requests++;
                if (isError) {
                    acc.errors++;
                }
                acc.slowestMs = Math.max(acc.slowestMs, durationMs);
            } else if ("main".equals(source)) {
                unattributedMainAttempts = true;
            }

            if (isError) {
                String kind = classifyFailureKind(attempt);
                failuresByKindMap.merge(kind, 1L, ManagedModelHistoryAggregator::saturateAdd);
                ObjectNode failure = JSON.objectNode();
                failure.put("executionId", attempt.path("executionId").asText());
                failure.put("at", at);
                failure.put("source", source);
                failure.set("model", attempt.path("model").deepCopy());
                failure.put("modelKey", attempt.path("modelKey").asText());
                failure.set("turnId", attempt.path("turnId").deepCopy());
                failure.put("outcome", outcome);
                failure.set("failureKind", attempt.path("failureKind").deepCopy());
                failure.set("statusCode", attempt.path("statusCode").deepCopy());
                failure.put("kind", kind);
                failures.add(failure);
            }
        }

        for (Long timestamp : compactionTimestamps) {
            if (timestamp == null || timestamp < 0) {
                continue;
            }
            long minuteStart = Math.floorDiv(timestamp, MINUTE_MS) * MINUTE_MS;
            MinuteAcc minute = minutes.computeIfAbsent(minuteStart, MinuteAcc::new);
            minute.compactionRecordCount++;
        }

        ArrayNode recentFailures = JSON.arrayNode();
        int failureStart = Math.max(0, failures.size() - MAX_RECENT_FAILURES);
        for (int index = failureStart; index < failures.size(); index++) {
            recentFailures.add(failures.get(index));
        }

        ObjectNode failuresByKind = JSON.objectNode();
        failuresByKindMap.forEach(failuresByKind::put);

        List<MinuteAcc> minuteList = new ArrayList<>(minutes.values());
        boolean minutesTruncated = minuteList.size() > MAX_HISTORY_MINUTES;
        ArrayNode minuteArray = JSON.arrayNode();
        int minuteStartIndex = Math.max(0, minuteList.size() - MAX_HISTORY_MINUTES);
        for (int index = minuteStartIndex; index < minuteList.size(); index++) {
            MinuteAcc minute = minuteList.get(index);
            int compressionCount = Math.max(minute.compressionAttemptCount, minute.compactionRecordCount);
            ObjectNode node = minuteArray.addObject()
                    .put("startMs", minute.startMs)
                    .put("requests", minute.requests)
                    .put("errors", minute.errors)
                    .put("durationMs", minute.durationMs)
                    .put("cacheInput", minute.cacheInput)
                    .put("cached", minute.cached)
                    .put("retry", minute.retryCount > 0)
                    .put("compression", compressionCount > 0)
                    .put("modelChange", minute.modelChangeCount > 0)
                    .put("retryCount", minute.retryCount)
                    .put("compressionCount", compressionCount)
                    .put("modelChangeCount", minute.modelChangeCount);
            if (minute.contextTokens == null) {
                node.putNull("contextTokens");
            } else {
                node.put("contextTokens", minute.contextTokens);
            }
        }

        boolean missingProjectedAttempts = recordedTotalRequests > chronological.size();
        boolean turnsAttributionComplete = !recentAttempts.truncated()
                && !missingProjectedAttempts && !unattributedMainAttempts;
        List<TurnWindow> orderedTurns = new ArrayList<>(turns);
        orderedTurns.sort(Comparator.comparingLong(TurnWindow::createdAt).thenComparing(TurnWindow::turnId));
        ArrayNode turnArray = JSON.arrayNode();
        for (TurnWindow window : orderedTurns) {
            TurnAcc acc = turnStats.get(window.turnId());
            if (acc == null && !turnsAttributionComplete) {
                // Do not fabricate 0-request turn rows when attempts are missing,
                // truncated, or lack turn attribution (e.g. legacy v1 sessions).
                continue;
            }
            turnArray.addObject()
                    .put("turnId", window.turnId())
                    .put("startMs", window.createdAt())
                    .put("requests", acc == null ? 0 : acc.requests)
                    .put("errors", acc == null ? 0 : acc.errors)
                    .put("slowestMs", acc == null ? 0L : acc.slowestMs);
        }

        ObjectNode usageHistory = JSON.objectNode()
                .put("truncated", recentAttempts.truncated() || minutesTruncated || turnsTruncated
                        || missingProjectedAttempts || unattributedMainAttempts);
        usageHistory.set("minutes", minuteArray);
        usageHistory.set("turns", turnArray);

        return new AggregatedTelemetry(recentSamples, samplesTruncated, recentFailures, failuresByKind, usageHistory);
    }

    static String classifyFailureKind(JsonNode attempt) {
        JsonNode statusCode = attempt.path("statusCode");
        if (statusCode.isIntegralNumber()) {
            return "http_" + statusCode.intValue();
        }
        String outcome = attempt.path("outcome").asText();
        if ("cancelled".equals(outcome) || "interrupted".equals(outcome)) {
            return outcome;
        }
        JsonNode failureKind = attempt.path("failureKind");
        if (failureKind.isTextual()) {
            return failureKind.textValue();
        }
        return "other";
    }

    private static long saturateAdd(long left, long right) {
        if (left > MAX_SAFE - right) {
            return MAX_SAFE;
        }
        return left + right;
    }

    private static final class MinuteAcc {
        final long startMs;
        int requests;
        int errors;
        long durationMs;
        long cacheInput;
        long cached;
        Long contextTokens;
        int retryCount;
        int compressionAttemptCount;
        int compactionRecordCount;
        int modelChangeCount;

        MinuteAcc(long startMs) {
            this.startMs = startMs;
        }
    }

    private static final class TurnAcc {
        int requests;
        int errors;
        long slowestMs;
    }
}
