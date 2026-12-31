package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Action;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Response;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

class ActionResponseCoordinatorTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final ObjectNode DECISION = JSON.createObjectNode().put("decision", "approve");

    @Test
    void disabledHarnessLeavesApprovalResponsesForAnotherReplica() {
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        ExecutorService executor = mock(ExecutorService.class);
        ActionResponseCoordinator coordinator = new ActionResponseCoordinator(
                sessions, actions, new UnavailableHarnessConnector(), executor,
                Clock.fixed(Instant.ofEpochMilli(100), ZoneOffset.UTC), new ManagedAgentProperties());

        coordinator.recover();
        coordinator.dispatch("tenant", "session", "operation");

        verify(actions).settleEndedResponses(100);
        verifyNoMoreInteractions(actions);
        verifyNoInteractions(sessions, executor);
    }

    @Test
    void healthyProjectionLagEndsOperationExecuteWithoutErrorWhileExpiryAndFailuresRecordError()
            throws Exception {
        var healthy = runDelivery(1_000L, 5_000L, null);
        assertThat(healthy.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);

        var expired = runDelivery(5_000L, 5_000L, null);
        assertThat(expired.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);

        var failed = runDelivery(1_000L, 5_000L, new HarnessHttpFailure("unavailable", null, 503, "", Map.of()));
        assertThat(failed.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(SpanRecorder.attribute(failed, "error.type")).isEqualTo("HarnessHttpFailure");
    }

    // The operation is on its last attempt, so one failed delivery would end it.
    @Test
    void waitingForAClaimSpendsNoRetryAndTheDecisionLeavesOnceClaimed() throws Exception {
        ManagedActionStore actions = mock(ManagedActionStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        var waiting = new HarnessClaimWait(0);
        doThrow(waiting, waiting).doNothing().when(harness).resolveAction("tenant", "session", "act-1", DECISION);
        var requested = Optional.of(new Action("act-1", "requested", expiresAt(5_000L), null, null));
        when(actions.find("tenant", "session", "act-1")).thenReturn(requested, requested, requested,
                Optional.of(new Action("act-1", "decided", expiresAt(5_000L), "receipt", ManagedActionStore.decisionDigest(DECISION))));

        OperationRecord op = deliverLastAttempt(actions, harness, 1_000L);

        verify(harness, times(3)).resolveAction("tenant", "session", "act-1", DECISION);
        verify(actions).complete(eq(op), any(), eq(null), eq("receipt"), eq(true), eq(1_000L));
    }

    @Test
    void aDecisionNoHarnessClaimedEndsWhenItsActionExpires() throws Exception {
        ManagedActionStore actions = mock(ManagedActionStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        doThrow(new HarnessClaimWait(0)).when(harness).resolveAction("tenant", "session", "act-1", DECISION);
        when(actions.find("tenant", "session", "act-1")).thenReturn(
                Optional.of(new Action("act-1", "requested", expiresAt(5_000L), null, null)));

        OperationRecord op = deliverLastAttempt(actions, harness, 5_000L);

        verify(harness).resolveAction("tenant", "session", "act-1", DECISION);
        verify(actions).complete(eq(op), any(), eq("action_response_decision_expired"), eq(null), eq(false), eq(5_000L));
    }

    private static ObjectNode expiresAt(long millis) {
        return JSON.createObjectNode().put("expiresAt", millis);
    }

    /** Delivers on a virtual thread, as in production, and checks that nothing was rescheduled. */
    private static OperationRecord deliverLastAttempt(ManagedActionStore actions, HarnessConnector harness, long nowMillis)
            throws Exception {
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(harness.isAvailable()).thenReturn(true);
        OperationRecord op = new OperationRecord("tenant", "session", "op-1", OperationKind.ACTION_RESPONSE,
                "digest", "PENDING", null, null, null, null, "owner", 1L, 10, null, null, null, null, 0, 1, null, null);
        when(sessions.claimOperation(eq("tenant"), eq("session"), eq("op-1"), any(), any())).thenReturn(Optional.of(op));
        when(actions.response("tenant", "session", "op-1")).thenReturn(new Response("act-1", DECISION, null, null));
        var executor = Executors.newVirtualThreadPerTaskExecutor();
        var coordinator = new ActionResponseCoordinator(sessions, actions, harness, executor,
                Clock.fixed(Instant.ofEpochMilli(nowMillis), ZoneOffset.UTC), new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "op-1");
            executor.shutdown();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            coordinator.stopRenewals();
        }
        verify(sessions, never()).retryOperation(any(), any(), any(), any(), anyLong(), anyLong());
        verify(sessions, never()).retryOperation(any(), any(), any(), any(), anyLong(), anyLong(), anyBoolean());
        return op;
    }

    private SpanData runDelivery(long nowMillis, long expiresAtMillis, RuntimeException harnessFailure)
            throws Exception {
        AgentStateStore sessions = mock(AgentStateStore.class);
        ManagedActionStore actions = mock(ManagedActionStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        OperationRecord op = new OperationRecord("tenant", "session", "op-1", OperationKind.ACTION_RESPONSE,
                "digest", "PENDING", null, null, null, null, "owner", 1L, 1, null, null, null, null, 0, 1, null, null);
        when(sessions.claimOperation(eq("tenant"), eq("session"), eq("op-1"), any(), any()))
                .thenReturn(Optional.of(op));
        var body = JSON.createObjectNode().put("decision", "approve");
        when(actions.response("tenant", "session", "op-1"))
                .thenReturn(new Response("act-1", body, null, null));
        var options = JSON.createObjectNode().put("expiresAt", expiresAtMillis);
        when(actions.find("tenant", "session", "act-1"))
                .thenReturn(Optional.of(new Action("act-1", "requested", options, null, null)));
        if (harnessFailure != null) {
            doThrow(harnessFailure).when(harness).resolveAction("tenant", "session", "act-1", body);
        }

        var recorder = new SpanRecorder();
        var executor = Executors.newSingleThreadExecutor();
        var coordinator = new ActionResponseCoordinator(sessions, actions, harness, executor,
                Clock.fixed(Instant.ofEpochMilli(nowMillis), ZoneOffset.UTC), new ManagedAgentProperties());
        coordinator.configureTracer(recorder.tracer);
        try {
            coordinator.dispatch("tenant", "session", "op-1");
            executor.shutdown();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            coordinator.stopRenewals();
        }
        if (harnessFailure == null && nowMillis < expiresAtMillis) {
            verify(sessions).retryOperation(eq("tenant"), eq("session"), eq("op-1"), any(), eq(1L),
                    anyLong(), eq(true));
        }
        if (harnessFailure == null && nowMillis >= expiresAtMillis) {
            verify(actions).complete(eq(op), any(), eq("action_response_decision_expired"), eq(null),
                    eq(false), eq(nowMillis));
        }
        assertThat(recorder.spans("managed_agent.operation.execute")).hasSize(1);
        return recorder.spans("managed_agent.operation.execute").getFirst();
    }
}
