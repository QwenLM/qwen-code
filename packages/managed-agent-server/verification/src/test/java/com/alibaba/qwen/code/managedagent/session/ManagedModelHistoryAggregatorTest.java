package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.repository.ManagedModelAttemptStore.RecentAttempts;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelAttemptStore.TurnWindow;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedModelHistoryAggregatorTest {
    private static final String MODEL_A = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    private static final String MODEL_B = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

    @Test
    void boundsSamplesFailuresAndMinutesWhilePreservingFullFailureCounts() {
        List<JsonNode> items = new ArrayList<>();
        // 220 attempts across 70 distinct minutes, with 60 failures (each 3rd/4th attempt).
        for (int i = 0; i < 220; i++) {
            long at = 1_766_000_040_000L + (i / 3) * 60_000L + (i % 3) * 1_000L;
            boolean fail = i < 60;
            items.add(attempt(i, at, 100 + i, "main", MODEL_A, fail ? "error" : "success",
                    fail ? "http" : null, fail ? 429 : null, null, 0));
        }

        var result = ManagedModelHistoryAggregator.aggregate(
                new RecentAttempts(items, false), List.of(), false, List.of(), items.size());

        assertThat(result.recentSamples()).hasSize(ManagedModelHistoryAggregator.MAX_RECENT_SAMPLES);
        assertThat(result.recentSamplesTruncated()).isTrue();
        assertThat(result.recentSamples().get(0).path("executionId").asText())
                .isEqualTo(execId(20));
        assertThat(result.recentSamples().get(199).path("executionId").asText())
                .isEqualTo(execId(219));

        assertThat(result.recentFailures()).hasSize(ManagedModelHistoryAggregator.MAX_RECENT_FAILURES);
        assertThat(result.recentFailures().get(0).path("executionId").asText())
                .isEqualTo(execId(10));
        assertThat(result.recentFailures().get(49).path("executionId").asText())
                .isEqualTo(execId(59));
        assertThat(result.failuresByKind().path("http_429").asLong()).isEqualTo(60L);

        assertThat(result.usageHistory().path("minutes"))
                .hasSize(ManagedModelHistoryAggregator.MAX_HISTORY_MINUTES);
        assertThat(result.usageHistory().path("truncated").asBoolean()).isTrue();

        // turnsTruncated alone also marks usageHistory.truncated.
        var turnsTrunc = ManagedModelHistoryAggregator.aggregate(
                new RecentAttempts(List.of(), false), List.of(), true, List.of(), 0L);
        assertThat(turnsTrunc.usageHistory().path("truncated").asBoolean()).isTrue();
    }

    @Test
    void classifiesFailureKindsByStatusCodeThenTerminalOutcomeThenFailureKind() {
        assertThat(ManagedModelHistoryAggregator.classifyFailureKind(
                attempt(1, 1_000, 50, "main", MODEL_A, "cancelled", "transport", 429, null, 0)))
                .isEqualTo("http_429");
        assertThat(ManagedModelHistoryAggregator.classifyFailureKind(
                attempt(2, 1_000, 50, "main", MODEL_A, "cancelled", "transport", null, null, 0)))
                .isEqualTo("cancelled");
        assertThat(ManagedModelHistoryAggregator.classifyFailureKind(
                attempt(3, 1_000, 50, "main", MODEL_A, "interrupted", "timeout", null, null, 0)))
                .isEqualTo("interrupted");
        assertThat(ManagedModelHistoryAggregator.classifyFailureKind(
                attempt(4, 1_000, 50, "main", MODEL_A, "error", "transport", null, null, 0)))
                .isEqualTo("transport");
        assertThat(ManagedModelHistoryAggregator.classifyFailureKind(
                attempt(5, 1_000, 50, "main", MODEL_A, "error", null, null, null, 0)))
                .isEqualTo("other");
    }

    @Test
    void mergesTurnsFlagsMinuteSignalsAndAppliesCompactionTimestamps() {
        long min1 = 1_766_000_040_000L;
        long min2 = min1 + 60_000L;
        long min3 = min2 + 60_000L;
        List<JsonNode> items = List.of(
                attempt(1, min1 + 1_000, 300, "main", MODEL_A, "success", null, null, "turn-1", 0),
                attempt(2, min1 + 2_000, 900, "hook", MODEL_B, "error", "timeout", null, "turn-1", 1),
                attempt(3, min2 + 1_000, 400, "compression", MODEL_A, "success", null, null, null, 0),
                attempt(4, min2 + 2_000, 500, "main", MODEL_B, "success", null, null, "turn-1", 0));
        List<TurnWindow> turns = List.of(
                new TurnWindow("turn-2", min2, min2 + 5_000, "qwen-b", "COMPLETED"),
                new TurnWindow("turn-1", min1, min1 + 5_000, "qwen-a", "COMPLETED"));
        List<Long> compactions = new ArrayList<>();
        compactions.add(null);
        compactions.add(-1L);
        compactions.add(min3 + 5_000L);

        var result = ManagedModelHistoryAggregator.aggregate(
                new RecentAttempts(items, false), turns, false, compactions, items.size());

        var minutes = result.usageHistory().path("minutes");
        assertThat(minutes).hasSize(3);
        // Minute 1: hook used MODEL_B so main model did NOT change; retry set by backoffRetryOrdinal > 0.
        assertThat(minutes.get(0).path("requests").asInt()).isEqualTo(2);
        assertThat(minutes.get(0).path("errors").asInt()).isEqualTo(1);
        assertThat(minutes.get(0).path("retry").asBoolean()).isTrue();
        assertThat(minutes.get(0).path("retryCount").asInt()).isEqualTo(1);
        assertThat(minutes.get(0).path("modelChange").asBoolean()).isFalse();
        assertThat(minutes.get(0).path("compression").asBoolean()).isFalse();
        // Minute 2: compression LLM call counts as a request, while compression markers follow confirmed compactions;
        // main switched MODEL_A -> MODEL_B.
        assertThat(minutes.get(1).path("requests").asInt()).isEqualTo(2);
        assertThat(minutes.get(1).path("compression").asBoolean()).isFalse();
        assertThat(minutes.get(1).path("compressionCount").asInt()).isZero();
        assertThat(minutes.get(1).path("modelChange").asBoolean()).isTrue();
        assertThat(minutes.get(1).path("modelChangeCount").asInt()).isEqualTo(1);
        // Minute 3: confirmed compaction marker at settled_at; null/negative timestamps ignored.
        assertThat(minutes.get(2).path("requests").asInt()).isZero();
        assertThat(minutes.get(2).path("compression").asBoolean()).isTrue();
        assertThat(minutes.get(2).path("compressionCount").asInt()).isEqualTo(1);

        var turnRows = result.usageHistory().path("turns");
        assertThat(turnRows).hasSize(2);
        assertThat(turnRows.get(0).path("turnId").asText()).isEqualTo("turn-1");
        assertThat(turnRows.get(0).path("requests").asInt()).isEqualTo(3);
        assertThat(turnRows.get(0).path("errors").asInt()).isEqualTo(1);
        assertThat(turnRows.get(0).path("slowestMs").asLong()).isEqualTo(900L);
        assertThat(turnRows.get(1).path("turnId").asText()).isEqualTo("turn-2");
        assertThat(turnRows.get(1).path("requests").asInt()).isZero();
        assertThat(turnRows.get(1).path("slowestMs").asLong()).isZero();
    }

    @Test
    void omitsUnverifiableZeroTurnsOnIncompleteHistoryAndPreservesPerMinuteEventCounts() {
        long min1 = 1_766_000_040_000L;
        List<TurnWindow> singleTurn = List.of(
                new TurnWindow("turn-1", min1, min1 + 5_000, "qwen-a", "COMPLETED"));

        // Legacy session with 1 recorded request but empty attempts projection must not fabricate 0.
        var missingAttempts = ManagedModelHistoryAggregator.aggregate(
                new RecentAttempts(List.of(), false), singleTurn, false, List.of(), 1L);
        assertThat(missingAttempts.usageHistory().path("turns")).isEmpty();
        assertThat(missingAttempts.usageHistory().path("truncated").asBoolean()).isTrue();

        // Backfilled v1 main attempt with null turnId cannot prove the completed turn had 0 requests.
        var unattributed = ManagedModelHistoryAggregator.aggregate(
                new RecentAttempts(List.of(
                        attempt(1, min1 + 1_000, 200, "main", MODEL_A, "success", null, null, null, 0)), false),
                singleTurn, false, List.of(), 1L);
        assertThat(unattributed.usageHistory().path("turns")).isEmpty();
        assertThat(unattributed.usageHistory().path("truncated").asBoolean()).isTrue();

        // Genuine zero-request session retains the 0-request turn with truncated=false.
        var genuineZero = ManagedModelHistoryAggregator.aggregate(
                new RecentAttempts(List.of(), false), singleTurn, false, List.of(), 0L);
        assertThat(genuineZero.usageHistory().path("turns")).hasSize(1);
        assertThat(genuineZero.usageHistory().path("turns").get(0).path("requests").asInt()).isZero();
        assertThat(genuineZero.usageHistory().path("truncated").asBoolean()).isFalse();

        // Multiple retries, model switches, and compactions in one minute preserve exact counts
        // without double-counting a compression attempt paired with its settled compaction record.
        List<JsonNode> multiEvents = List.of(
                attempt(1, min1 + 1_000, 100, "main", MODEL_A, "error", "http", 429, "turn-1", 1),
                attempt(2, min1 + 2_000, 100, "main", MODEL_B, "error", "http", 429, "turn-1", 2),
                attempt(3, min1 + 3_000, 100, "main", MODEL_A, "success", null, null, "turn-1", 0),
                attempt(4, min1 + 4_000, 100, "compression", MODEL_A, "success", null, null, null, 0));
        var singleCompaction = ManagedModelHistoryAggregator.aggregate(
                new RecentAttempts(multiEvents, false), singleTurn, false, List.of(min1 + 5_000L), 4L);
        var minute = singleCompaction.usageHistory().path("minutes").get(0);
        assertThat(minute.path("retryCount").asInt()).isEqualTo(2);
        assertThat(minute.path("modelChangeCount").asInt()).isEqualTo(2);
        assertThat(minute.path("compressionCount").asInt()).isEqualTo(1);

        var twoCompactions = ManagedModelHistoryAggregator.aggregate(
                new RecentAttempts(multiEvents, false), singleTurn, false,
                List.of(min1 + 5_000L, min1 + 9_000L), 4L);
        assertThat(twoCompactions.usageHistory().path("minutes").get(0).path("compressionCount").asInt())
                .isEqualTo(2);

        // Cross-minute compression: model call ends at 59,990 ms, compaction settles at 60,010 ms.
        // Only the settled minute gets compressionCount=1; retries on the call do not inflate it.
        List<JsonNode> crossMinuteCalls = List.of(
                attempt(1, 59_000L, 100, "compression", MODEL_A, "error", "http", 429, null, 0),
                attempt(2, 59_990L, 100, "compression", MODEL_A, "success", null, null, null, 1));
        var crossMinute = ManagedModelHistoryAggregator.aggregate(
                new RecentAttempts(crossMinuteCalls, false), List.of(), false, List.of(60_010L), 2L);
        var crossMinutes = crossMinute.usageHistory().path("minutes");
        assertThat(crossMinutes).hasSize(2);
        assertThat(crossMinutes.get(0).path("requests").asInt()).isEqualTo(2);
        assertThat(crossMinutes.get(0).path("compression").asBoolean()).isFalse();
        assertThat(crossMinutes.get(0).path("compressionCount").asInt()).isZero();
        assertThat(crossMinutes.get(1).path("compression").asBoolean()).isTrue();
        assertThat(crossMinutes.get(1).path("compressionCount").asInt()).isEqualTo(1);

        // Missing projections (21 total requests, only 20 projected rows) must mark recentSamplesTruncated=true,
        // while complete projections (21 total, 21 projected) stay false.
        List<JsonNode> twenty = new ArrayList<>();
        for (int i = 0; i < 20; i++) {
            twenty.add(attempt(i, min1 + i * 100L, 50, "main", MODEL_A, "success", null, null, "turn-1", 0));
        }
        var missingOne = ManagedModelHistoryAggregator.aggregate(
                new RecentAttempts(twenty, false), singleTurn, false, List.of(), 21L);
        assertThat(missingOne.recentSamplesTruncated()).isTrue();
        List<JsonNode> twentyOne = new ArrayList<>(twenty);
        twentyOne.add(attempt(20, min1 + 2_000L, 50, "main", MODEL_A, "success", null, null, "turn-1", 0));
        var complete21 = ManagedModelHistoryAggregator.aggregate(
                new RecentAttempts(twentyOne, false), singleTurn, false, List.of(), 21L);
        assertThat(complete21.recentSamplesTruncated()).isFalse();
    }

    private static ObjectNode attempt(int index, long at, long durationMs, String source, String modelKey,
            String outcome, String failureKind, Integer statusCode, String turnId, int retryOrdinal) {
        ObjectNode node = JsonNodeFactory.instance.objectNode()
                .put("executionId", execId(index))
                .put("source", source)
                .put("modelKey", modelKey)
                .put("startedAt", Math.max(0L, at - durationMs))
                .put("at", at)
                .put("outcome", outcome)
                .put("durationMs", durationMs)
                .put("backoffRetryOrdinal", retryOrdinal)
                .put("inputTokens", 1_000)
                .put("cachedTokens", 500)
                .put("model", "qwen-test");
        if (failureKind == null) {
            node.putNull("failureKind");
        } else {
            node.put("failureKind", failureKind);
        }
        if (statusCode == null) {
            node.putNull("statusCode");
        } else {
            node.put("statusCode", statusCode);
        }
        if (turnId == null) {
            node.putNull("turnId");
        } else {
            node.put("turnId", turnId);
        }
        return node;
    }

    private static String execId(int index) {
        return String.format("00000000-0000-4000-8000-%012d", index);
    }
}
