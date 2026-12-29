package com.alibaba.qwen.code.managedagent.telemetry;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimingCollector;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Verifies closed allowlist sanitization, numeric bounds, UTF-8 size caps, merge semantics,
 * W3C traceId extraction, and thread-scoped collector isolation for P1 phase timings.
 */
class PhaseTimingsContractTest {
    @Test
    void turnPhaseTimingsOmitsNullsRoundTripsAndMergesMonotonically() {
        assertThat(TurnPhaseTimings.EMPTY.isEmpty()).isTrue();
        assertThat(TurnPhaseTimings.EMPTY.toJson()).isNull();
        assertThat(TurnPhaseTimings.parse(null)).isNull();
        assertThat(TurnPhaseTimings.parse("   ")).isNull();
        assertThat(TurnPhaseTimings.parse("null")).isNull();
        assertThat(TurnPhaseTimings.parse("{}")).isNull();
        assertThat(TurnPhaseTimings.parse("{\"claimWaitMs\":null}")).isNull();

        TurnPhaseTimings partial = new TurnPhaseTimings(15L, null, 42L, null, 1);
        String json = partial.toJson();
        assertThat(json)
                .isEqualTo("{\"claimWaitMs\":15,\"harnessExecutionMs\":42,\"dispatchAttempts\":1}");
        assertThat(json).doesNotContain("harnessQueueWaitMs").doesNotContain("environmentProvisionMs");
        assertThat(TurnPhaseTimings.parse(json)).isEqualTo(partial);

        TurnPhaseTimings full = partial.merge(new TurnPhaseTimings(null, 8L, 60L, 120L, 3));
        assertThat(full).isEqualTo(new TurnPhaseTimings(15L, 8L, 60L, 120L, 3));
        // dispatchAttempts never regresses on out-of-order / stale updates.
        TurnPhaseTimings stale = full.merge(new TurnPhaseTimings(null, null, null, null, 1));
        assertThat(stale.dispatchAttempts()).isEqualTo(3);
        // Zero is valid when explicitly measured.
        TurnPhaseTimings zeros = new TurnPhaseTimings(0L, 0L, 0L, 0L, 0);
        assertThat(TurnPhaseTimings.parse(zeros.toJson())).isEqualTo(zeros);
    }

    @Test
    void toolPhaseTimingsOmitsNullsRoundTripsAndMerges() {
        assertThat(ToolPhaseTimings.EMPTY.isEmpty()).isTrue();
        assertThat(ToolPhaseTimings.EMPTY.toJson()).isNull();
        assertThat(ToolPhaseTimings.parse(null)).isNull();
        assertThat(ToolPhaseTimings.parse("{}")).isNull();

        ToolPhaseTimings first = new ToolPhaseTimings(350L, null, null, null);
        assertThat(first.toJson()).isEqualTo("{\"approvalWaitMs\":350}");
        ToolPhaseTimings merged = first.merge(new ToolPhaseTimings(null, 12L, 7L, 5L));
        assertThat(merged).isEqualTo(new ToolPhaseTimings(350L, 12L, 7L, 5L));
        assertThat(ToolPhaseTimings.parse(merged.toJson())).isEqualTo(merged);
    }

    @Test
    void constructorsRejectNegativeValues() {
        assertThatThrownBy(() -> new TurnPhaseTimings(-1L, null, null, null, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new TurnPhaseTimings(null, -1L, null, null, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new TurnPhaseTimings(null, null, -1L, null, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new TurnPhaseTimings(null, null, null, -1L, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new TurnPhaseTimings(null, null, null, null, -1))
                .isInstanceOf(IllegalArgumentException.class);

        assertThatThrownBy(() -> new ToolPhaseTimings(-1L, null, null, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new ToolPhaseTimings(null, -1L, null, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new ToolPhaseTimings(null, null, -1L, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new ToolPhaseTimings(null, null, null, -1L))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "{\"instance_id\":\"h-1\"}",
            "{\"boot_id\":\"b-1\"}",
            "{\"hostname\":\"worker-01.internal\"}",
            "{\"sshPath\":\"/home/ops/.ssh/id\"}",
            "{\"workerUrl\":\"http://10.0.0.9:8080\"}",
            "{\"payload\":\"secret\"}",
            "{\"tracestate\":\"vendor=abc\"}",
            "{\"spanId\":\"00f067aa0ba902b7\"}",
            "{\"claimWaitMs\":-1}",
            "{\"claimWaitMs\":\"10\"}",
            "{\"claimWaitMs\":1.5}",
            "{\"claimWaitMs\":true}",
            "{\"claimWaitMs\":99999999999999999999999999}",
            "{\"dispatchAttempts\":2147483648}",
            "{\"claimWaitMs\":1,\"claimWaitMs\":2}",
            "{\"claimWaitMs\":1} trailing",
            "[1,2,3]",
            "\"not-an-object\""
    })
    void turnPhaseTimingsStrictlyRejectsTopologyMalformedAndOutOfRangePayloads(String raw) {
        assertThatThrownBy(() -> TurnPhaseTimings.parse(raw))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(TurnPhaseTimings.parseOrNull(raw)).isNull();
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "{\"instance_id\":\"h-1\"}",
            "{\"boot_id\":\"b-1\"}",
            "{\"workerUrl\":\"http://10.0.0.9:8080\"}",
            "{\"claimWaitMs\":1}",
            "{\"approvalWaitMs\":-5}",
            "{\"runtimeWaitMs\":\"10\"}",
            "{\"brokerDispatchMs\":2.25}",
            "{\"deliveryMs\":99999999999999999999999999}",
            "{\"deliveryMs\":1,\"deliveryMs\":2}",
            "{\"deliveryMs\":1} extra",
            "[]"
    })
    void toolPhaseTimingsStrictlyRejectsTopologyMalformedAndOutOfRangePayloads(String raw) {
        assertThatThrownBy(() -> ToolPhaseTimings.parse(raw))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(ToolPhaseTimings.parseOrNull(raw)).isNull();
    }

    @Test
    void enforcesUtf81024ByteLimitOnParse() {
        String paddedTurn = "{" + " ".repeat(1010) + "\"claimWaitMs\":1}";
        assertThat(paddedTurn.length()).isGreaterThan(TurnPhaseTimings.MAX_JSON_BYTES);
        assertThatThrownBy(() -> TurnPhaseTimings.parse(paddedTurn))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("1024");

        String paddedTool = "{" + " ".repeat(1010) + "\"deliveryMs\":1}";
        assertThatThrownBy(() -> ToolPhaseTimings.parse(paddedTool))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("1024");
    }

    @Test
    void extractTraceIdValidatesW3cTraceparentWithoutExposingSpanOrTracestate() {
        String upper = "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01";
        assertThat(TraceContext.extractTraceId(upper))
                .isEqualTo("4bf92f3577b34da6a3ce929d0e0e4736");
        assertThat(TraceContext.extractTraceId("  00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00  "))
                .isEqualTo("4bf92f3577b34da6a3ce929d0e0e4736");
        assertThat(TraceContext.extractTraceId("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-ext"))
                .isEqualTo("4bf92f3577b34da6a3ce929d0e0e4736");

        assertThat(TraceContext.extractTraceId(null)).isNull();
        assertThat(TraceContext.extractTraceId("")).isNull();
        assertThat(TraceContext.extractTraceId("   ")).isNull();
        assertThat(TraceContext.extractTraceId("not-a-traceparent")).isNull();
        assertThat(TraceContext.extractTraceId("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")).isNull();
        assertThat(TraceContext.extractTraceId("00-00000000000000000000000000000000-00f067aa0ba902b7-01")).isNull();
        assertThat(TraceContext.extractTraceId("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01")).isNull();
        assertThat(TraceContext.extractTraceId("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-"
                + "x".repeat(TraceContext.MAX_TRACEPARENT_LENGTH))).isNull();
    }

    @Test
    void collectorScopesAccumulateNestAndCleanUpThreadLocal() {
        // Outside a scope, calls are no-ops.
        TurnPhaseTimingCollector.recordClaimWaitMs(10L);
        TurnPhaseTimingCollector.recordHarnessExchange(5L, 7L);

        try (TurnPhaseTimingCollector.Scope outer = TurnPhaseTimingCollector.open()) {
            TurnPhaseTimingCollector.recordDispatchAttempts(1);
            TurnPhaseTimingCollector.recordClaimWaitMs(10L);
            TurnPhaseTimingCollector.recordClaimWaitMs(15L);
            TurnPhaseTimingCollector.recordClaimWaitMs(-5L);
            TurnPhaseTimingCollector.recordHarnessExchange(4L, null);
            TurnPhaseTimingCollector.recordHarnessExchange(6L, 20L);
            TurnPhaseTimingCollector.recordEnvironmentProvisionMs(33L);
            try (TurnPhaseTimingCollector.Scope inner = TurnPhaseTimingCollector.open()) {
                TurnPhaseTimingCollector.recordDispatchAttempts(2);
                assertThat(inner.snapshot()).isEqualTo(new TurnPhaseTimings(null, null, null, null, 2));
            }
            assertThat(outer.snapshot()).isEqualTo(new TurnPhaseTimings(25L, 10L, 20L, 33L, 1));
        }

        // After closing outer scope, a fresh scope starts completely empty.
        try (TurnPhaseTimingCollector.Scope fresh = TurnPhaseTimingCollector.open()) {
            assertThat(fresh.snapshot().isEmpty()).isTrue();
        }
    }
}
