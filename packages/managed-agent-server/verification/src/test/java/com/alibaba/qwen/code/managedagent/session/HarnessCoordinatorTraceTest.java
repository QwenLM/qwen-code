package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessDisabledException;
import com.alibaba.qwen.code.managedagent.contracts.harness.HostedHarnessRecoveryDeclinedException;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessGenerationFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessSessionRefusedFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessTransportFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CopyOnWriteArrayList;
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
        List<String> recoveries = new CopyOnWriteArrayList<>();
        var executor = Executors.newSingleThreadExecutor();
        var coordinator = new HarnessCoordinator(store, harness, new HarnessEventProjector(),
                mock(RuntimeWarmer.class), executor, Clock.systemUTC(), new ManagedAgentProperties());
        coordinator.configureTracer(recorder.tracer);
        coordinator.configureMetrics(new ManagedMetrics() {
            @Override
            public void recordRecovery(String kind, String outcome) {
                recoveries.add(kind + ":" + outcome);
            }
        });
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
        assertThat(recoveries).containsExactly("parked_runtime:error");
    }

    @Test
    void dispatchRetryAndRecoveryCountersRecordBoundedReasonsAndOutcomes() throws Exception {
        assertThat(HarnessCoordinator.retryReason(new HarnessClaimWait(50L))).isEqualTo("claim_wait");
        assertThat(HarnessCoordinator.retryReason(
                new HarnessGenerationFailure("gen", null, "boot-old", "boot-new", "mismatch")))
                .isEqualTo("generation_changed");
        assertThat(HarnessCoordinator.retryReason(
                new HarnessSessionRefusedFailure("refused", null, 409, "session_refused")))
                .isEqualTo("session_refused");
        assertThat(HarnessCoordinator.retryReason(new HostedHarnessRecoveryDeclinedException("await_action")))
                .isEqualTo("await_action");
        assertThat(HarnessCoordinator.retryReason(
                new HarnessHttpFailure("conflict", null, 409, "",
                        Map.of("code", "hosted_turn_recovery_in_progress"))))
                .isEqualTo("recovery_in_progress");
        assertThat(HarnessCoordinator.retryReason(
                new HarnessHttpFailure("down", null, 503, "", Map.of("code", "down"))))
                .isEqualTo("http_server_error");
        assertThat(HarnessCoordinator.retryReason(new RuntimeBrokerException(503, "busy", "busy", true)))
                .isEqualTo("runtime_broker");
        assertThat(HarnessCoordinator.retryReason(new HarnessTransportFailure("reset", null)))
                .isEqualTo("transport_error");

        var store = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        TurnRecord admitted = new TurnRecord("tenant", "session", "turn", "prompt", List.of(), "digest",
                "ACCEPTED", false, null, null, "owner", Long.MAX_VALUE, 0, 0, 0, null, null, null,
                1, 1, null, 1, ADMITTED);
        SessionRecord session = new SessionRecord("tenant", "session", "agent", "1", "title", "ACTIVE",
                null, null, 0L, 0L, 0L, 1L, 1L, null, 1L, null, null, null, null, 0, null);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), any(), any()))
                .thenReturn(Optional.of(admitted));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(admitted));
        when(harness.createOrLoad("tenant", "session", false))
                .thenThrow(new HarnessDisabledException("disabled"));

        List<String> retries = new CopyOnWriteArrayList<>();
        List<String> recoveries = new CopyOnWriteArrayList<>();
        ManagedMetrics metrics = new ManagedMetrics() {
            @Override
            public void recordDispatchRetry(String reason) {
                retries.add(reason);
            }

            @Override
            public void recordRecovery(String kind, String outcome) {
                recoveries.add(kind + ":" + outcome);
            }
        };

        var executor = Executors.newSingleThreadExecutor();
        var recorder = new SpanRecorder();
        var coordinator = new HarnessCoordinator(store, harness, new HarnessEventProjector(),
                mock(RuntimeWarmer.class), executor, Clock.systemUTC(), new ManagedAgentProperties());
        coordinator.configureTracer(recorder.tracer);
        coordinator.configureMetrics(metrics);
        try {
            coordinator.dispatch("tenant", "session", "turn");
            executor.shutdown();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            coordinator.close();
        }
        assertThat(retries).containsExactly("harness_disabled");
        assertThat(recorder.spans("managed_agent.turn.dispatch")).hasSize(1);
        SpanData deferred = recorder.spans("managed_agent.turn.dispatch").getFirst();
        assertThat(deferred.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(SpanRecorder.attribute(deferred, "managed_agent.outcome")).isEqualTo("deferred_outage");
        assertThat(SpanRecorder.attribute(deferred, "managed_agent.error_code")).isEqualTo("harness_disabled");
        assertThat(deferred.getAttributes().get(
                io.opentelemetry.api.common.AttributeKey.booleanKey("managed_agent.terminal")))
                .isFalse();

        TurnRecord parked = new TurnRecord("tenant", "session", "turn-2", "prompt-2", List.of(), "digest",
                "RUNNING", true, "epoch-1", 1L, "owner", Long.MAX_VALUE, 1, 0, 0, null,
                AgentStateStore.RUNTIME_RECOVERY_BLOCKED, "unconfirmed", 1, 1, null, 1, ADMITTED);
        when(store.requestRecoveryRecheck("tenant", "session", "turn-2")).thenReturn(true);
        when(store.findTurn("tenant", "session", "turn-2")).thenReturn(Optional.of(parked));
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn-2"), any(), any()))
                .thenReturn(Optional.of(parked));
        var executor2 = Executors.newSingleThreadExecutor();
        var coordinator2 = new HarnessCoordinator(store, harness, new HarnessEventProjector(),
                mock(RuntimeWarmer.class), executor2, Clock.systemUTC(), new ManagedAgentProperties());
        coordinator2.configureMetrics(metrics);
        try {
            assertThat(coordinator2.recheckRecovery("tenant", "session", "turn-2")).isTrue();
            executor2.shutdown();
            assertThat(executor2.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            coordinator2.close();
        }
        assertThat(recoveries).contains("parked_runtime:ok");

        TurnRecord takeoverTurn = new TurnRecord("tenant", "session", "turn-3", "prompt-3", List.of(), "digest",
                "RUNNING", true, "epoch-1", 1L, "owner", Long.MAX_VALUE, 1, 0, 0, null, null, null,
                1, 1, null, 1, ADMITTED);
        SessionRecord boundSession = new SessionRecord("tenant", "session", "agent", "1", "title", "ACTIVE",
                "boot-old", "epoch-1", 1L, 1L, 0L, 1L, 1L, null, 1L, null, null, null, null, 0, null);
        HarnessRuntimeRecovery blockedRecovery = new HarnessRuntimeRecovery(
                "ckpt-1", "act-1", "prompt-3", List.of(), true, false, false);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn-3"), any(), any()))
                .thenReturn(Optional.of(takeoverTurn));
        when(store.requireSession("tenant", "session")).thenReturn(boundSession);
        when(store.findTurn("tenant", "session", "turn-3")).thenReturn(Optional.of(takeoverTurn));
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-new", blockedRecovery, 1L, "epoch-2"));

        List<String> takeoverOutcomes = new ArrayList<>();
        var executor3 = Executors.newSingleThreadExecutor();
        var coordinator3 = new HarnessCoordinator(store, harness, new HarnessEventProjector(),
                mock(RuntimeWarmer.class), executor3, Clock.systemUTC(), new ManagedAgentProperties());
        coordinator3.configureMetrics(new ManagedMetrics() {
            @Override
            public void recordRecovery(String kind, String outcome) {
                takeoverOutcomes.add(kind + ":" + outcome);
            }
        });
        try {
            coordinator3.dispatch("tenant", "session", "turn-3");
            executor3.shutdown();
            assertThat(executor3.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            coordinator3.close();
        }
        assertThat(takeoverOutcomes).containsExactly("takeover:blocked");
    }

    @Test
    void cancelledAndRecoveryBlockedTurnsDoNotRecordCompletedOutcome() throws Exception {
        var store = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        SessionRecord session = new SessionRecord("tenant", "session", "agent", "1", "title", "ACTIVE",
                "boot-1", "epoch-1", 1L, 1L, 0L, 1L, 1L, null, 1L, null, null, null, null, 0, null);
        TurnRecord cancelling = new TurnRecord("tenant", "session", "turn-cancel", "prompt-cancel", List.of(),
                "digest", "CANCELLING", false, null, null, "owner", Long.MAX_VALUE, 0, 0, 0, null, null, null,
                1, 1, null, 1, ADMITTED);
        TurnRecord blocked = new TurnRecord("tenant", "session", "turn-blocked", "prompt-blocked", List.of(),
                "digest", "RUNNING", true, "epoch-1", 1L, "owner", Long.MAX_VALUE, 1, 0, 0, null,
                AgentStateStore.HARNESS_RECOVERY_BLOCKED, "unconfirmed", 1, 1, null, 1, ADMITTED);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn-cancel"), any(), any()))
                .thenReturn(Optional.of(cancelling));
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn-blocked"), any(), any()))
                .thenReturn(Optional.of(blocked));
        when(harness.supportsEventIngest()).thenReturn(true);
        when(store.markTurnRecoveryBlocked(eq("tenant"), eq("session"), eq("turn-blocked"), any(),
                eq(AgentStateStore.HARNESS_RECOVERY_BLOCKED), any())).thenReturn(true);

        var recorder = new SpanRecorder();
        var executor = Executors.newSingleThreadExecutor();
        var coordinator = new HarnessCoordinator(store, harness, new HarnessEventProjector(),
                mock(RuntimeWarmer.class), executor, Clock.systemUTC(), new ManagedAgentProperties());
        coordinator.configureTracer(recorder.tracer);
        try {
            coordinator.dispatch("tenant", "session", "turn-cancel");
            coordinator.dispatch("tenant", "session", "turn-blocked");
            executor.shutdown();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            coordinator.close();
        }

        List<SpanData> spans = recorder.spans("managed_agent.turn.dispatch");
        assertThat(spans).hasSize(2);

        SpanData cancelSpan = spans.get(0);
        assertThat(SpanRecorder.attribute(cancelSpan, "managed_agent.outcome")).isEqualTo("cancelled");
        assertThat(SpanRecorder.booleanAttribute(cancelSpan, "managed_agent.terminal")).isTrue();
        assertThat(cancelSpan.getStatus().getStatusCode()).isEqualTo(StatusCode.UNSET);

        SpanData parkedSpan = spans.get(1);
        assertThat(SpanRecorder.attribute(parkedSpan, "managed_agent.outcome"))
                .isEqualTo("parked_harness_recovery");
        assertThat(SpanRecorder.attribute(parkedSpan, "managed_agent.error_code"))
                .isEqualTo(AgentStateStore.HARNESS_RECOVERY_BLOCKED);
        assertThat(SpanRecorder.booleanAttribute(parkedSpan, "managed_agent.terminal")).isFalse();
        assertThat(parkedSpan.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
    }
}
