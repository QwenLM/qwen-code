package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence.Scope;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence.Snapshot;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class DeploymentDispatchEvidenceTest {
    @ParameterizedTest
    @CsvSource({"2,valid", "3,valid", "4,valid", "2,lost", "2,withdraw", "3,withdraw", "4,withdraw",
            "2,validity", "3,revocation", "4,scope", "2,expiredLease"})
    void handoffAfterAuthorization(int protocol, String scenario) {
        var source = LocalProcessV2AcknowledgementTest.newH2("handoff");
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var binding = LocalProcessV2AcknowledgementTest.readyBinding(bindings,
                new RuntimeProvisionRequest(scope, "harness", "local-process", "storage"));
        var session = new RuntimeSession("harness", "runtime", "bootstrap", scope);
        LocalProcessV2AcknowledgementTest.admitReadySession(bindings, sessions, binding, session);
        var context = new SessionContext(session, binding, binding.getLease());
        String digest = "sha256:" + "a".repeat(64);
        Map<String, Object> reference = new LinkedHashMap<>(Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", digest));
        if (protocol == 3) {
            reference.put("dispatchMode", "deferred_v3");
            reference.put("payloadDigest", digest);
            reference.put("publicationId", "publication");
        } else if (protocol == 4) {
            reference.put("resultProtocol", 4);
        }
        var prepared = bindings.admitExecution(sessions, executions, new ToolExecutionRecord("exec", "idem",
                binding.getBindingId(), binding.getGeneration(), "harness", "runtime", "turn", "call", digest,
                reference, ToolExecutionRecord.State.PREPARED, null, null, 0, false, null, null, 0, 0, null));
        var grant = protocol == 3 ? new RuntimePublicationGrant("publication", "token", "http://127.0.0.1:1",
                Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "runtime"), "turnId", "turn",
                        "executionCallId", "exec", "bindingGeneration", binding.getGeneration()),
                System.currentTimeMillis() + 60000) : null;
        Map<String, Object> payload = protocol == 3 ? Map.of("toolName", "read_file") : null;
        var provider = mock(RuntimeProvisioner.class);
        var transport = mock(RuntimeTransport.class);
        var clock = mock(Clock.class);
        var now = Instant.now();
        when(clock.instant()).thenReturn(now);
        var duration = Duration.ofMinutes(1);
        var registry = new RuntimeBindingRegistry(bindings, provider, sessions, null, "broker", duration, clock);
        var target = new Scope("provider", "pool", "build", "policy", "trust");
        var evidence = registry.requireDeploymentEvidence(target);
        var end = now.plusSeconds(60);
        var edge = now.plusSeconds(1);
        evidence.replace(1, new Snapshot(target, scenario.equals("validity") ? edge : end,
                scenario.equals("revocation") ? edge : end));
        registry.checkDeployment();
        when(provider.isUsable(binding.getLease())).thenAnswer(call -> {
            assertEquals(ToolExecutionRecord.State.EXECUTING, executions.findByExecutionCallId("exec").getState());
            switch (scenario) {
                case "validity", "revocation" -> when(clock.instant()).thenReturn(edge);
                case "scope" -> evidence.replace(2, new Snapshot(
                        new Scope("provider", "other", "build", "policy", "trust"), end, end));
                case "withdraw" -> evidence.replace(2, null);
                case "expiredLease" -> {
                    // No other Broker has claimed the row. The local clock still sees a live lease.
                    try (var connection = source.getConnection();
                            var expire = connection.prepareStatement(
                                    "UPDATE ma_tool_execution SET dispatch_lease_until = 1 WHERE execution_state = 'EXECUTING'")) {
                        assertEquals(1, expire.executeUpdate());
                    }
                    when(clock.instant()).thenReturn(Instant.EPOCH);
                }
                default -> { }
            }
            return true;
        });
        var answer = new CompletableFuture<Map<String, Object>>();
        when(transport.execute(any(), any(), any())).thenReturn(answer);
        when(transport.executeV3(any(), any(), any(), any(), any())).thenReturn(answer);
        when(transport.executeV4(any(), any(), any(), any(), any())).thenReturn(answer);
        var scheduler = Executors.newSingleThreadScheduledExecutor();
        try {
            var state = new RuntimeExecutionState(bindings, sessions, executions, transport, "broker", duration, clock, null);
            var dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings, sessions, executions,
                    provider, transport, null, "broker", duration, duration, clock, scheduler, scheduler, new AtomicBoolean());
            dispatcher.beginDispatch(context, prepared, payload, grant);
            verify(provider).isUsable(binding.getLease());
            if (scenario.equals("valid") || scenario.equals("lost")) {
                assertTrue(dispatcher.isInvoking("exec"));
                evidence.replace(2, null);
                if (scenario.equals("lost")) {
                    answer.completeExceptionally(new IllegalStateException("lost"));
                    dispatcher.beginDispatch(context, prepared);
                    assertEquals(ToolExecutionRecord.State.UNKNOWN, executions.findByExecutionCallId("exec").getState());
                } else {
                    Map<String, Object> result = protocol == 3 ? ToolExecutionRecord.cancelledBeforeV3Start()
                            : Map.of("executionStatus", "success", "responseParts", List.of());
                    answer.complete(protocol == 2 ? result : Map.of("state", "settled", "result", result));
                    assertEquals(result.get("executionStatus"), executions.findByExecutionCallId("exec").getExecutionStatus());
                }
                switch (protocol) {
                    case 2 -> verify(transport).execute(any(), any(), any());
                    case 3 -> verify(transport).executeV3(any(), any(), any(), any(), any());
                    case 4 -> verify(transport).executeV4(any(), any(), any(), any(), any());
                    default -> throw new AssertionError();
                }
            } else if (scenario.equals("expiredLease")) {
                verifyNoInteractions(transport);
                assertEquals(ToolExecutionRecord.State.UNKNOWN, executions.findByExecutionCallId("exec").getState());
            } else {
                verifyNoInteractions(transport);
                var settled = executions.findByExecutionCallId("exec");
                assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
                assertEquals("not_started", settled.getExecutionStatus());
                assertEquals(protocol == 3, settled.getResult().containsKey("capture"));
                assertEquals("runtime_deployment_evidence_required", ((Map<?, ?>) settled.getResult().get("error")).get("type"));
            }
            assertFalse(dispatcher.isInvoking("exec"));
        } finally {
            scheduler.shutdownNow();
            answer.cancel(false);
        }
    }

    @Test
    void deferredPayloadConflictIsRefusedBeforeDispatch() {
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(binding.getRequest()).thenReturn(new RuntimeProvisionRequest(scope, "harness", "local-process", "storage"));
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        var prepared = mock(ToolExecutionRecord.class);
        when(prepared.getExecutionCallId()).thenReturn("exec");
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", "sha256:" + "a".repeat(64), "dispatchMode", "deferred"));
        when(prepared.isCancelRequested()).thenReturn(false);
        var bindings = mock(RuntimeBindingRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = Executors.newSingleThreadScheduledExecutor();
        try {
            var registry = new RuntimeBindingRegistry(bindings, mock(RuntimeProvisioner.class),
                    mock(RuntimeSessionRepository.class), null, "broker",
                    Duration.ofMinutes(1), Clock.systemUTC());
            var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class),
                    bindings, mock(RuntimeSessionRepository.class), executions,
                    mock(RuntimeProvisioner.class), mock(RuntimeTransport.class), null, "broker",
                    Duration.ofMinutes(1), Duration.ofMinutes(1), Clock.systemUTC(), scheduler, scheduler,
                    new AtomicBoolean());
            var refused = assertThrows(RuntimeBrokerException.class,
                    () -> dispatcher.beginDispatch(context, prepared));
            assertEquals("runtime_execution_conflict", refused.getCode());
            verifyNoInteractions(executions);
        } finally {
            scheduler.shutdownNow();
        }
    }
}
