package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore.CwdChangeOutcome;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.workspace.ChildLifecycleAdmissions;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.dao.TransientDataAccessResourceException;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doNothing;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class SessionLifecycleCoordinatorTraceTest {
    private static final TraceContext ADMITTED = TraceContext.parse(
            "00-33333333333333333333333333333333-4444444444444444-01", null);

    @Test
    void cwdChangeRecordsTrueOutcomeForFailureCasLostRetryAndSuccess() throws Exception {
        var store = mock(AgentStateStore.class);
        var warmer = mock(RuntimeWarmer.class);
        var workspace = mock(ContextBinding.class);
        var session = new SessionRecord("tenant", "session", "agent", "1", "title", "ACTIVE",
                null, null, 0L, 0L, 0L, 1L, 1L, null, 1L, workspace, null, null, null, 0, null);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.renewLifecycleOperation(any(), any(), any(), any(), anyLong(), any())).thenReturn(true);

        var opRefused = cwdOp("op-refused", 0, "bad");
        var opCasLost = cwdOp("op-cas", 0, "ok-cas");
        var opRetry = cwdOp("op-retry", 0, "transient");
        var opDone = cwdOp("op-done", 0, "good");
        when(store.claimOperation(eq("tenant"), eq("session"), eq("op-refused"), any(), any()))
                .thenReturn(Optional.of(opRefused));
        when(store.claimOperation(eq("tenant"), eq("session"), eq("op-cas"), any(), any()))
                .thenReturn(Optional.of(opCasLost));
        when(store.claimOperation(eq("tenant"), eq("session"), eq("op-retry"), any(), any()))
                .thenReturn(Optional.of(opRetry));
        when(store.claimOperation(eq("tenant"), eq("session"), eq("op-done"), any(), any()))
                .thenReturn(Optional.of(opDone));

        doThrow(new RuntimeBrokerException(400, "cwd_target_invalid", "invalid", false))
                .when(warmer).verifyWorkspaceCwdTarget(workspace, "bad");
        when(store.failCwdChangeOperation(eq("tenant"), eq("session"), eq("op-refused"), any(), eq(1L),
                eq("cwd_target_invalid"))).thenReturn(true);

        doNothing().when(warmer).verifyWorkspaceCwdTarget(workspace, "ok-cas");
        when(store.completeCwdChangeOperation(eq("tenant"), eq("session"), eq("op-cas"), any(), eq(1L)))
                .thenReturn(null);

        doThrow(new RuntimeBrokerException(503, "runtime_unavailable", "busy", true))
                .when(warmer).verifyWorkspaceCwdTarget(workspace, "transient");

        doNothing().when(warmer).verifyWorkspaceCwdTarget(workspace, "good");
        when(store.completeCwdChangeOperation(eq("tenant"), eq("session"), eq("op-done"), any(), eq(1L)))
                .thenReturn(new CwdChangeOutcome(true, null, 2L));

        var recorder = new SpanRecorder();
        var executor = Executors.newSingleThreadExecutor();
        @SuppressWarnings("unchecked")
        ObjectProvider<RuntimeBrokerOperations> provider = mock(ObjectProvider.class);
        var coordinator = new SessionLifecycleCoordinator(
                store, mock(ManagedSessionStore.class), mock(HarnessConnector.class), warmer,
                mock(ChildResultRelayStore.class), new ObjectMapper(), mock(ChildLifecycleAdmissions.class),
                mock(ManagedAgentService.class), provider, executor, Clock.systemUTC(),
                new ManagedAgentProperties());
        coordinator.configureTracer(recorder.tracer);
        try {
            coordinator.dispatch("tenant", "session", "op-refused");
            coordinator.dispatch("tenant", "session", "op-cas");
            coordinator.dispatch("tenant", "session", "op-retry");
            coordinator.dispatch("tenant", "session", "op-done");
            executor.shutdown();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            coordinator.stopRenewals();
        }

        List<SpanData> spans = recorder.spans("managed_agent.operation.execute");
        assertThat(spans).hasSize(4);

        SpanData refusedSpan = spans.get(0);
        assertThat(SpanRecorder.attribute(refusedSpan, "managed_agent.outcome")).isEqualTo("failed");
        assertThat(SpanRecorder.attribute(refusedSpan, "managed_agent.error_code")).isEqualTo("cwd_target_invalid");
        assertThat(refusedSpan.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);

        SpanData casLostSpan = spans.get(1);
        assertThat(SpanRecorder.attribute(casLostSpan, "managed_agent.outcome")).isEqualTo("cas_lost");
        assertThat(SpanRecorder.attribute(casLostSpan, "managed_agent.error_code")).isEqualTo("operation_cas_lost");
        assertThat(casLostSpan.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);

        SpanData retrySpan = spans.get(2);
        assertThat(SpanRecorder.attribute(retrySpan, "managed_agent.outcome")).isEqualTo("retried");
        assertThat(retrySpan.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);

        SpanData doneSpan = spans.get(3);
        assertThat(SpanRecorder.attribute(doneSpan, "managed_agent.outcome")).isEqualTo("completed");
        assertThat(doneSpan.getStatus().getStatusCode()).isEqualTo(StatusCode.UNSET);
    }

    @Test
    void aFailedRenewalOfALiveLeaseStillCompletesTheSettledOperation() throws Exception {
        var store = mock(AgentStateStore.class);
        var warmer = mock(RuntimeWarmer.class);
        var session = new SessionRecord("tenant", "session", "agent", "1", "title", "ACTIVE",
                null, null, 0L, 0L, 0L, 1L, 1L, null, 1L, null, null, null, null, 0, null);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        var close = new OperationRecord("tenant", "session", "op-close", OperationKind.CLOSE, "digest",
                "RUNNING", "ADMITTED", "DISPATCHED", "ACTIVE", null, "owner", 1L, 0, null,
                1L, null, null, 0, 1, null, null, ADMITTED);
        when(store.claimOperation(eq("tenant"), eq("session"), eq("op-close"), any(), any()))
                .thenReturn(Optional.of(close));
        // The settle ends once a renewal succeeded after the failed one.
        var drained = new CompletableFuture<Void>();
        when(warmer.drain("session")).thenReturn(drained);
        when(store.renewLifecycleOperation(any(), any(), any(), any(), anyLong(), any()))
                .thenThrow(new TransientDataAccessResourceException("database unavailable"))
                .thenAnswer(invocation -> {
                    drained.complete(null);
                    return true;
                });
        when(store.completeOperation(any(), any(), any(), any(), anyLong(), anyBoolean())).thenReturn(true);

        var properties = new ManagedAgentProperties();
        properties.getDispatch().setLeaseDuration(Duration.ofMillis(1_500));
        var recorder = new SpanRecorder();
        var executor = Executors.newSingleThreadExecutor();
        @SuppressWarnings("unchecked")
        ObjectProvider<RuntimeBrokerOperations> provider = mock(ObjectProvider.class);
        var coordinator = new SessionLifecycleCoordinator(
                store, mock(ManagedSessionStore.class), mock(HarnessConnector.class), warmer,
                mock(ChildResultRelayStore.class), new ObjectMapper(), mock(ChildLifecycleAdmissions.class),
                mock(ManagedAgentService.class), provider, executor, Clock.systemUTC(), properties);
        coordinator.configureTracer(recorder.tracer);
        try {
            coordinator.dispatch("tenant", "session", "op-close");
            executor.shutdown();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            coordinator.stopRenewals();
        }

        verify(store).completeOperation(eq("tenant"), eq("session"), eq("op-close"), any(), eq(1L), eq(false));
        assertThat(SpanRecorder.attribute(recorder.spans("managed_agent.operation.execute").getFirst(),
                "managed_agent.outcome")).isEqualTo("completed");
    }

    private static OperationRecord cwdOp(String operationId, int attemptCount, String targetCwd) {
        return new OperationRecord("tenant", "session", operationId, OperationKind.CWD_CHANGE, "digest",
                "RUNNING", "ADMITTED", "DISPATCHED", "ACTIVE", null, "owner", 1L, attemptCount, targetCwd,
                1L, null, null, 0, 1, null, null, ADMITTED);
    }
}
