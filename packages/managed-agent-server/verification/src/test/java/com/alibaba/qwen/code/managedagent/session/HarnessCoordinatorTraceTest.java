package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.time.Clock;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class HarnessCoordinatorTraceTest {
    private static final TraceContext ADMITTED = TraceContext.parse(
            "00-11111111111111111111111111111111-2222222222222222-01", null);

    @ParameterizedTest
    @CsvSource({"ACCEPTED,false,0,true", "ACCEPTED,false,1,false", "ACCEPTED,true,0,false", "RUNNING,false,0,false"})
    void onlyTheFirstDispatchJoinsTheAdmittingTrace(String status, boolean submitted, int retries, boolean joins)
            throws Exception {
        var store = mock(AgentStateStore.class);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any()))
                .thenReturn(Optional.of(new TurnRecord("tenant", "session", "turn", "prompt", List.of(), "digest",
                        status, submitted, null, null, "owner", Long.MAX_VALUE, retries, 0, 0, null, null, null,
                        1, 1, null, 1, ADMITTED)));
        var recorder = new SpanRecorder();
        var executor = Executors.newSingleThreadExecutor();
        var coordinator = new HarnessCoordinator(store, mock(HarnessConnector.class), new HarnessEventProjector(),
                mock(RuntimeWarmer.class), executor, Clock.systemUTC(), new ManagedAgentProperties());
        coordinator.configureTracer(recorder.tracer);
        try {
            coordinator.dispatch("tenant", "session", "turn");
            executor.shutdown();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            coordinator.close();
        }
        assertThat(recorder.spans("managed_agent.turn.dispatch")).hasSize(1);
        SpanData span = recorder.spans("managed_agent.turn.dispatch").getFirst();
        if (joins) {
            assertThat(span.getTraceId()).isEqualTo(ADMITTED.traceId());
            assertThat(span.getParentSpanId()).isEqualTo(ADMITTED.spanId());
            assertThat(SpanRecorder.links(span)).isEmpty();
        } else {
            assertThat(span.getTraceId()).isNotEqualTo(ADMITTED.traceId());
            assertThat(span.getParentSpanContext().isValid()).isFalse();
            assertThat(SpanRecorder.links(span)).containsExactly(ADMITTED.spanId());
        }
    }

    @Test
    void parkedRuntimeRecoveryRecordsErrorOnSpanWhenRecoveryThrows() throws Exception {
        var store = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        TurnRecord parked = new TurnRecord("tenant", "session", "turn", "prompt", List.of(), "digest",
                "RUNNING", true, null, null, "owner", Long.MAX_VALUE, 1, 0, 0, null,
                AgentStateStore.RUNTIME_RECOVERY_BLOCKED, "unconfirmed", 1, 1, null, 1, ADMITTED);
        when(store.requestRecoveryRecheck("tenant", "session", "turn")).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(parked));
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any()))
                .thenReturn(Optional.of(parked));
        doThrow(new IllegalStateException("recovery store unavailable"))
                .when(harness).discardManagedRecovery("tenant", "session");

        var recorder = new SpanRecorder();
        var executor = Executors.newSingleThreadExecutor();
        var coordinator = new HarnessCoordinator(store, harness, new HarnessEventProjector(),
                mock(RuntimeWarmer.class), executor, Clock.systemUTC(), new ManagedAgentProperties());
        coordinator.configureTracer(recorder.tracer);
        try {
            assertThat(coordinator.recheckRecovery("tenant", "session", "turn")).isTrue();
            executor.shutdown();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            coordinator.close();
        }

        assertThat(recorder.spans("managed_agent.turn.recover")).hasSize(1);
        SpanData span = recorder.spans("managed_agent.turn.recover").getFirst();
        assertThat(span.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(span.getStatus().getDescription()).isEmpty();
        assertThat(span.getEvents()).isEmpty();
        assertThat(SpanRecorder.attribute(span, "error.type")).isEqualTo("IllegalStateException");
        assertThat(SpanRecorder.attribute(span, "managed_agent.recovery_kind")).isEqualTo("runtime_recovery");
        assertThat(SpanRecorder.links(span)).containsExactly(ADMITTED.spanId());
    }
}
