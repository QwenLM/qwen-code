package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.ExecutionReconciliation;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** An external worker that restarted in place does not know the calls of its previous process. */
@Timeout(15)
class ExternalWorkerRestartReconciliationTest {
    private static final Instant START = Instant.parse("2026-12-24T00:00:00Z");
    private static final Map<String, Object> REFERENCE = Map.of(
            "sessionId", "runtime", "promptId", "turn", "callId", "call",
            "argsDigest", "sha256:" + "a".repeat(64), "dispatchMode", "deferred");
    private static final String EXTERNAL = ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST;

    private final ToolExecutionRepository executions = mock(ToolExecutionRepository.class);
    private final RuntimeTransport transport = mock(RuntimeTransport.class);
    private final RuntimeLease lease = mock(RuntimeLease.class);
    private final ToolExecutionRecord unknown = row(ToolExecutionRecord.State.UNKNOWN, 3);
    private RuntimeSession session;

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void abandonsTheCallOnTheWorkersEvidence(boolean takeover) {
        when(transport.fence(any(), any(), any())).thenReturn(CompletableFuture.completedFuture("evidence"));
        // The first write loses against a cancel that advanced the version.
        ToolExecutionRecord cancelled = row(ToolExecutionRecord.State.UNKNOWN, 4);
        ToolExecutionRecord abandoned = cancelled.abandonFenced("evidence", START).withVersion(5);
        when(executions.findByExecutionCallId("execution")).thenReturn(cancelled);
        when(executions.abandonFenced(cancelled, "evidence", START)).thenReturn(abandoned);

        ExecutionReconciliation answer = reconcile(EXTERNAL, "unknown", takeover);

        assertEquals(ExecutionReconciliation.Outcome.ABANDONED, answer.getOutcome());
        assertSame(abandoned, answer.getRecord());
        verify(transport).fence(lease, session, REFERENCE);
        verify(executions).abandonFenced(unknown, "evidence", START);
    }

    @Test
    void keepsAResultThatArrivedMeanwhile() {
        when(transport.fence(any(), any(), any())).thenReturn(CompletableFuture.completedFuture("evidence"));
        ToolExecutionRecord settled = unknown.resolveUnsettled(
                Map.of("executionStatus", "success", "responseParts", List.of()), START).withVersion(4);
        when(executions.findByExecutionCallId("execution")).thenReturn(settled);

        ExecutionReconciliation answer = reconcile(EXTERNAL, "unknown", true);

        assertEquals(ExecutionReconciliation.Outcome.ALREADY_SETTLED, answer.getOutcome());
        assertSame(settled, answer.getRecord());
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void staysUnknownWithoutEvidence(boolean refused) {
        // An older worker has no such route.
        when(transport.fence(any(), any(), any())).thenReturn(refused
                ? CompletableFuture.failedFuture(new RuntimeBrokerException(502, "runtime_rejected", "refused", false))
                : CompletableFuture.completedFuture(null));

        assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                reconcile(EXTERNAL, "unknown", true).getOutcome());
        verify(executions, never()).abandonFenced(any(), any(), any());
    }

    @Test
    void doesNotReadAnErrorAsMissingEvidence() {
        NoClassDefFoundError error = new NoClassDefFoundError("fence");
        when(transport.fence(any(), any(), any())).thenThrow(error);

        assertSame(error, assertThrows(CompletionException.class, () -> reconcile(EXTERNAL, "unknown", true)).getCause());
        verify(executions, never()).abandonFenced(any(), any(), any());
    }

    @Test
    void neverAsksForACallTheWorkerKnows() {
        assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                reconcile(EXTERNAL, "executing", true).getOutcome());
        verify(transport, never()).fence(any(), any(), any());
    }

    @Test
    void neverAsksAnotherProfile() {
        assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                reconcile(WorkspaceExecutionProfile.CAPABILITY_DIGEST, "unknown", true).getOutcome());
        verify(transport, never()).fence(any(), any(), any());
    }

    private ExecutionReconciliation reconcile(String capabilityDigest, String workerState, boolean takeover) {
        RuntimeScope scope = new RuntimeScope("tenant", "storage", "1", "/workspace", capabilityDigest, "session");
        session = new RuntimeSession("harness", "runtime", "bootstrap", scope);
        RuntimeBindingRecord binding = mock(RuntimeBindingRecord.class);
        when(binding.getRequest()).thenReturn(
                new RuntimeProvisionRequest(scope, "harness", "external-workspace", "storage"));
        when(binding.getBindingId()).thenReturn("binding");
        when(binding.getGeneration()).thenReturn(1L);
        SessionContext context = mock(SessionContext.class);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(context.lease()).thenReturn(lease);
        RuntimeBindingRegistry registry = mock(RuntimeBindingRegistry.class);
        when(registry.hasBinding("binding")).thenReturn(true);
        RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        when(provisioner.isUsable(lease)).thenReturn(true);
        when(transport.status(any(), any(), any(), anyLong()))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", workerState)));
        if (executions.findByExecutionCallId("execution") == null) {
            when(executions.findByExecutionCallId("execution")).thenReturn(unknown);
        }
        ScheduledExecutorService scheduler = mock(ScheduledExecutorService.class);
        Clock clock = Clock.fixed(START, ZoneOffset.UTC);
        return new RuntimeExecutionReconciler(registry, mock(RuntimeExecutionState.class), executions, provisioner,
                transport, null, Duration.ofSeconds(60), clock, scheduler, new AtomicBoolean(),
                new ExecutionObservationCooldown(clock, scheduler))
                .reconcileInContext(context, unknown, takeover).toCompletableFuture().join();
    }

    private static ToolExecutionRecord row(ToolExecutionRecord.State state, long version) {
        return new ToolExecutionRecord("execution", "key", "binding", 1, "harness", "runtime", "turn", "call",
                "sha256:" + "a".repeat(64), REFERENCE, state, null, null, 0, false,
                "broker", START, 7, version, null, null, null, null, null);
    }
}
