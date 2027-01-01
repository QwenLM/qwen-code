package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class LocalProcessV2AcknowledgementTest {
    private static final AesGcmSecretProtector PROTECTOR =
            new AesGcmSecretProtector("test", new byte[32]);

    @ParameterizedTest
    @ValueSource(strings = {"workspace", "session"})
    void localProcessV2SettlementAcknowledgesOriginalRuntime(String isolationMode) throws Exception {
        JdbcDataSource source = newH2("local-v2-ack-" + isolationMode);
        ManagedSchema.initialize(source);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(source);

        RuntimeScope scope = new RuntimeScope("tenant-1", "ws-1", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, isolationMode);
        String isolationKey = "session".equals(isolationMode) ? "harness-1" : null;
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, isolationKey, "local-process", "storage-1");
        RuntimeBindingRecord binding = readyBinding(bindings, request);
        RuntimeLease lease = binding.getLease();
        RuntimeSession rtSession = new RuntimeSession("harness-1", "rt-sess-1", "bootstrap", scope);
        admitReadySession(bindings, sessions, binding, rtSession);

        Map<String, Object> reference = Map.of(
                "sessionId", "rt-sess-1", "promptId", "prompt-1", "callId", "call-v2",
                "argsDigest", "sha256:" + "a".repeat(64));
        ToolExecutionRecord prepared = bindings.admitExecution(sessions, executions,
                new ToolExecutionRecord(
                        "exec-v2", "idem-v2", binding.getBindingId(), binding.getGeneration(),
                        "harness-1", "rt-sess-1", "prompt-1", "call-v2",
                        "sha256:" + "a".repeat(64), reference,
                        ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                        null, null, 0L, 0L, null));

        RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        when(provisioner.isUsable(lease)).thenReturn(true);
        RuntimeTransport transport = mock(RuntimeTransport.class);
        when(transport.execute(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(
                Map.of("executionStatus", "success", "responseParts", List.of())));
        CountDownLatch acked = new CountDownLatch(1);
        AtomicReference<RuntimeSession> ackedSession = new AtomicReference<>();
        when(transport.acknowledgeV2(eq(lease), any(), eq(reference))).thenAnswer(call -> {
            ackedSession.set(call.getArgument(1));
            acked.countDown();
            return CompletableFuture.completedFuture(null);
        });

        ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
        ScheduledExecutorService renewal = Executors.newSingleThreadScheduledExecutor();
        try {
            RuntimeExecutionState state = new RuntimeExecutionState(
                    bindings, sessions, executions, transport, "broker-1",
                    Duration.ofSeconds(30), Clock.systemUTC(), null);
            RuntimeExecutionDispatcher dispatcher = new RuntimeExecutionDispatcher(
                    mock(RuntimeBindingRegistry.class), state, bindings, sessions, executions,
                    provisioner, transport, null, "broker-1", Duration.ofSeconds(30),
                    Duration.ofSeconds(5), Clock.systemUTC(), scheduler, renewal,
                    new AtomicBoolean(false));
            dispatcher.beginDispatch(new SessionContext(rtSession, binding, lease), prepared, null);

            assertTrue(acked.await(5, TimeUnit.SECONDS),
                    "local-process v2 settlement must trigger acknowledgeV2");
            assertNotNull(ackedSession.get());
            assertEquals("harness-1", ackedSession.get().getHarnessSessionId());
            assertEquals("rt-sess-1", ackedSession.get().getRuntimeSessionId());
            verify(transport).acknowledgeV2(eq(lease), any(), eq(reference));
            ToolExecutionRecord settled = executions.findByExecutionCallId("exec-v2");
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
        } finally {
            scheduler.shutdownNow();
            renewal.shutdownNow();
        }
    }

    @Test
    void localProcessV2AckFailureIsBestEffortAndPreservesSettledOutcome() throws Exception {
        JdbcDataSource source = newH2("local-v2-ack-fail");
        ManagedSchema.initialize(source);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(source);

        RuntimeScope scope = new RuntimeScope("tenant-1", "ws-1", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, null, "local-process", "storage-1");
        RuntimeBindingRecord binding = readyBinding(bindings, request);
        RuntimeLease lease = binding.getLease();
        RuntimeSession rtSession = new RuntimeSession("harness-2", "rt-sess-2", "bootstrap", scope);
        admitReadySession(bindings, sessions, binding, rtSession);

        Map<String, Object> reference = Map.of(
                "sessionId", "rt-sess-2", "promptId", "prompt-2", "callId", "call-v2-fail",
                "argsDigest", "sha256:" + "b".repeat(64));
        ToolExecutionRecord prepared = bindings.admitExecution(sessions, executions,
                new ToolExecutionRecord(
                        "exec-v2-fail", "idem-v2-fail", binding.getBindingId(), binding.getGeneration(),
                        "harness-2", "rt-sess-2", "prompt-2", "call-v2-fail",
                        "sha256:" + "b".repeat(64), reference,
                        ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                        null, null, 0L, 0L, null));

        RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        when(provisioner.isUsable(lease)).thenReturn(true);
        RuntimeTransport transport = mock(RuntimeTransport.class);
        when(transport.execute(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(
                Map.of("executionStatus", "success", "responseParts", List.of())));
        CountDownLatch ackAttempted = new CountDownLatch(1);
        when(transport.acknowledgeV2(eq(lease), any(), eq(reference))).thenAnswer(call -> {
            ackAttempted.countDown();
            throw new IllegalStateException("worker gone");
        });

        ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
        ScheduledExecutorService renewal = Executors.newSingleThreadScheduledExecutor();
        try {
            RuntimeExecutionState state = new RuntimeExecutionState(
                    bindings, sessions, executions, transport, "broker-1",
                    Duration.ofSeconds(30), Clock.systemUTC(), null);
            RuntimeExecutionDispatcher dispatcher = new RuntimeExecutionDispatcher(
                    mock(RuntimeBindingRegistry.class), state, bindings, sessions, executions,
                    provisioner, transport, null, "broker-1", Duration.ofSeconds(30),
                    Duration.ofSeconds(5), Clock.systemUTC(), scheduler, renewal,
                    new AtomicBoolean(false));
            dispatcher.beginDispatch(new SessionContext(rtSession, binding, lease), prepared, null);

            assertTrue(ackAttempted.await(5, TimeUnit.SECONDS));
            ToolExecutionRecord settled = executions.findByExecutionCallId("exec-v2-fail");
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertEquals("success", settled.getExecutionStatus());
        } finally {
            scheduler.shutdownNow();
            renewal.shutdownNow();
        }
    }

    @Test
    void localProcessV3CaptureDoesNotTriggerV2Acknowledgement() throws Exception {
        JdbcDataSource source = newH2("local-v3-skip-v2-ack");
        ManagedSchema.initialize(source);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(source);

        RuntimeScope scope = new RuntimeScope("tenant-1", "ws-1", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, null, "local-process", "storage-1");
        RuntimeBindingRecord binding = readyBinding(bindings, request);
        RuntimeSession rtSession = new RuntimeSession("harness-3", "rt-sess-3", "bootstrap", scope);
        admitReadySession(bindings, sessions, binding, rtSession);

        Map<String, Object> reference = Map.of(
                "sessionId", "rt-sess-3", "promptId", "prompt-3", "callId", "call-v3",
                "argsDigest", "sha256:" + "c".repeat(64), "runtimeProtocol", 3);
        Map<String, Object> result = Map.of(
                "executionStatus", "success", "responseParts", List.of(),
                "capture", Map.of("captureStatus", "complete"));
        ToolExecutionRecord settled = new ToolExecutionRecord(
                "exec-v3", "idem-v3", binding.getBindingId(), binding.getGeneration(),
                "harness-3", "rt-sess-3", "prompt-3", "call-v3",
                "sha256:" + "c".repeat(64), reference,
                ToolExecutionRecord.State.SETTLED, "success", result, 1L, false,
                null, null, 0L, 0L, Instant.now());

        RuntimeTransport transport = mock(RuntimeTransport.class);
        RuntimeToolAcknowledgements acknowledgements = new RuntimeToolAcknowledgements(sessions, transport);
        acknowledgements.acknowledgePersistedTools(binding, settled).toCompletableFuture().join();

        verify(transport, never()).acknowledgeV2(any(), any(), any());
    }

    @Test
    void localProcessV4SettledNotStartedSkipsWorkerAcknowledgement() {
        JdbcDataSource source = newH2("local-v4-skip-ack");
        ManagedSchema.initialize(source);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        RuntimeScope scope = new RuntimeScope("tenant-1", "ws-1", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, null, "local-process", "storage-1");
        RuntimeBindingRecord binding = readyBinding(bindings, request);
        RuntimeSession rtSession = new RuntimeSession("harness-4", "rt-sess-4", "bootstrap", scope);
        admitReadySession(bindings, sessions, binding, rtSession);
        Map<String, Object> reference = Map.of(
                "sessionId", "rt-sess-4", "promptId", "prompt-4", "callId", "call-v4",
                "argsDigest", "sha256:" + "d".repeat(64), "resultProtocol", 4);
        ToolExecutionRecord settled = new ToolExecutionRecord(
                "exec-v4", "idem-v4", binding.getBindingId(), binding.getGeneration(),
                "harness-4", "rt-sess-4", "prompt-4", "call-v4",
                "sha256:" + "d".repeat(64), reference,
                ToolExecutionRecord.State.SETTLED, "not_started",
                Map.of("executionStatus", "not_started", "responseParts", List.of()), 1L, false,
                null, null, 0L, 0L, Instant.now());
        RuntimeTransport transport = mock(RuntimeTransport.class);
        new RuntimeToolAcknowledgements(sessions, transport)
                .acknowledgePersistedTools(binding, settled).toCompletableFuture().join();
        verify(transport, never()).acknowledgeV4(any(), any(), any(), any(), any());
    }

    @ParameterizedTest
    @CsvSource({
            "runtimeProtocol,false",
            "runtimeProtocol,true",
            "deferred_v3,false",
            "deferred_v3,true"
    })
    void sshMeasuredV4NotStartedDrainSkipsLegacyWorkerAcknowledgement(
            String mode, boolean withDiagnostics) {
        JdbcDataSource source = newH2("ssh-v4-skip-ack-" + mode + "-" + withDiagnostics);
        ManagedSchema.initialize(source);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        RuntimeScope scope = new RuntimeScope("tenant-1", "ws-1", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, "harness-ssh", "ssh-process", "storage-1");
        RuntimeBindingRecord binding = readyBinding(bindings, request);
        RuntimeSession rtSession = new RuntimeSession("harness-ssh", "rt-sess-ssh", "bootstrap", scope);
        admitReadySession(bindings, sessions, binding, rtSession);
        Map<String, Object> reference = new LinkedHashMap<>();
        reference.put("sessionId", "rt-sess-ssh");
        reference.put("promptId", "prompt-ssh");
        reference.put("callId", "call-ssh");
        reference.put("argsDigest", "sha256:" + "e".repeat(64));
        reference.put("resultProtocol", 4);
        if ("runtimeProtocol".equals(mode)) {
            reference.put("runtimeProtocol", 3);
            reference.put("inputDigest", "e".repeat(64));
        } else {
            reference.put("dispatchMode", "deferred_v3");
            reference.put("publicationId", "pub-ssh");
            reference.put("payloadDigest", "sha256:" + "e".repeat(64));
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("executionStatus", "not_started");
        result.put("responseParts", List.of());
        result.put("capture", null);
        if (withDiagnostics) {
            result.put(RuntimeToolMeasurements.FIELD, Map.of(
                    "protocolVersion", 4,
                    "executionProtocol", 3,
                    "measurements", Map.of(),
                    "resultDigest", "0".repeat(64)));
        }
        ToolExecutionRecord settled = new ToolExecutionRecord(
                "exec-ssh", "idem-ssh", binding.getBindingId(), binding.getGeneration(),
                "harness-ssh", "rt-sess-ssh", "prompt-ssh", "call-ssh",
                "sha256:" + "e".repeat(64), reference,
                ToolExecutionRecord.State.SETTLED, "not_started", result, 1L, false,
                null, null, 0L, 0L, Instant.now());
        RuntimeTransport transport = mock(RuntimeTransport.class);
        new RuntimeToolAcknowledgements(sessions, transport)
                .acknowledgePersistedTools(binding, settled).toCompletableFuture().join();
        if (withDiagnostics) {
            Map<String, Object> expectedReceipt = new LinkedHashMap<>();
            expectedReceipt.put("executionCallId", "exec-ssh");
            expectedReceipt.put("manifest", null);
            expectedReceipt.put("deliveryStatus", "committed");
            expectedReceipt.put("historyRevision", null);
            verify(transport).acknowledgeV4(
                    eq(binding.getLease()), any(), eq(reference), eq(result), eq(expectedReceipt));
            verify(transport, never()).acknowledge(any(), any(), any(), any());
            verify(transport, never()).acknowledgeV3(any(), any(), any(), any());
        } else {
            verifyNoInteractions(transport);
        }
    }

    @Test
    void localProcessV4SettledCancelledSkipsWorkerAcknowledgement() {
        JdbcDataSource source = newH2("local-v4-cancel-ack");
        ManagedSchema.initialize(source);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        RuntimeScope scope = new RuntimeScope("tenant-1", "ws-1", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, null, "local-process", "storage-1");
        RuntimeBindingRecord binding = readyBinding(bindings, request);
        RuntimeSession rtSession = new RuntimeSession("harness-4", "rt-sess-4", "bootstrap", scope);
        admitReadySession(bindings, sessions, binding, rtSession);
        Map<String, Object> reference = Map.of(
                "sessionId", "rt-sess-4", "promptId", "prompt-4", "callId", "call-v4",
                "argsDigest", "sha256:" + "d".repeat(64), "resultProtocol", 4);
        ToolExecutionRecord settled = new ToolExecutionRecord(
                "exec-v4", "idem-v4", binding.getBindingId(), binding.getGeneration(),
                "harness-4", "rt-sess-4", "prompt-4", "call-v4",
                "sha256:" + "d".repeat(64), reference,
                ToolExecutionRecord.State.SETTLED, "cancelled",
                Map.of("executionStatus", "cancelled"), 1L, false,
                null, null, 0L, 0L, Instant.now());
        RuntimeTransport transport = mock(RuntimeTransport.class);
        new RuntimeToolAcknowledgements(sessions, transport)
                .acknowledgePersistedTools(binding, settled).toCompletableFuture().join();
        verifyNoInteractions(transport);
    }

    static RuntimeBindingRecord readyBinding(RuntimeBindingRepository bindings,
            RuntimeProvisionRequest request) {
        RuntimeBindingRecord created = bindings.findOrCreate(request);
        RuntimeBindingRecord claimed = bindings.claimOperation(
                created.getBindingId(), "broker-1", Duration.ofMinutes(5));
        var seed = claimed.getProvisionSeed();
        RuntimeLease lease = new RuntimeLease(
                seed.getProvisionalRuntimeId(),
                URI.create("http://127.0.0.1:9"),
                seed.getToken(),
                seed.getLeaseId(),
                seed.getEpoch());
        Instant now = Instant.now();
        return bindings.compareAndSet(claimed, claimed.withAttestation(
                lease, new RuntimeResourceHandle(request.getProvisionerKind(), 1, Map.of("pid", 1)), now, now));
    }

    static void admitReadySession(RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions, RuntimeBindingRecord binding,
            RuntimeSession rtSession) {
        RuntimeSessionRecord acquiring = bindings.admitSession(sessions, new RuntimeSessionRecord(
                rtSession, binding.getBindingId(), binding.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0L, Instant.now()));
        sessions.compareAndSet(acquiring,
                acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now()));
    }

    static JdbcDataSource newH2(String prefix) {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + prefix + "-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }
}
