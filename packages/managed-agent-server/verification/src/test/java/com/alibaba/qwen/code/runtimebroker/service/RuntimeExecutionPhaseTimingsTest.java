package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolExecutionPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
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
import org.springframework.jdbc.core.JdbcTemplate;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.when;

/**
 * Verifies {@link RuntimeExecutionDispatcher} records real broker-side phase timings
 * ({@code runtimeWaitMs}, {@code brokerDispatchMs}, {@code deliveryMs}, and multi-tenant
 * {@code approvalWaitMs} backfill) against a real H2 repository, omits unmeasurable phases
 * without fabricating {@code 0}, and degrades gracefully when persistence fails.
 */
class RuntimeExecutionPhaseTimingsTest {
    private static final String TRACE_ID = "7b8f2a109c3e45d1a6f7890bcdef1234";
    private static final String TRACEPARENT = "00-" + TRACE_ID + "-1234567890abcdef-01";
    private static final AesGcmSecretProtector PROTECTOR =
            new AesGcmSecretProtector("test", new byte[32]);

    @Test
    void measuredV4ExecutionPersistsBrokerPhasesAndBackfillsApprovalWait() throws Exception {
        JdbcDataSource source = newH2("broker-measured-v4");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(source);

        RuntimeScope scope = new RuntimeScope("tenant-1", "ws-1", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, null, "local-process", "storage-1");
        RuntimeBindingRecord binding = readyBinding(bindings, request);
        RuntimeLease lease = binding.getLease();
        RuntimeSession rtSession = new RuntimeSession("sess-1", "rt-sess-1", "bootstrap", scope);
        admitReadySession(bindings, sessions, binding, rtSession);

        // Seed a cross-tenant decided ACTION row that must NOT match tenant-1, plus the real tenant-1 row.
        jdbc.update(
                "INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, record_kind,"
                        + " domain, record_id, action_id, revision, action_version, state,"
                        + " options_json, prompt_id, gmt_create, settled_at, first_sequence)"
                        + " VALUES ('other-tenant', 'ws-1', 'sess-1', 'ACTION', 'action', 'act-other',"
                        + " 'act-other', 2, 1, 'decided',"
                        + " '{\"functionCallId\":\"call-v4\",\"turnId\":\"prompt-1\",\"createdAt\":1000}',"
                        + " 'prompt-1', 1000, 9999, 1)");
        // Seed a decided approval ACTION row matching (tenant-1, sess-1, prompt-1, call-v4).
        jdbc.update(
                "INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, record_kind,"
                        + " domain, record_id, action_id, revision, action_version, state,"
                        + " options_json, prompt_id, gmt_create, settled_at, first_sequence)"
                        + " VALUES ('tenant-1', 'ws-1', 'sess-1', 'ACTION', 'action', 'act-1',"
                        + " 'act-1', 2, 1, 'decided',"
                        + " '{\"functionCallId\":\"call-v4\",\"turnId\":\"prompt-1\",\"createdAt\":1000}',"
                        + " 'prompt-1', 1000, 1425, 1)");

        Map<String, Object> reference = Map.of(
                "sessionId", "rt-sess-1", "promptId", "prompt-1", "callId", "call-v4",
                "argsDigest", "sha256:" + "a".repeat(64), "resultProtocol", 4);
        ToolExecutionRecord prepared = bindings.admitExecution(sessions, executions,
                new ToolExecutionRecord(
                        "exec-v4", "idem-v4", binding.getBindingId(), binding.getGeneration(),
                        "sess-1", "rt-sess-1", "prompt-1", "call-v4",
                        "sha256:" + "a".repeat(64), reference,
                        ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                        null, null, 0L, 0L, null));
        jdbc.update("UPDATE ma_tool_execution SET traceparent = ? WHERE execution_call_id = ?",
                TRACEPARENT, prepared.getExecutionCallId());

        RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        when(provisioner.isUsable(lease)).thenReturn(true);
        RuntimeTransport transport = mock(RuntimeTransport.class);
        Map<String, Object> workerResult = Map.of(
                "executionStatus", "success",
                "responseParts", List.of(),
                "diagnostics", Map.of("measurements", Map.of(
                        "protocol", "managed-tool-measurements/1",
                        "executionDurationMs", 5L,
                        "executionOutcome", "success")));
        when(transport.executeV4(any(), any(), any(), any(), any())).thenAnswer(invocation ->
                CompletableFuture.supplyAsync(() -> {
                    try {
                        Thread.sleep(25L);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                    return Map.<String, Object>of("state", "settled", "result", workerResult);
                }));
        when(transport.acknowledgeV4(any(), any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(null));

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

            awaitSettled(executions, prepared.getExecutionCallId());
            ToolExecutionPhaseDiagnostics diag = awaitDiagnosticsWithDelivery(
                    executions, prepared.getExecutionCallId());
            assertThat(diag.traceId()).isEqualTo(TRACE_ID);
            ToolPhaseTimings timings = diag.phaseTimings();
            assertThat(timings).isNotNull();
            assertThat(timings.approvalWaitMs()).isEqualTo(425L);
            assertThat(timings.runtimeWaitMs()).isNotNull().isGreaterThanOrEqualTo(0L);
            assertThat(timings.brokerDispatchMs()).isNotNull().isGreaterThanOrEqualTo(10L);
            assertThat(timings.deliveryMs()).isNotNull().isGreaterThanOrEqualTo(0L);
        } finally {
            scheduler.shutdownNow();
            renewal.shutdownNow();
        }
    }

    @Test
    void legacyV2ExecutionOmitsBrokerDispatchAndApprovalWhenUnmeasured() throws Exception {
        JdbcDataSource source = newH2("broker-legacy-v2");
        ManagedSchema.initialize(source);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(source);

        RuntimeScope scope = new RuntimeScope("tenant-1", "ws-1", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, null, "local-process", "storage-1");
        RuntimeBindingRecord binding = readyBinding(bindings, request);
        RuntimeLease lease = binding.getLease();
        RuntimeSession rtSession = new RuntimeSession("sess-2", "rt-sess-2", "bootstrap", scope);
        admitReadySession(bindings, sessions, binding, rtSession);

        Map<String, Object> reference = Map.of(
                "sessionId", "rt-sess-2", "promptId", "prompt-2", "callId", "call-v2",
                "argsDigest", "sha256:" + "b".repeat(64));
        ToolExecutionRecord prepared = bindings.admitExecution(sessions, executions,
                new ToolExecutionRecord(
                        "exec-v2", "idem-v2", binding.getBindingId(), binding.getGeneration(),
                        "sess-2", "rt-sess-2", "prompt-2", "call-v2",
                        "sha256:" + "b".repeat(64), reference,
                        ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                        null, null, 0L, 0L, null));

        RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        when(provisioner.isUsable(lease)).thenReturn(true);
        RuntimeTransport transport = mock(RuntimeTransport.class);
        when(transport.execute(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(
                Map.of("executionStatus", "success", "responseParts", List.of())));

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

            awaitSettled(executions, prepared.getExecutionCallId());
            ToolExecutionPhaseDiagnostics diag = awaitDiagnosticsWithDelivery(
                    executions, prepared.getExecutionCallId());
            ToolPhaseTimings timings = diag.phaseTimings();
            assertThat(timings).isNotNull();
            assertThat(timings.approvalWaitMs()).isNull();
            assertThat(timings.brokerDispatchMs()).isNull();
            assertThat(timings.runtimeWaitMs()).isNotNull().isGreaterThanOrEqualTo(0L);
            assertThat(timings.deliveryMs()).isNotNull().isGreaterThanOrEqualTo(0L);
        } finally {
            scheduler.shutdownNow();
            renewal.shutdownNow();
        }
    }

    @Test
    void phaseTimingsWriteFailureDoesNotPreventExecutionSettlement() throws Exception {
        JdbcDataSource source = newH2("broker-fail-open");
        ManagedSchema.initialize(source);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcToolExecutionRepository delegate = new JdbcToolExecutionRepository(source);
        ToolExecutionRepository failingTimingsRepo = spy(delegate);
        doThrow(new IllegalStateException("simulated diagnostic write error"))
                .when(failingTimingsRepo).mergePhaseTimings(anyString(), any());

        RuntimeScope scope = new RuntimeScope("tenant-1", "ws-1", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, null, "local-process", "storage-1");
        RuntimeBindingRecord binding = readyBinding(bindings, request);
        RuntimeLease lease = binding.getLease();
        RuntimeSession rtSession = new RuntimeSession("sess-3", "rt-sess-3", "bootstrap", scope);
        admitReadySession(bindings, sessions, binding, rtSession);

        ToolExecutionRecord prepared = bindings.admitExecution(sessions, delegate,
                new ToolExecutionRecord(
                        "exec-fail-open", "idem-fail-open", binding.getBindingId(),
                        binding.getGeneration(), "sess-3", "rt-sess-3", "prompt-3",
                        "call-fail-open", "sha256:" + "c".repeat(64),
                        Map.of("sessionId", "rt-sess-3", "promptId", "prompt-3",
                                "callId", "call-fail-open", "argsDigest", "sha256:" + "c".repeat(64)),
                        ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                        null, null, 0L, 0L, null));

        RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        when(provisioner.isUsable(lease)).thenReturn(true);
        RuntimeTransport transport = mock(RuntimeTransport.class);
        when(transport.execute(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(
                Map.of("executionStatus", "success", "responseParts", List.of())));

        ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
        ScheduledExecutorService renewal = Executors.newSingleThreadScheduledExecutor();
        try {
            RuntimeExecutionState state = new RuntimeExecutionState(
                    bindings, sessions, failingTimingsRepo, transport, "broker-1",
                    Duration.ofSeconds(30), Clock.systemUTC(), null);
            RuntimeExecutionDispatcher dispatcher = new RuntimeExecutionDispatcher(
                    mock(RuntimeBindingRegistry.class), state, bindings, sessions,
                    failingTimingsRepo, provisioner, transport, null, "broker-1",
                    Duration.ofSeconds(30), Duration.ofSeconds(5), Clock.systemUTC(),
                    scheduler, renewal, new AtomicBoolean(false));
            dispatcher.beginDispatch(new SessionContext(rtSession, binding, lease), prepared, null);

            awaitSettled(delegate, prepared.getExecutionCallId());
            ToolExecutionRecord settled = delegate.findByExecutionCallId(prepared.getExecutionCallId());
            assertThat(settled.getState()).isEqualTo(ToolExecutionRecord.State.SETTLED);
            assertThat(settled.getExecutionStatus()).isEqualTo("success");
        } finally {
            scheduler.shutdownNow();
            renewal.shutdownNow();
        }
    }

    private static RuntimeBindingRecord readyBinding(RuntimeBindingRepository bindings,
            RuntimeProvisionRequest request) {
        RuntimeBindingRecord created = bindings.findOrCreate(request);
        RuntimeBindingRecord claimed = bindings.claimOperation(
                created.getBindingId(), "broker-1", Duration.ofMinutes(5));
        assertThat(claimed).isNotNull();
        var seed = claimed.getProvisionSeed();
        RuntimeLease lease = new RuntimeLease(
                seed.getProvisionalRuntimeId(),
                URI.create("http://127.0.0.1:9"),
                seed.getToken(),
                seed.getLeaseId(),
                seed.getEpoch());
        Instant now = Instant.now();
        RuntimeBindingRecord ready = claimed.withAttestation(
                lease,
                new RuntimeResourceHandle("local-process", 1, Map.of("pid", 1)),
                now,
                now);
        RuntimeBindingRecord saved = bindings.compareAndSet(claimed, ready);
        assertThat(saved).isNotNull();
        return saved;
    }

    private static void admitReadySession(RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions, RuntimeBindingRecord binding,
            RuntimeSession rtSession) {
        RuntimeSessionRecord acquiring = bindings.admitSession(sessions, new RuntimeSessionRecord(
                rtSession, binding.getBindingId(), binding.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0L, Instant.now()));
        RuntimeSessionRecord ready = sessions.compareAndSet(
                acquiring, acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        assertThat(ready).isNotNull();
    }

    private static void awaitSettled(ToolExecutionRepository repository, String executionCallId)
            throws InterruptedException {
        long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        while (System.nanoTime() < deadline) {
            ToolExecutionRecord current = repository.findByExecutionCallId(executionCallId);
            if (current != null && current.getState() == ToolExecutionRecord.State.SETTLED) {
                return;
            }
            Thread.sleep(10L);
        }
        throw new AssertionError("Execution did not settle in time: " + executionCallId);
    }

    private static ToolExecutionPhaseDiagnostics awaitDiagnosticsWithDelivery(
            ToolExecutionRepository repository, String executionCallId) throws InterruptedException {
        long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        while (System.nanoTime() < deadline) {
            ToolExecutionPhaseDiagnostics diag = repository.findPhaseDiagnostics(executionCallId)
                    .orElse(null);
            if (diag != null && diag.phaseTimings() != null
                    && diag.phaseTimings().deliveryMs() != null) {
                return diag;
            }
            Thread.sleep(10L);
        }
        throw new AssertionError("Phase timings were not persisted in time: " + executionCallId);
    }

    private static JdbcDataSource newH2(String prefix) {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + prefix + "-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }
}
