package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChildWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceOperatorRecoveryStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:workspace-execution;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class WorkspaceRuntimeTest {
    @Autowired
    private ManagedAgentStore sessions;
    @Autowired
    private JdbcWorkspaceExecutionStore authority;
    @Autowired
    private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired
    private DataSource dataSource;
    @TempDir
    private Path temp;

    @Test
    void stoppedHookHolderWaitsForPersistedReceiptThenReleasesAtomically() throws Exception {
        var fixture = retainedHook();
        var local = mock(RuntimeProvisioner.class);
        var pending = new CompletableFuture<com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt>();
        when(local.stopDrained(any())).thenReturn(pending);
        var wrapper = new WorkspaceRuntimeProvisioner(local, null, authority);
        var stopping = wrapper.stopDrained(fixture.binding());
        verify(local).stopDrained(fixture.binding());
        assertThat(authority.hasHolder(fixture.binding())).isTrue();
        var releasing = fixture.bindings().beginSessionRelease(fixture.sessions(), fixture.executions(), fixture.session());
        assertThatThrownBy(() -> fixture.bindings().completeStoppedSessionRelease(
                fixture.sessions(), fixture.executions(), releasing, fixture.binding()))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(authority.hasHolder(fixture.binding())).isTrue();
        var receipt = new com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt(fixture.binding().getBindingId(),
                fixture.binding().getGeneration(), fixture.binding().getProvisionSeed().getProvisionRequestId(),
                fixture.binding().getResourceHandle(), Instant.now());
        pending.complete(receipt);
        assertThat(stopping.toCompletableFuture().get()).isEqualTo(receipt);
        assertThat(authority.hasHolder(fixture.binding())).isTrue();
        var stopped = fixture.bindings().compareAndSet(fixture.binding(), fixture.binding().withDrainReceipt(receipt));
        assertThat(fixture.bindings().renewOperation(stopped.getBindingId(), stopped.getOperationOwner(),
                stopped.getOperationGeneration(), Duration.ofMinutes(5))).isNotNull();
        assertThat(fixture.bindings().completeStoppedSessionRelease(fixture.sessions(), fixture.executions(),
                releasing, stopped).getState()).isEqualTo(RuntimeSessionRecord.State.RELEASED);
        assertThat(authority.hasHolder(stopped)).isFalse();
        assertThat(fixture.bindings().findById(stopped.getBindingId()).getDrainReceipt()).isEqualTo(receipt);
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"expired", "takeover", "foreign-binding", "foreign-generation", "bad-digest", "unknown-execution"})
    void stoppedHookReleaseRefusesFencedOrUnverifiedCleanup(String fault) throws Exception {
        var fixture = retainedHook();
        var receipt = new com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt(fixture.binding().getBindingId(),
                fixture.binding().getGeneration(), fixture.binding().getProvisionSeed().getProvisionRequestId(),
                fixture.binding().getResourceHandle(), Instant.now());
        var stopped = fixture.bindings().compareAndSet(fixture.binding(), fixture.binding().withDrainReceipt(receipt));
        var releasing = fixture.bindings().beginSessionRelease(fixture.sessions(), fixture.executions(), fixture.session());
        switch (fault) {
            case "expired" -> jdbc.update("UPDATE ma_runtime_binding SET operation_lease_until = 946684800000 WHERE binding_id = ?", stopped.getBindingId());
            case "takeover" -> {
                fixture.bindings().releaseOperation(stopped.getBindingId(), stopped.getOperationOwner(), stopped.getOperationGeneration());
                assertThat(fixture.bindings().claimOperation(stopped.getBindingId(), "other", Duration.ofMinutes(5))).isNotNull();
            }
            case "foreign-binding", "foreign-generation", "bad-digest" -> {
                jdbc.update("UPDATE ma_storage_owner SET binding_id = ?, runtime_generation = ?, runtime_session_id = ?, holder_id = 'unverified'"
                        + " WHERE physical_id = (SELECT execution_storage_id FROM ma_runtime_session WHERE runtime_session_id = ?)",
                        fault.equals("foreign-binding") ? "foreign" : stopped.getBindingId(),
                        stopped.getGeneration() + (fault.equals("foreign-generation") ? 1 : 0),
                        fixture.session().getRuntimeSessionId(), fixture.session().getRuntimeSessionId());
            }
            case "unknown-execution" -> {
                var execution = ToolExecutionRecord.prepared(UUID.randomUUID().toString(), UUID.randomUUID().toString(),
                        stopped.getBindingId(), stopped.getGeneration(), fixture.session().getSession().getHarnessSessionId(),
                        fixture.session().getRuntimeSessionId(), "prompt", "call", "digest",
                        Map.of("sessionId", fixture.session().getRuntimeSessionId(), "promptId", "prompt",
                                "callId", "call", "argsDigest", "digest"));
                fixture.executions().findOrCreate(execution);
                var claimed = fixture.executions().claimDispatch(execution.getExecutionCallId(),
                        "fixture-owner", Duration.ofMinutes(5));
                assertThat(claimed).isNotNull();
                assertThat(fixture.executions().compareAndSet(claimed, claimed.withUnknown(),
                        claimed.getDispatchOwner(), claimed.getDispatchGeneration()).getState())
                        .isEqualTo(ToolExecutionRecord.State.UNKNOWN);
            }
            default -> throw new AssertionError(fault);
        }
        assertThat(authority.canStopDrained(stopped)).isFalse();
        var local = mock(RuntimeProvisioner.class);
        assertThatThrownBy(() -> new WorkspaceRuntimeProvisioner(local, null, authority).stopDrained(stopped)
                .toCompletableFuture().join()).hasCauseInstanceOf(RuntimeBrokerException.class);
        verify(local, never()).stopDrained(any());
        var before = jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE holder_id IS NOT NULL");
        assertThatThrownBy(() -> fixture.bindings().completeStoppedSessionRelease(fixture.sessions(),
                fixture.executions(), releasing, stopped)).isInstanceOf(RuntimeBrokerException.class);
        assertThat(fixture.sessions().findById(releasing.getSession().getScope(), releasing.getRuntimeSessionId()).getState())
                .isEqualTo(RuntimeSessionRecord.State.RELEASING);
        assertThat(jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE holder_id IS NOT NULL")).isEqualTo(before);
    }

    @Test
    void drainReleasesNonHolderSessionWithoutClearingTheOtherOriginalHolder() throws Exception {
        var fixture = retainedHook(false);
        var admitted = fixture.bindings().admitSession(fixture.sessions(), new RuntimeSessionRecord(new RuntimeSession(
                fixture.session().getSession().getHarnessSessionId(), UUID.randomUUID().toString(), "bootstrap",
                fixture.session().getSession().getScope()), fixture.binding().getBindingId(), fixture.binding().getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        var other = fixture.sessions().compareAndSet(admitted, admitted.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        var receipt = new com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt(fixture.binding().getBindingId(),
                fixture.binding().getGeneration(), fixture.binding().getProvisionSeed().getProvisionRequestId(),
                fixture.binding().getResourceHandle(), Instant.now());
        var stopped = fixture.bindings().compareAndSet(fixture.binding(), fixture.binding().withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, fixture.binding().getLease(), Instant.now()).withDrainReceipt(receipt));
        var releasing = fixture.bindings().beginSessionRelease(fixture.sessions(), fixture.executions(), other);
        assertThat(fixture.bindings().completeStoppedSessionRelease(fixture.sessions(), fixture.executions(),
                releasing, stopped).getState()).isEqualTo(RuntimeSessionRecord.State.RELEASED);
        assertThat(authority.hasHolder(stopped)).isTrue();
        var owner = fixture.bindings().beginSessionRelease(fixture.sessions(), fixture.executions(), fixture.session());
        assertThat(fixture.bindings().completeStoppedSessionRelease(fixture.sessions(), fixture.executions(),
                owner, stopped).getState()).isEqualTo(RuntimeSessionRecord.State.RELEASED);
        assertThat(authority.hasHolder(stopped)).isFalse();
    }

    private RetainedHook retainedHook() throws Exception {
        return retainedHook(true);
    }

    private RetainedHook retainedHook(boolean drain) throws Exception {
        var session = createSession("storage", ".");
        var scope = resolver(session, temp.toRealPath()).resolve(session.sessionId()).scope();
        var bindings = bindings();
        var runtime = readyBinding(bindings, new RuntimeProvisionRequest(scope, session.sessionId(),
                "local-process", session.workspace().getStorageId()), 2);
        var runtimeSessions = new JdbcRuntimeSessionRepository(dataSource);
        var execution = new JdbcToolExecutionRepository(dataSource);
        var admitted = bindings.admitSession(runtimeSessions, new RuntimeSessionRecord(new RuntimeSession(
                session.sessionId(), UUID.randomUUID().toString(), "bootstrap", scope), runtime.getBindingId(),
                runtime.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        var held = runtimeSessions.compareAndSet(admitted, admitted.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        authority.claim(session.workspace(), held);
        var draining = drain ? bindings.compareAndSet(runtime, runtime.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, runtime.getLease(), Instant.now())) : runtime;
        return new RetainedHook(bindings, runtimeSessions, execution, draining, held);
    }

    private record RetainedHook(JdbcRuntimeBindingRepository bindings, JdbcRuntimeSessionRepository sessions,
            JdbcToolExecutionRepository executions, RuntimeBindingRecord binding, RuntimeSessionRecord session) { }

    @Test
    void operatorRecoveryRecordsTheHeldRuntimeSessionsOwnerOnASharedBinding() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var isolated = resolver(session, temp.toRealPath()).resolve(session.sessionId()).scope();
        var scope = new RuntimeScope(isolated.getTenantId(), isolated.getWorkspaceId(), isolated.getWorkspaceGeneration(),
                isolated.getCanonicalCwd(), isolated.getCapabilityDigest(), "workspace");
        var bindings = bindings();
        RuntimeBindingRecord runtime = readyBinding(bindings,
                new RuntimeProvisionRequest(scope, null, "local-process", session.workspace().getStorageId()), 2);
        String runtimeSessionId = UUID.randomUUID().toString();
        RuntimeSessionRecord held = bindings.admitSession(new JdbcRuntimeSessionRepository(dataSource),
                new RuntimeSessionRecord(new RuntimeSession(session.sessionId(), runtimeSessionId, "bootstrap", scope),
                        runtime.getBindingId(), runtime.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        authority.claim(session.workspace(), held);
        String callId = UUID.randomUUID().toString();
        var executions = new JdbcToolExecutionRepository(dataSource);
        executions.findOrCreate(ToolExecutionRecord.prepared(callId, UUID.randomUUID().toString(),
                runtime.getBindingId(), runtime.getGeneration(), session.sessionId(), runtimeSessionId, "prompt", "call",
                "digest", Map.of("sessionId", runtimeSessionId, "promptId", "prompt", "callId", "call",
                        "argsDigest", "digest", "runtimeProtocol", 3, "inputDigest", "digest", "dispatchMode", "deferred")));
        ToolExecutionRecord dispatched = executions.claimDispatch(callId, "dispatcher", Duration.ofMinutes(1));
        assertThat(executions.compareAndSet(dispatched, dispatched.withResult(Map.of("executionStatus", "success",
                "responseParts", List.of(), "capture", Map.of("captureStatus", "partial", "captureReason", "producer_lost")),
                1, Instant.now()), "dispatcher", dispatched.getDispatchGeneration())).isNotNull();
        var seed = runtime.getProvisionSeed();
        assertThat(bindings.compareAndSet(runtime, runtime.withRecoveryEvidence(new RuntimeRecoveryEvidence(
                UUID.randomUUID().toString(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, "registered-process-exit",
                Instant.now(), "host", seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), runtime.getResourceHandle()),
                null, Instant.now()))).isNotNull();

        var recovery = new WorkspaceOperatorRecoveryStore(jdbc,
                new DataSourceTransactionManager(dataSource), bindings, new ObjectMapper());
        String recoveryId = recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                recovery.inspect(runtime.getBindingId(), runtime.getGeneration()).holderKey(), "operator", "verified incident");
        assertThat(jdbc.queryForObject("SELECT session_id FROM ma_operation WHERE operation_id = ?", String.class,
                recoveryId.getBytes(StandardCharsets.UTF_8))).isEqualTo(session.sessionId());
    }

    @Test
    void operatorRecoveryFencesTheExactHeldGenerationBeforeAttestation() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var scope = resolver(session, temp.toRealPath()).resolve(session.sessionId()).scope();
        var bindings = bindings();
        var request = new RuntimeProvisionRequest(scope, session.sessionId(),
                "local-process", session.workspace().getStorageId());
        RuntimeBindingRecord runtime = readyBinding(bindings, request, 2);
        String runtimeSessionId = UUID.randomUUID().toString();
        RuntimeSessionRecord held = bindings.admitSession(new JdbcRuntimeSessionRepository(dataSource),
                new RuntimeSessionRecord(new RuntimeSession(session.sessionId(), runtimeSessionId,
                        "bootstrap", scope), runtime.getBindingId(), runtime.getGeneration(),
                        RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        authority.claim(session.workspace(), held);
        String callId = UUID.randomUUID().toString();
        Map<String, Object> reference = Map.of("sessionId", runtimeSessionId,
                "promptId", "prompt", "callId", "call", "argsDigest", "digest",
                "runtimeProtocol", 3, "inputDigest", "digest", "dispatchMode", "deferred");
        var executions = new JdbcToolExecutionRepository(dataSource);
        ToolExecutionRecord prepared = executions.findOrCreate(ToolExecutionRecord.prepared(callId,
                UUID.randomUUID().toString(), runtime.getBindingId(), runtime.getGeneration(),
                session.sessionId(), runtimeSessionId, "prompt", "call", "digest", reference));
        ToolExecutionRecord dispatched = executions.claimDispatch(callId, "dispatcher", Duration.ofMinutes(1));
        assertThat(dispatched).isNotNull();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("executionStatus", "success");
        result.put("responseParts", List.of());
        result.put("capture", Map.of("captureStatus", "partial",
                "captureReason", "producer_lost"));
        assertThat(executions.compareAndSet(dispatched,
                dispatched.withResult(result, 1, Instant.now()), "dispatcher",
                dispatched.getDispatchGeneration())).isNotNull();
        var seed = runtime.getProvisionSeed();
        var handle = runtime.getResourceHandle();
        RuntimeRecoveryEvidence originalLoss = new RuntimeRecoveryEvidence(UUID.randomUUID().toString(),
                RuntimeRecoveryEvidence.Fact.JOURNAL_LOST, "registered-process-exit", Instant.now(),
                "host", seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle);
        assertThat(bindings.compareAndSet(runtime,
                runtime.withRecoveryEvidence(originalLoss, null, Instant.now()))).isNotNull();

        var recovery = new WorkspaceOperatorRecoveryStore(jdbc,
                new DataSourceTransactionManager(dataSource), bindings, new ObjectMapper());
        var inspection = recovery.inspect(runtime.getBindingId(), runtime.getGeneration());
        assertThat(inspection.captureReason()).isEqualTo("producer_lost");
        assertThat(inspection.executionCallId()).isEqualTo(callId);
        assertThat(inspection.eligibleForPrepare()).isTrue();
        assertThatThrownBy(() -> recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                "0".repeat(64), "operator", "verified incident"))
                .isInstanceOf(IllegalStateException.class);
        String recoveryId = recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                inspection.holderKey(), "operator", "verified incident");
        assertThat(bindings.findById(runtime.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.LOST);
        assertThat(bindings.findById(runtime.getBindingId()).getLossEvidence())
                .isEqualTo(originalLoss);
        assertThat(bindings.findRecoveryCandidates("local-process", null, 100))
                .noneMatch(candidate -> candidate.getBindingId().equals(runtime.getBindingId()));
        assertThat(recovery.inspect(runtime.getBindingId(), runtime.getGeneration())
                .eligibleForPrepare()).isFalse();
        assertThat(recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                inspection.holderKey(), "operator", "verified incident")).isEqualTo(recoveryId);
        assertThatThrownBy(() -> recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                inspection.holderKey(), "other-operator", "verified incident"))
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> recovery.prepare(runtime.getBindingId(), runtime.getGeneration(),
                inspection.holderKey(), "operator", "changed reason"))
                .isInstanceOf(IllegalStateException.class);
        assertUnavailable(() -> authority.release(session.workspace(), held));
        assertThatThrownBy(() -> bindings.findOrCreate(new RuntimeProvisionRequest(
                scope, "other-session", "local-process", session.workspace().getStorageId())))
                .isInstanceOf(RuntimeBrokerException.class);
        RuntimeScope changedWorkspace = new RuntimeScope(scope.getTenantId(), "renamed-workspace",
                scope.getWorkspaceGeneration(), scope.getCanonicalCwd(),
                scope.getCapabilityDigest(), scope.getIsolationClass());
        assertThatThrownBy(() -> bindings.findOrCreate(new RuntimeProvisionRequest(
                changedWorkspace, "other-session", "local-process", session.workspace().getStorageId())))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> bindings.findOrCreate(new RuntimeProvisionRequest(
                changedWorkspace, "other-session", "local-process", "renamed-storage")))
                .isInstanceOf(RuntimeBrokerException.class);
        authority.assertHeld(session.workspace(), held);
        var operation = recovery.operation(recoveryId);
        recovery.requireSnapshot(operation, bindings.findById(runtime.getBindingId()));
        String handleJson = jdbc.queryForObject("SELECT result_json"
                + " FROM ma_operation WHERE operation_kind = 'WORKSPACE_OPERATOR_RECOVERY' AND operation_id = ?",
                String.class, recoveryId);
        var damagedHandle = (com.fasterxml.jackson.databind.node.ObjectNode) new ObjectMapper().readTree(handleJson);
        ((com.fasterxml.jackson.databind.node.ObjectNode) damagedHandle.path("data")).put("resource_handle_json", "{}");
        jdbc.update("UPDATE ma_operation SET result_json = ?"
                + " WHERE operation_kind = 'WORKSPACE_OPERATOR_RECOVERY' AND operation_id = ?", damagedHandle.toString(), recoveryId);
        assertThatThrownBy(() -> recovery.requireSnapshot(operation,
                bindings.findById(runtime.getBindingId()))).isInstanceOf(IllegalStateException.class);
        jdbc.update("UPDATE ma_operation SET result_json = ?"
                + " WHERE operation_kind = 'WORKSPACE_OPERATOR_RECOVERY' AND operation_id = ?", handleJson, recoveryId);
        byte[] evidence = "verified stopped writers".getBytes(StandardCharsets.UTF_8);
        recovery.attest(operation, evidence);
        recovery.attest(operation, evidence);
        assertThatThrownBy(() -> recovery.attest(operation,
                "changed proof".getBytes(StandardCharsets.UTF_8)))
                .isInstanceOf(IllegalStateException.class);
        authority.assertHeld(session.workspace(), held);

        RuntimeBindingRecord fenced = bindings.claimOperation(runtime.getBindingId(),
                "operator-test", Duration.ofSeconds(10));
        assertThat(fenced).isNotNull();
        RuntimeRecoveryEvidence stop = new RuntimeRecoveryEvidence(UUID.randomUUID().toString(),
                RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED, "operator-attested:" + recoveryId,
                Instant.now(), "host", seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle);
        assertThat(bindings.compareAndSet(fenced,
                fenced.withRecoveryEvidence(originalLoss, stop, Instant.now()))).isNotNull();
        RuntimeProvisioner local = mock(RuntimeProvisioner.class);
        when(local.kind()).thenReturn("local-process");
        when(local.supportsKind("local-process")).thenReturn(true);
        when(local.supportsStartupRecovery(any())).thenReturn(true);
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?",
                session.tenantId());
        jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 2"
                + " WHERE session_id = ?", session.sessionId());
        try (var broker = new RuntimeBrokerService(
                ignored -> CompletableFuture.failedFuture(new AssertionError("authorization was consulted")),
                new WorkspaceRuntimeProvisioner(local, null, authority), new HttpRuntimeTransport(),
                bindings, new JdbcRuntimeSessionRepository(dataSource), executions,
                "operator-test", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            RuntimeBindingRecord released = broker.recoverBinding(runtime.getBindingId(), runtime.getGeneration())
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            assertThat(released.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
            assertThat(released.getStopEvidence().source()).isEqualTo("operator-attested:" + recoveryId);
        }
        recovery.complete(operation);
        assertThat(recovery.operation(recoveryId).completed()).isTrue();
        recovery.attest(operation, evidence);
        assertThatThrownBy(() -> recovery.attest(operation,
                "changed proof".getBytes(StandardCharsets.UTF_8)))
                .isInstanceOf(IllegalStateException.class);
        assertThat(executions.findByExecutionCallId(callId).getState())
                .isEqualTo(ToolExecutionRecord.State.SETTLED);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner"
                + " WHERE binding_id = ?", Long.class, runtime.getBindingId())).isZero();
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', ?, 'OPERATOR')",
                session.tenantId(), "actor".getBytes(StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE', deleted_at = NULL"
                + " WHERE session_id = ?", session.sessionId());
        RuntimeSessionRecord next = holder(session, "next");
        authority.claim(session.workspace(), next);
        authority.assertHeld(session.workspace(), next);
    }

    @Test
    void resolvesSavedWorkspaceAndFrozenReferencesDespiteDefaultAndRegistryConfigChanges() throws Exception {
        SessionRecord session = createSession("storage", "child");
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        var resolver = resolver(session, root);
        var resolved = resolver.resolve(session.sessionId());
        assertThat(resolved.scope().getCanonicalCwd()).isEqualTo(root.toString());
        assertThat(resolved.binding().getCwdRelative()).isEqualTo("child");
        assertThat(resolved.scope().getWorkspaceId()).isEqualTo("workspace");
        assertThat(resolved.scope().getCapabilityDigest()).isEqualTo(WorkspaceExecutionProfile.CAPABILITY_DIGEST);
        jdbc.update("UPDATE ma_workspace SET config_ref = 'later', policy_ref = 'later' WHERE tenant_id = ?",
                session.tenantId());
        assertThat(resolver.resolve(session.sessionId())).isEqualTo(resolved);
        jdbc.update("UPDATE ma_workspace SET workspace_generation = 2 WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
        jdbc.update("UPDATE ma_workspace SET workspace_generation = 1, storage_id = 'other' WHERE tenant_id = ?",
                session.tenantId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
    }

    @Test
    void refusesRevokedGrantsDeletedSessionsAndUnknownFrozenProfiles() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var resolver = resolver(session, temp.toRealPath());
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', ?, 'OPERATOR')",
                session.tenantId(), "actor".getBytes(StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 2 WHERE session_id = ?", session.sessionId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE', deleted_at = NULL,"
                + " workspace_config_ref = 'unknown', context_config_ref = ? WHERE session_id = ?",
                digest("unknown\0" + WorkspaceExecutionProfile.POLICY_REF), session.sessionId());
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
    }

    @Test
    void refusesStaleSessionSnapshotAfterDeletionOrBindingChange() {
        SessionRecord snapshot = createSession("storage", "child");
        authority.authorize(snapshot);
        jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 2"
                + " WHERE session_id = ?", snapshot.sessionId());
        assertUnavailable(() -> authority.authorize(snapshot));

        jdbc.update("UPDATE ma_session SET status = 'ACTIVE', deleted_at = NULL,"
                + " workspace_storage_id = 'replacement' WHERE session_id = ?", snapshot.sessionId());
        assertUnavailable(() -> authority.authorize(snapshot));
    }

    @Test
    void authorizationRefusesAnUnverifiedPhysicalMount() {
        SessionRecord session = createSession("storage", ".");
        WorkspaceStorageGuard guard = mock(WorkspaceStorageGuard.class);
        var checked = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource),
                new DataSourceTransactionManager(dataSource), guard));
        doThrow(WorkspaceExecutionStore.unavailable()).when(guard).verify(session.workspace());
        assertUnavailable(() -> checked.authorize(session));
        checked.authorizePassiveAttachment(session);
        verify(guard).verify(session.workspace());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> checked.authorizePassiveAttachment(session));
    }

    @Test
    void rejectsMissingReplacedSymlinkAndOverlappingMounts() throws Exception {
        SessionRecord session = createSession("storage", ".");
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        var resolver = resolver(session, root);
        Files.move(root, temp.resolve("old"));
        Files.createDirectory(root);
        assertUnavailable(() -> resolver.resolve(session.sessionId()));
        Path link = temp.resolve("link");
        Files.createSymbolicLink(link, root);
        assertThatThrownBy(() -> resolver(session, link)).isInstanceOf(IllegalStateException.class);
        var properties = properties(List.of(new WorkspaceMount(session.tenantId(), "storage", root.toString()),
                new WorkspaceMount("other-tenant", "other-storage", root.toString())));
        assertThatThrownBy(() -> new WorkspaceRuntimeResolver(sessions, authority, properties))
                .hasMessageContaining("overlap");
        var missing = new WorkspaceRuntimeResolver(sessions, authority, properties(List.of()));
        assertUnavailable(() -> missing.resolve(session.sessionId()));
    }

    @Test
    void boundSessionIsolationSwitchesTheResolvedScope() throws Exception {
        SessionRecord session = createSession("storage", ".");
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        assertThat(resolver(session, root).resolve(session.sessionId()).scope().getIsolationClass())
                .isEqualTo("session");
        var properties = properties(List.of(new WorkspaceMount(session.tenantId(),
                session.workspace().getStorageId(), root.toString())));
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        var resolver = new WorkspaceRuntimeResolver(sessions, authority, properties);
        assertThat(resolver.resolve(session.sessionId()).scope().getIsolationClass()).isEqualTo("workspace");
    }

    @Test
    void sharedPlacementResolvesTheHarnessSessionSeparatelyFromTheEmptyIsolationKey() throws Exception {
        SessionRecord session = createSession("storage", ".");
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        var properties = properties(List.of(new WorkspaceMount(session.tenantId(),
                session.workspace().getStorageId(), root.toString())));
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        var resolver = new WorkspaceRuntimeResolver(sessions, authority, properties);
        var resolved = resolver.resolve(session.sessionId());
        assertThat(resolved.scope().getIsolationClass()).isEqualTo("workspace");
        var local = mock(RuntimeProvisioner.class);
        when(local.kind()).thenReturn("local-process");
        when(local.createRequest(any(), any())).thenAnswer(invocation -> new RuntimeProvisionRequest(
                invocation.getArgument(0), invocation.getArgument(1), "local-process"));
        var provisioner = new WorkspaceRuntimeProvisioner(local, resolver, authority);
        // Before the fix the empty isolation key resolved the Session and failed
        // workspace_unavailable; the Harness Session id must travel on its own.
        var request = provisioner.createRequest(resolved.scope(), null, session.sessionId());
        assertThat(request.getIsolationKey()).isNull();
        assertThat(request.getStorageId()).isEqualTo("storage");
        assertThat(request.getScope()).isEqualTo(resolved.scope());
        var binding = new RuntimeBindingRecord("binding-forget", request, 1,
                RuntimeBindingRecord.State.RELEASED, null, true, null, null, 0, 1, null, Instant.now());
        provisioner.forgetPlacement(binding);
        org.mockito.Mockito.verify(local).forgetPlacement(binding);
    }

    @Test
    void boundSessionsConvergeOnOneSharedWorkspaceBinding() throws Exception {
        SessionRecord first = createSession("storage", ".");
        SessionRecord second = sessions.findSessionById(sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(first.tenantId())
                .actorId("actor")
                .idempotencyKey("create-2")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build()).sessionId()).orElseThrow();
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        var properties = properties(List.of(new WorkspaceMount(first.tenantId(),
                first.workspace().getStorageId(), root.toString())));
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        var resolver = new WorkspaceRuntimeResolver(sessions, authority, properties);
        var local = mock(RuntimeProvisioner.class);
        when(local.kind()).thenReturn("local-process");
        when(local.createRequest(any(), any())).thenAnswer(invocation -> new RuntimeProvisionRequest(
                invocation.getArgument(0), invocation.getArgument(1), "local-process"));
        var provisioner = new WorkspaceRuntimeProvisioner(local, resolver, authority);
        var firstRequest = provisioner.createRequest(resolver.resolve(first.sessionId()).scope(), null,
                first.sessionId());
        var secondRequest = provisioner.createRequest(resolver.resolve(second.sessionId()).scope(), null,
                second.sessionId());
        // The shared placement carries no per-Session key, so both Sessions place identically.
        assertThat(secondRequest).isEqualTo(firstRequest);
        var bindings = bindings();
        assertThat(bindings.findOrCreate(secondRequest).getBindingId())
                .isEqualTo(bindings.findOrCreate(firstRequest).getBindingId());
    }

    @Test
    void sharedPlacementReadyCheckValidatesTheWorkspaceMount() throws Exception {
        SessionRecord session = createSession("storage", ".");
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        var properties = properties(List.of(new WorkspaceMount(session.tenantId(),
                session.workspace().getStorageId(), root.toString())));
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        var resolver = new WorkspaceRuntimeResolver(sessions, authority, properties);
        var scope = resolver.resolve(session.sessionId()).scope();
        resolver.requireMountCurrent(scope, "storage");
        assertUnavailable(() -> resolver.requireMountCurrent(scope, "other-storage"));
    }

    @Test
    void independentSqlClientsShareStorageAndFenceStaleRelease() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(session.tenantId())
                .actorId("actor")
                .idempotencyKey("second-create")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build());
        var secondSession = sessions.findSessionById(created.sessionId()).orElseThrow();
        var binding = session.workspace();
        RuntimeSessionRecord first = holder(session, "first");
        RuntimeSessionRecord second = holder(secondSession, "second");
        var otherClient = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource), new DataSourceTransactionManager(dataSource)));
        CyclicBarrier start = new CyclicBarrier(2);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var one = pool.submit(() -> contend(authority, binding, first, start));
            var two = pool.submit(() -> contend(otherClient, binding, second, start));
            assertThat(one.get(5, TimeUnit.SECONDS)).isTrue();
            assertThat(two.get(5, TimeUnit.SECONDS)).isTrue();
            authority.assertHeld(binding, first);
            otherClient.assertHeld(binding, second);
            authority.release(binding, first);
            otherClient.assertHeld(binding, second);
            otherClient.claim(binding, first);
            authority.release(binding, second);
            authority.assertHeld(binding, first);
            ContextBinding changedGeneration = new ContextBinding(binding.getTenantId(), "other-workspace", 2,
                    binding.getStorageId(), "child", binding.getContextConfigRef(), 1);
            assertUnavailable(() -> otherClient.claim(changedGeneration, second));
            authority.release(binding, first);
            var undo = ready(holder(secondSession, "undo"));
            otherClient.claim(binding, undo);
            otherClient.beginRewind(binding, undo);
            otherClient.endRewind(binding, undo);
            otherClient.release(binding, undo);
        }
    }

    @Test
    void fixedProfileMatchesCrossLanguageDigestDerivation() throws Exception {
        String refs = WorkspaceExecutionProfile.CONFIG_REF + "\0" + WorkspaceExecutionProfile.POLICY_REF;
        assertThat(digest(refs)).isEqualTo(WorkspaceExecutionProfile.CONTEXT_CONFIG_REF);
        assertThat(digest(WorkspaceExecutionProfile.PROFILE + "\0" + refs)).isEqualTo(WorkspaceExecutionProfile.CAPABILITY_DIGEST);
    }

    @Test
    void unknownExecutionRetainsItsOwnMembershipWithoutBlockingAnotherSession() throws Exception {
        var session = createSession("storage", ".");
        var first = holder(session, "unknown");
        authority.claim(session.workspace(), first);
        var executions = new JdbcToolExecutionRepository(dataSource);
        var prepared = executions.findOrCreate(ToolExecutionRecord.prepared(UUID.randomUUID().toString(),
                UUID.randomUUID().toString(), first.getBindingId(), first.getRuntimeGeneration(), session.sessionId(),
                first.getRuntimeSessionId(), "prompt", "call", "digest", Map.of("sessionId", first.getRuntimeSessionId(),
                        "promptId", "prompt", "callId", "call", "argsDigest", "digest")));
        var dispatched = executions.claimDispatch(prepared.getExecutionCallId(), "original", Duration.ofMinutes(1));
        var unknown = executions.compareAndSet(dispatched, dispatched.withUnknown(), "original", dispatched.getDispatchGeneration());
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(session.tenantId())
                .actorId("actor")
                .idempotencyKey("neighbor")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build());
        var neighbor = holder(sessions.findSessionById(created.sessionId()).orElseThrow(), "neighbor");
        authority.claim(session.workspace(), neighbor);
        authority.assertHeld(session.workspace(), first);
        authority.assertHeld(session.workspace(), neighbor);
        authority.release(session.workspace(), neighbor);
        assertThat(authority.isHeld(session.workspace(), neighbor)).isFalse();
        authority.assertHeld(session.workspace(), first);
        assertThat(executions.findByExecutionCallId(unknown.getExecutionCallId()).getState()).isEqualTo(ToolExecutionRecord.State.UNKNOWN);
        assertThat(executions.claimDispatch(unknown.getExecutionCallId(), "replay", Duration.ofMinutes(1))).isNull();
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {false, true})
    void rewindAllowsAnotherSessionWithCurrentMembership(boolean neighborHeld) throws Exception {
        var session = createSession("storage", ".");
        var fixture = transport(session);
        var ready = acquireReady(fixture);
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(session.tenantId())
                .actorId("actor")
                .idempotencyKey("neighbor")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build());
        var neighbor = holder(sessions.findSessionById(created.sessionId()).orElseThrow(), "neighbor");
        authority.claim(session.workspace(), neighbor);
        var rewind = Map.<String, Object>of("kind", "raw-file-history", "action", "rewind", "promptId", "prompt");
        if (!neighborHeld) {
            authority.release(session.workspace(), neighbor);
        }
        var result = Map.of("state", Map.of(), "filesChanged", List.of("tracked.txt"), "filesFailed", List.of(), "conflict", false);
        when(fixture.http().control(any(), any(), eq(rewind))).thenReturn(CompletableFuture.completedFuture(result));
        assertThat(fixture.transport().control(fixture.lease(), ready.getSession(), rewind).toCompletableFuture().join())
                .isEqualTo(result);
        verify(fixture.http()).control(any(), any(), eq(rewind));
        if (neighborHeld) {
            authority.assertHeld(session.workspace(), neighbor);
        }
        authority.assertHeld(session.workspace(), ready);
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {false, true})
    void rewindAllowsLateSessionsAndRetainsOnlyItsOwnPendingStateOnUncertainty(boolean uncertain) throws Exception {
        var session = createSession("storage", ".");
        var fixture = transport(session);
        var ready = acquireReady(fixture);
        var rival = holder(neighbor(session), "late");
        var operation = Map.<String, Object>of("kind", "raw-file-history", "action", "rewind", "promptId", "prompt");
        var response = new CompletableFuture<Object>();
        when(fixture.http().control(any(), any(), eq(operation))).thenReturn(response);
        var rewinding = fixture.transport().control(fixture.lease(), ready.getSession(), operation).toCompletableFuture();
        authority.claim(session.workspace(), rival);
        authority.assertHeld(session.workspace(), rival);
        assertThat(authority.hasPendingRewind(ready)).isTrue();
        if (uncertain) {
            response.completeExceptionally(new IllegalStateException("lost rewind result"));
            assertThatThrownBy(rewinding::join).hasRootCauseMessage("lost rewind result");
            authority.claim(session.workspace(), rival);
            authority.assertHeld(session.workspace(), rival);
            assertThat(authority.hasPendingRewind(ready)).isTrue();
            assertThatThrownBy(() -> fixture.transport().releaseMount(fixture.lease(), ready.getSession()))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_writer_unproven"));
            assertThat(fixture.transport().execute(fixture.lease(), ready.getSession(), Map.of()).toCompletableFuture().join())
                    .containsEntry("executionStatus", "not_started");
            verify(fixture.http(), never()).execute(any(), any(), any());
            assertThatThrownBy(() -> authority.beginRewind(session.workspace(), ready))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_rewind_recovery_required"));
        } else {
            var result = Map.of("state", Map.of(), "filesChanged", List.of(), "filesFailed", List.of(), "conflict", false);
            response.complete(result);
            assertThat(rewinding.join()).isEqualTo(result);
            assertThat(authority.hasPendingRewind(ready)).isFalse();
            authority.claim(session.workspace(), rival);
            authority.assertHeld(session.workspace(), ready);
            authority.assertHeld(session.workspace(), rival);
        }
    }

    @Test
    void twoSessionsKeepIndependentPendingRewindsUntilTheirOwnConfirmedRelease() throws Exception {
        var session = createSession("storage", ".");
        var first = transport(session);
        var firstReady = acquireReady(first);
        var second = transport(neighbor(session));
        var secondReady = acquireReady(second);
        var operation = Map.<String, Object>of("kind", "raw-file-history", "action", "rewind", "promptId", "prompt");
        when(first.http().control(any(), any(), eq(operation)))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("first outcome unknown")));
        when(second.http().control(any(), any(), eq(operation)))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("second outcome unknown")));
        assertThatThrownBy(() -> first.transport().control(first.lease(), firstReady.getSession(), operation)
                .toCompletableFuture().join()).hasRootCauseMessage("first outcome unknown");
        assertThatThrownBy(() -> second.transport().control(second.lease(), secondReady.getSession(), operation)
                .toCompletableFuture().join()).hasRootCauseMessage("second outcome unknown");
        assertThat(authority.hasPendingRewind(firstReady)).isTrue();
        assertThat(authority.hasPendingRewind(secondReady)).isTrue();
        assertThat(first.transport().release(first.lease(), firstReady.getSession()).toCompletableFuture().join()).isTrue();
        assertThat(authority.hasPendingRewind(firstReady)).isFalse();
        assertThat(authority.isHeld(session.workspace(), firstReady)).isFalse();
        assertThat(authority.hasPendingRewind(secondReady)).isTrue();
        assertThat(authority.isHeld(session.workspace(), secondReady)).isTrue();
        assertThat(second.transport().release(second.lease(), secondReady.getSession()).toCompletableFuture().join()).isTrue();
        assertThat(authority.hasPendingRewind(secondReady)).isFalse();
        assertThat(authority.isHeld(session.workspace(), secondReady)).isFalse();
    }

    @Test
    void rewindRequiresReadyOriginalMembership() throws Exception {
        var session = createSession("storage", ".");
        var fixture = transport(session);
        authority.claim(session.workspace(), fixture.record());
        assertUnavailable(() -> authority.beginRewind(session.workspace(), fixture.record()));
        var running = ready(fixture.record());
        authority.beginRewind(session.workspace(), running);
        authority.endRewind(session.workspace(), running);
        authority.release(session.workspace(), running);
        assertUnavailable(() -> authority.beginRewind(session.workspace(), running));
    }

    @Test
    void releasesAnUnclaimedSessionWithoutActivatingItOrReleasingTheWorkspaceHolder() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var rival = ready(holder(session, "holder"));
        authority.claim(session.workspace(), rival);
        authority.beginRewind(session.workspace(), rival);
        var repository = new JdbcRuntimeSessionRepository(dataSource);
        var releasing = repository.compareAndSet(fixture.record(),
                fixture.record().withState(RuntimeSessionRecord.State.RELEASING, Instant.now()));
        assertThat(releasing).isNotNull();
        assertThat(fixture.transport().release(fixture.lease(), releasing.getSession()).toCompletableFuture().join()).isTrue();
        assertThat(authority.isHeld(session.workspace(), rival)).isTrue();
        assertThat(authority.hasPendingRewind(rival)).isTrue();
        assertUnavailable(() -> authority.claim(session.workspace(), releasing));
        verify(fixture.http(), never()).installContext(any(), any(), any(), any());
        verify(fixture.http(), never()).activateWorkspace(any(), any(), any(), any(Boolean.class));
    }

    @Test
    void mountHandbackLeavesTheWorkerDetachOwedToTheLaterFullRelease() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var binding = session.workspace();
        var runtimeSession = fixture.record().getSession();
        var ready = acquireReady(fixture);
        // #13800: the handback frees only the holder; the worker keeps the
        // installation a re-drive of this READY identity reuses.
        assertThat(fixture.transport().releaseMount(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .isTrue();
        verify(fixture.http(), never()).release(any(), any());
        verify(fixture.http(), never()).activateWorkspace(any(), any(), any(), eq(false));
        var rival = holder(session, "rival");
        authority.claim(binding, rival);
        assertThat(new JdbcRuntimeSessionRepository(dataSource).compareAndSet(ready,
                ready.withState(RuntimeSessionRecord.State.RELEASING, Instant.now()))).isNotNull();
        assertThat(fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join()).isTrue();
        // The detach the absent-holder shortcut would skip reaches the worker,
        // and the rival's mount survives it; a repeated release owes nothing.
        verify(fixture.http()).release(fixture.lease(), runtimeSession);
        verify(fixture.http()).activateWorkspace(any(), any(), any(), eq(false));
        authority.assertHeld(binding, rival);
        assertThat(fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join()).isTrue();
        verify(fixture.http()).release(fixture.lease(), runtimeSession);
    }

    @Test
    void mountHandbackAfterAFailedCleanupReleaseKeepsTheWorkerDetachOwed() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var binding = session.workspace();
        var runtimeSession = fixture.record().getSession();
        var ready = acquireReady(fixture);
        assertThat(new JdbcRuntimeSessionRepository(dataSource).compareAndSet(ready,
                ready.withState(RuntimeSessionRecord.State.RELEASING, Instant.now()))).isNotNull();
        // #13800: the turn's cleanup release failed at the worker, so the
        // Session parks RELEASING with its installation still in place and
        // hands its mount back.
        when(fixture.http().release(any(), any()))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("lost release")))
                .thenReturn(CompletableFuture.completedFuture(true));
        assertThatThrownBy(() -> fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .hasRootCauseMessage("lost release");
        assertThat(fixture.transport().releaseMount(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .isTrue();
        var rival = holder(session, "rival");
        authority.claim(binding, rival);
        // The retried cleanup release still reaches the worker and the
        // deactivation instead of the absent-holder shortcut.
        assertThat(fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join()).isTrue();
        verify(fixture.http(), times(2)).release(fixture.lease(), runtimeSession);
        verify(fixture.http()).activateWorkspace(any(), any(), any(), eq(false));
        authority.assertHeld(binding, rival);
    }

    @Test
    void mountHandbackOfANeverInstalledSessionOwesNoDetach() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var rival = ready(holder(session, "holder"));
        authority.claim(session.workspace(), rival);
        authority.beginRewind(session.workspace(), rival);
        assertThat(fixture.transport().releaseMount(fixture.lease(), fixture.record().getSession())
                .toCompletableFuture().join()).isTrue();
        var releasing = new JdbcRuntimeSessionRepository(dataSource).compareAndSet(fixture.record(),
                fixture.record().withState(RuntimeSessionRecord.State.RELEASING, Instant.now()));
        assertThat(releasing).isNotNull();
        assertThat(fixture.transport().release(fixture.lease(), releasing.getSession()).toCompletableFuture().join())
                .isTrue();
        assertThat(authority.isHeld(session.workspace(), rival)).isTrue();
        assertThat(authority.hasPendingRewind(rival)).isTrue();
        verify(fixture.http(), never()).release(any(), any());
        verify(fixture.http(), never()).activateWorkspace(any(), any(), any(), any(Boolean.class));
    }

    @Test
    void reclaimRejoinsAHandedBackMountAlongsideAnotherMember() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var binding = session.workspace();
        var runtimeSession = fixture.record().getSession();
        var ready = acquireReady(fixture);
        fixture.transport().releaseMount(fixture.lease(), runtimeSession).toCompletableFuture().join();
        var rival = holder(session, "rival");
        authority.claim(binding, rival);
        fixture.transport().reclaimMount(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.assertHeld(binding, rival);
        authority.release(binding, rival);
        fixture.transport().reclaimMount(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.assertHeld(binding, ready);
        fixture.transport().reclaimMount(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.assertHeld(binding, ready);
    }

    private RuntimeSessionRecord acquireReady(TransportFixture fixture) {
        when(fixture.http().installContext(any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of()));
        when(fixture.http().activateWorkspace(any(), any(), any(), any(Boolean.class)))
                .thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().acquire(fixture.lease(), fixture.record().getSession()).toCompletableFuture().join();
        return new JdbcRuntimeSessionRepository(dataSource).compareAndSet(fixture.record(),
                fixture.record().withState(RuntimeSessionRecord.State.READY, Instant.now()));
    }

    @Test
    void ambiguousAcquireAndReleaseRetainOwnershipAndStaleReleaseCannotUnlockNewTurn() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var binding = session.workspace();
        var runtimeSession = fixture.record().getSession();
        var rival = holder(session, "rival");
        when(fixture.http().installContext(any(), any(), any(), any()))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("lost response")));
        assertThatThrownBy(() -> fixture.transport().acquire(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .hasRootCauseMessage("lost response");
        authority.claim(binding, rival);
        authority.assertHeld(binding, fixture.record());
        verify(fixture.http(), never()).activateWorkspace(any(), any(), any(), eq(true));
        when(fixture.http().installContext(any(), any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of()));
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(true))).thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().acquire(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.assertHeld(binding, fixture.record());
        assertThat(new JdbcRuntimeSessionRepository(dataSource).compareAndSet(fixture.record(),
                fixture.record().withState(RuntimeSessionRecord.State.RELEASING, Instant.now()))).isNotNull();
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false)))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("lost release")));
        assertThatThrownBy(() -> fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .hasRootCauseMessage("lost release");
        authority.claim(binding, rival);
        authority.assertHeld(binding, fixture.record());
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false))).thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.claim(binding, rival);
        fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join();
        authority.assertHeld(binding, rival);
    }

    @Test
    void postClaimAuthorityRefusalIsNotReportedAsAnUnclaimedWorkspace() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        when(fixture.http().installContext(any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of()));
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(true))).thenAnswer(ignored -> {
            jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
            return CompletableFuture.completedFuture(null);
        });
        assertThatThrownBy(() -> fixture.transport().acquire(fixture.lease(), fixture.record().getSession())
                .toCompletableFuture().join())
                .cause().isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("runtime_session_acquire_failed");
                    assertThat(error.getStatusCode()).isEqualTo(503);
                });
        authority.assertHeld(session.workspace(), fixture.record());
        authority.claim(session.workspace(), holder(session, "rival"));
        authority.assertHeld(session.workspace(), fixture.record());
    }

    @Test
    void synchronousPostClaimFailureRemainsUncertain() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        when(fixture.http().installContext(any(), any(), any(), any()))
                .thenThrow(WorkspaceExecutionStore.unavailable());
        assertThatThrownBy(() -> fixture.transport().acquire(fixture.lease(), fixture.record().getSession()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error ->
                        assertThat(error.getCode()).isEqualTo("runtime_session_acquire_failed"));
        authority.assertHeld(session.workspace(), fixture.record());
    }

    // The shared directory rule also fences the acquire path before the
    // storage claim: a sealed directory refuses before installContext or
    // ownership.claim can run.
    @Test
    void refusesAnUnreadableSessionDirectoryBeforeClaimingStorage() throws Exception {
        org.junit.jupiter.api.Assumptions.assumeTrue(java.nio.file
                .FileSystems.getDefault().supportedFileAttributeViews()
                .contains("posix"));
        SessionRecord session = createSession("storage", "sealed");
        java.nio.file.Path sealed = java.nio.file.Files.createDirectory(
                temp.resolve("sealed"));
        java.nio.file.Files.setPosixFilePermissions(sealed,
                java.nio.file.attribute.PosixFilePermissions
                        .fromString("---------"));
        org.junit.jupiter.api.Assumptions.assumeTrue(
                !java.nio.file.Files.isReadable(sealed)
                        || !java.nio.file.Files.isExecutable(sealed),
                "POSIX permission checks are not enforced for this uid");
        try {
            var fixture = transport(session);
            assertUnavailable(() -> fixture.transport().acquire(
                    fixture.lease(), fixture.record().getSession()));
            verify(fixture.http(), never()).installContext(any(), any(),
                    any(), any());
            // The ordering the name claims: no claim was recorded, so a
            // rival can still take the storage. A claim-before-validate
            // mutant strands the rival behind workspace_busy instead.
            authority.claim(session.workspace(), holder(session, "rival"));
        } finally {
            java.nio.file.Files.setPosixFilePermissions(sealed,
                    java.nio.file.attribute.PosixFilePermissions
                            .fromString("rwx------"));
        }
    }

    @Test
    void refusesMissingOrLinkedSessionDirectoryBeforeClaimingStorage() throws Exception {
        for (String cwd : List.of("missing", "link")) {
            SessionRecord session = createSession("storage", cwd);
            var fixture = transport(session);
            if (cwd.equals("link")) {
                Files.createSymbolicLink(temp.resolve("link"), Files.createDirectory(temp.resolve("outside")));
            }
            assertUnavailable(() -> fixture.transport().acquire(fixture.lease(), fixture.record().getSession()));
            verify(fixture.http(), never()).installContext(any(), any(), any(), any());
            authority.claim(session.workspace(), holder(session, "rival"));
        }
    }

    // The ENOTDIR shape on the acquire path: a persisted cwd under a plain
    // file is structural data, and the Turn must fail immediately with the
    // accurate terminal code — never 31 seconds of retries recorded as
    // hosted_harness_unavailable, nor a RECOVERY_BLOCKED park. assertUnavailable
    // pins both the code and isRetryable()==false, so folding the anomaly
    // into the probe's transient arm here reddens this test.
    @Test
    void refusesAPlainFileDescendantCwdTerminallyBeforeClaimingStorage() throws Exception {
        Files.writeString(temp.resolve("plain-file"), "nothing inside");
        SessionRecord session = createSession("storage", "plain-file/sub");
        var fixture = transport(session);
        assertUnavailable(() -> fixture.transport().acquire(
                fixture.lease(), fixture.record().getSession()));
        verify(fixture.http(), never()).installContext(any(), any(), any(), any());
        authority.claim(session.workspace(), holder(session, "rival"));
    }

    @Test
    void routesCapturedShellAndOriginalCleanupThroughV3AfterRevocation() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        Map<String, Object> publisher = Map.of("url", "http://127.0.0.1:1234/internal/hosted-shell-publisher/v1",
                "token", "a".repeat(43));
        when(fixture.http().installPublisherV3(any(), any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of()));
        fixture.transport().installPublisher(fixture.lease(), runtimeSession, publisher, null).toCompletableFuture().join();
        Map<String, Object> reference = Map.of("sessionId", runtimeSession.getRuntimeSessionId(), "promptId", "turn",
                "callId", "worker-call", "argsDigest", "sha256:" + "a".repeat(64), "runtimeProtocol", 3,
                "inputDigest", "b".repeat(64), "executionCallId", "execution", "toolName", "run_shell_command",
                "input", Map.of("command", "pwd"));
        Map<String, Object> result = Map.of("executionStatus", "success", "responseParts", List.of());
        Map<String, Object> response = Map.of("protocolVersion", 3, "toolResult", "managed-tool-result/1",
                "state", "settled", "lastSequence", 2, "result", result);
        when(fixture.http().executeV3(any(), any(), any(), any())).thenReturn(CompletableFuture.completedFuture(response));
        assertThat(fixture.transport().execute(fixture.lease(), runtimeSession, reference).toCompletableFuture().join())
                .isEqualTo(result);
        @SuppressWarnings({"rawtypes", "unchecked"})
        ArgumentCaptor<Map<String, Object>> wire = ArgumentCaptor.forClass((Class) Map.class);
        @SuppressWarnings({"rawtypes", "unchecked"})
        ArgumentCaptor<Map<String, Object>> capture = ArgumentCaptor.forClass((Class) Map.class);
        verify(fixture.http()).executeV3(eq(fixture.lease()), eq(runtimeSession), wire.capture(), capture.capture());
        assertThat(wire.getValue()).containsEntry("argsDigest", "b".repeat(64))
                .doesNotContainKeys("runtimeProtocol", "inputDigest", "executionCallId");
        assertThat(capture.getValue()).containsEntry("sessionId", session.sessionId())
                .containsEntry("tenantId", session.tenantId()).containsEntry("bindingGeneration", "1")
                .containsEntry("executionCallId", "execution");
        verify(fixture.http(), never()).execute(any(), any(), any());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> fixture.transport().installPublisher(fixture.lease(), runtimeSession, publisher, null));
        when(fixture.http().statusV3(any(), any(), any(), eq(0L))).thenReturn(CompletableFuture.completedFuture(response));
        when(fixture.http().cancelV3(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(response));
        when(fixture.http().acknowledgeV3(any(), any(), any(), any())).thenReturn(CompletableFuture.completedFuture(response));
        Map<String, Object> status = Map.of("state", "settled", "result", result);
        assertThat(fixture.transport().status(fixture.lease(), runtimeSession, reference, 0).toCompletableFuture().join()).isEqualTo(status);
        assertThat(fixture.transport().cancel(fixture.lease(), runtimeSession, reference).toCompletableFuture().join()).isEqualTo(status);
        assertThat(fixture.transport().acknowledge(fixture.lease(), runtimeSession, reference, Map.of()).toCompletableFuture().join()).isEqualTo(status);
    }

    @Test
    void rechecksAuthorityBeforeNewDispatchButAllowsOriginalCleanupAfterRevocation() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertThat(fixture.transport().execute(fixture.lease(), runtimeSession, Map.of()).toCompletableFuture().join())
                .containsEntry("executionStatus", "not_started")
                .containsEntry("error", Map.of("type", "workspace_unavailable",
                        "message", "Workspace execution was refused before dispatch."));
        assertThat(fixture.transport().execute(fixture.lease(), runtimeSession,
                Map.of("dispatchMode", "deferred"), Map.of("toolName", "write_file", "input", Map.of()))
                .toCompletableFuture().join()).containsEntry("executionStatus", "not_started");
        verify(fixture.http(), never()).execute(any(), any(), any());
        verify(fixture.http(), never()).execute(any(), any(), any(), any());
        when(fixture.http().cancel(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled")));
        when(fixture.http().status(any(), any(), any(), eq(0L))).thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled")));
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false))).thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().cancel(fixture.lease(), runtimeSession, Map.of()).toCompletableFuture().join();
        fixture.transport().status(fixture.lease(), runtimeSession, Map.of(), 0).toCompletableFuture().join();
        assertThat(fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join()).isTrue();
        authority.claim(session.workspace(), holder(session, "next"));
    }

    @Test
    void mcpAdmissionRequiresOwnershipAndRecoveryUsesTheOriginalOwnerAfterRevocation() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        Map<String, Object> configure = mcpControl(session, "mcp-configure");
        assertBusy(() -> fixture.transport().control(fixture.lease(), runtimeSession, configure));
        verify(fixture.http(), never()).control(any(), any(), any());
        authority.claim(session.workspace(), fixture.record());
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of("state", "running")));
        assertThat(fixture.transport().control(fixture.lease(), runtimeSession, configure).toCompletableFuture().join())
                .isEqualTo(Map.of("state", "running"));
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        for (String kind : List.of("mcp-configure", "mcp-discover")) {
            assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, mcpControl(session, kind)));
        }
        for (String kind : List.of("mcp-status", "mcp-cancel", "mcp-release")) {
            Map<String, Object> operation = mcpControl(session, kind);
            fixture.transport().control(fixture.lease(), runtimeSession, operation).toCompletableFuture().join();
            verify(fixture.http()).control(fixture.lease(), runtimeSession, operation);
        }
        authority.assertHeld(session.workspace(), fixture.record());
    }

    @Test
    void mcpRecoveryKeepsExactOwnershipWhenTheVerifiedMountIsUnavailable() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        WorkspaceStorageGuard guard = mock(WorkspaceStorageGuard.class);
        var checked = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource),
                new DataSourceTransactionManager(dataSource), guard));
        doThrow(WorkspaceExecutionStore.unavailable()).when(guard).verify(session.workspace());
        var transport = new WorkspaceRuntimeTransport(fixture.http(), resolver(session, temp.toRealPath()),
                checked, fixture.bindings(), new JdbcRuntimeSessionRepository(dataSource));
        assertUnavailable(() -> transport.control(fixture.lease(), runtimeSession, mcpControl(session, "mcp-configure")));
        verify(fixture.http(), never()).control(any(), any(), any());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        String storageKey = com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.key(session.tenantId(), session.workspace().getStorageId());
        var originalHolder = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE physical_id = ?", storageKey);
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled")));
        for (String kind : List.of("mcp-status", "mcp-cancel", "mcp-release")) {
            Map<String, Object> operation = mcpControl(session, kind);
            transport.control(fixture.lease(), runtimeSession, operation).toCompletableFuture().join();
            verify(fixture.http()).control(fixture.lease(), runtimeSession, operation);
        }
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE physical_id = ?", storageKey)).isEqualTo(originalHolder);
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'another-owner' WHERE physical_id = ?", storageKey);
        assertBusy(() -> transport.control(fixture.lease(), runtimeSession, mcpControl(session, "mcp-status")));
    }

    @Test
    void mcpLookupCannotUseAReplacedLeaseOrLostRuntime() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        Map<String, Object> lookup = mcpControl(session, "mcp-status");
        RuntimeLease changed = new RuntimeLease("replacement", fixture.lease().getEndpoint(), fixture.lease().getToken(),
                fixture.lease().getLeaseId(), fixture.lease().getEpoch() + 1);
        assertUnavailable(() -> fixture.transport().control(changed, runtimeSession, lookup));
        assertThat(fixture.bindings().compareAndSet(fixture.runtime(),
                fixture.runtime().withState(RuntimeBindingRecord.State.LOST, fixture.lease(), Instant.now()))).isNotNull();
        assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, lookup));
        verify(fixture.http(), never()).control(any(), any(), any());
        authority.assertHeld(session.workspace(), fixture.record());
    }

    @Test
    void hookAdmissionRequiresOwnershipAndRecoveryUsesTheOriginalOwnerAfterRevocation() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        Map<String, Object> configure = hookControl(session, "hook-execute");
        assertBusy(() -> fixture.transport().control(fixture.lease(), runtimeSession, configure));
        verify(fixture.http(), never()).control(any(), any(), any());
        authority.claim(session.workspace(), fixture.record());
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of("state", "running")));
        assertThat(fixture.transport().control(fixture.lease(), runtimeSession, configure).toCompletableFuture().join())
                .isEqualTo(Map.of("state", "running"));
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        for (String kind : List.of("hook-execute", "hook-catalog")) {
            assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, hookControl(session, kind)));
        }
        for (String kind : List.of("hook-status", "hook-cancel")) {
            Map<String, Object> operation = hookControl(session, kind);
            fixture.transport().control(fixture.lease(), runtimeSession, operation).toCompletableFuture().join();
            verify(fixture.http()).control(fixture.lease(), runtimeSession, operation);
        }
        authority.assertHeld(session.workspace(), fixture.record());
    }

    @Test
    void hookLookupCannotUseAReplacedLeaseOrLostRuntime() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        Map<String, Object> lookup = hookControl(session, "hook-status");
        RuntimeLease changed = new RuntimeLease("replacement", fixture.lease().getEndpoint(), fixture.lease().getToken(),
                fixture.lease().getLeaseId(), fixture.lease().getEpoch() + 1);
        assertUnavailable(() -> fixture.transport().control(changed, runtimeSession, lookup));
        assertThat(fixture.bindings().compareAndSet(fixture.runtime(),
                fixture.runtime().withState(RuntimeBindingRecord.State.LOST, fixture.lease(), Instant.now()))).isNotNull();
        assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, lookup));
        verify(fixture.http(), never()).control(any(), any(), any());
        authority.assertHeld(session.workspace(), fixture.record());
    }

    @Test
    void legacyCloseHooksUseTheOriginalRuntimeAndStillCheckCurrentAuthorization() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        var closeProperties = new ManagedAgentProperties();
        closeProperties.getHarness().setWorkspaceFilesEnabled(true);
        var closeStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), java.time.Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), closeProperties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        new TransactionTemplate(new DataSourceTransactionManager(dataSource)).execute(status -> {
            var admittedClose = closeStore.beginWorkspaceClose(session.tenantId(), session.sessionId(), "actor", "actor", "close", "digest", true);
            return closeStore.claimOperation(session.tenantId(), session.sessionId(), admittedClose.operation().operationId(),
                    "fixture-close-worker", Duration.ofMinutes(1)).orElseThrow();
        });
        fixture.bindings().requestHarnessDrain(session.tenantId(), session.sessionId());
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled")));
        for (String kind : List.of("hook-execute", "hook-catalog")) {
            Map<String, Object> hook = hookControl(session, kind);
            fixture.transport().control(fixture.lease(), runtimeSession, hook).toCompletableFuture().join();
            verify(fixture.http()).control(fixture.lease(), runtimeSession, hook);
        }
        assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, mcpControl(session, "mcp-configure")));
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, hookControl(session, "hook-execute")));
        fixture.transport().control(fixture.lease(), runtimeSession, hookControl(session, "hook-status")).toCompletableFuture().join();
        authority.assertHeld(session.workspace(), fixture.record());
        jdbc.update("UPDATE ma_operation SET state = 'COMPLETED', delivery_state = 'CONFIRMED', claim_until = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND operation_kind = 'CLOSE'", session.tenantId(), session.sessionId());
    }

    private static Map<String, Object> hookControl(SessionRecord session, String kind) {
        return Map.of("kind", kind, "operationId", kind,
                "sessionKey", Map.of("tenantId", session.tenantId(),
                        "workspaceId", session.workspace().getWorkspaceId(), "sessionId", session.sessionId()));
    }

    private static Map<String, Object> mcpControl(SessionRecord session, String kind) {
        return Map.of("kind", kind, "operationId", kind,
                "sessionKey", Map.of("tenantId", session.tenantId(),
                        "workspaceId", session.workspace().getWorkspaceId(), "sessionId", session.sessionId()));
    }

    @Test
    void v3OriginalControlSurvivesWorkspaceAuthorizationLossWithoutNewDispatch() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        Map<String, Object> original = Map.of("callId", "original");
        when(fixture.http().statusV3(any(), any(), any(), eq(0L)))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "executing")));
        when(fixture.http().cancelV3(any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "cancel_requested")));
        when(fixture.http().acknowledgeV3(any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled")));
        assertThat(fixture.transport().statusV3(fixture.lease(), runtimeSession, original, 0)
                .toCompletableFuture().join()).containsEntry("state", "executing");
        assertThat(fixture.transport().cancelV3(fixture.lease(), runtimeSession, original)
                .toCompletableFuture().join()).containsEntry("state", "cancel_requested");
        assertThat(fixture.transport().acknowledgeV3(fixture.lease(), runtimeSession, original, Map.of())
                .toCompletableFuture().join()).containsEntry("state", "settled");
        Map<String, Object> refusal = fixture.transport().executeV3(fixture.lease(), runtimeSession,
                original, Map.of(), Map.of()).toCompletableFuture().join();
        assertThat(refusal).containsEntry("state", "settled");
        Map<?, ?> result = (Map<?, ?>) refusal.get("result");
        assertThat(result.get("executionStatus")).isEqualTo("not_started");
        assertThat(result.get("capture")).isNull();
        assertThat(result.get("error")).isEqualTo(Map.of("type", "workspace_unavailable",
                "message", "Workspace execution was refused before dispatch."));
        verify(fixture.http(), never()).executeV3(any(), any(), any(), any(), any());
    }

    @Test
    void controlsRecheckWorkspaceAuthorityAndReleaseWaitsForProviderCleanup() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of()));
        fixture.transport().control(fixture.lease(), runtimeSession, Map.of("kind", "manifest"))
                .toCompletableFuture().join();
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        assertUnavailable(() -> fixture.transport().control(fixture.lease(), runtimeSession, Map.of("kind", "prepare")));
        verify(fixture.http(), never()).control(any(), any(), eq(Map.of("kind", "prepare")));
        fixture.transport().control(fixture.lease(), runtimeSession, Map.of("kind", "history"))
                .toCompletableFuture().join();
        when(fixture.http().release(any(), any())).thenReturn(CompletableFuture.failedFuture(new IllegalStateException("busy")));
        assertThatThrownBy(() -> fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join())
                .hasRootCauseMessage("busy");
        verify(fixture.http(), never()).activateWorkspace(any(), any(), any(), eq(false));
        authority.assertHeld(session.workspace(), fixture.record());
        when(fixture.http().release(any(), any())).thenReturn(CompletableFuture.completedFuture(true));
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false)))
                .thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().release(fixture.lease(), runtimeSession).toCompletableFuture().join();
        var order = inOrder(fixture.http());
        order.verify(fixture.http(), org.mockito.Mockito.times(2)).release(fixture.lease(), runtimeSession);
        order.verify(fixture.http()).activateWorkspace(any(), any(), any(), eq(false));
        authority.claim(session.workspace(), holder(session, "next"));
    }

    @Test
    void lateDeactivationCannotClearAHolderAfterTheLossFence() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var rival = holder(session, "rival");
        authority.claim(session.workspace(), fixture.record());
        var deactivation = new CompletableFuture<Void>();
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false))).thenReturn(deactivation);
        var releasing = fixture.transport().release(fixture.lease(), fixture.record().getSession()).toCompletableFuture();
        RuntimeBindingRecord lost = fixture.bindings().compareAndSet(fixture.runtime(),
                fixture.runtime().withState(RuntimeBindingRecord.State.LOST, fixture.lease(), Instant.now()));
        assertThat(lost).isNotNull();
        deactivation.complete(null);
        assertThatThrownBy(releasing::join).hasRootCauseInstanceOf(RuntimeBrokerException.class);
        authority.assertHeld(session.workspace(), fixture.record());
        authority.claim(session.workspace(), rival);
        authority.assertHeld(session.workspace(), fixture.record());
    }

    @Test
    void terminalMaintenanceReachesTheDelegateWhileTheSessionIsClosing() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var runtimeSession = fixture.record().getSession();
        authority.claim(session.workspace(), fixture.record());
        Map<String, Object> status = Map.of("kind", "terminal-status",
                "operationId", "terminal-attach:term-1:process", "targetOperationId", "term-1",
                "sessionKey", Map.of("tenantId", session.tenantId(),
                        "workspaceId", session.workspace().getWorkspaceId(), "sessionId", session.sessionId()));
        Map<String, Object> evidence = new LinkedHashMap<>();
        evidence.put("exitCode", 143);
        evidence.put("exitSignal", null);
        Map<String, Object> answer = Map.of("operationId", "term-1", "state", "exited",
                "evidence", evidence);
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(answer));
        assertThat(fixture.transport().control(fixture.lease(), runtimeSession, status).toCompletableFuture().join())
                .isEqualTo(answer);
        // The close drain sweeps terminal holds after the Session leaves
        // ACTIVE; the terminal family must ride the recovery arm like Shell
        // and Monitor, not the ACTIVE-only generic arm that refuses before
        // the delegate and wedges the hold.
        jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE tenant_id = ? AND session_id = ?",
                session.tenantId(), session.sessionId());
        assertThat(fixture.transport().control(fixture.lease(), runtimeSession, status).toCompletableFuture().join())
                .isEqualTo(answer);
        Map<String, Object> terminate = new LinkedHashMap<>(status);
        terminate.put("kind", "terminal-terminate");
        assertThat(fixture.transport().control(fixture.lease(), runtimeSession, terminate).toCompletableFuture().join())
                .isEqualTo(answer);
        verify(fixture.http(), times(3)).control(eq(fixture.lease()), eq(runtimeSession), any());
        // The terminal branch still validates Session ownership before forwarding.
        Map<String, Object> foreign = new LinkedHashMap<>(status);
        foreign.put("sessionKey", Map.of("tenantId", session.tenantId(),
                "workspaceId", session.workspace().getWorkspaceId(), "sessionId", "another-session"));
        assertThatThrownBy(() -> fixture.transport().control(fixture.lease(), runtimeSession, foreign))
                .isInstanceOf(RuntimeBrokerException.class)
                .extracting(error -> ((RuntimeBrokerException) error).getCode())
                .isEqualTo("runtime_control_operation_invalid");
        verify(fixture.http(), times(3)).control(any(), any(), any());
    }

    @Test
    void closingReleasePreservesTheNewSharedHolderWithoutCurrentAuthorization() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        authority.claim(session.workspace(), fixture.record());
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(session.tenantId())
                .actorId("actor")
                .idempotencyKey("rival-create")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build());
        var rival = holder(sessions.requireSession(session.tenantId(), created.sessionId()), "rival");
        authority.release(session.workspace(), fixture.record());
        authority.claim(session.workspace(), rival);
        assertThat(fixture.bindings().compareAndSet(fixture.runtime(), fixture.runtime()
                .withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, fixture.lease(), Instant.now()))).isNotNull();
        assertThat(new JdbcRuntimeSessionRepository(dataSource).compareAndSet(fixture.record(), fixture.record()
                .withState(RuntimeSessionRecord.State.RELEASING, Instant.now()))).isNotNull();
        jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE tenant_id = ? AND session_id = ?",
                session.tenantId(), session.sessionId());
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", session.tenantId());
        when(fixture.http().activateWorkspace(any(), any(), any(), eq(false)))
                .thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().release(fixture.lease(), fixture.record().getSession()).toCompletableFuture().join();
        assertThat(authority.isHeld(session.workspace(), rival)).isTrue();
        assertThat(authority.hasHolder(fixture.runtime())).isFalse();
        verify(fixture.http()).release(any(), any());
        verify(fixture.http()).activateWorkspace(any(), any(), any(), eq(false));
    }

    private TransportFixture transport(SessionRecord session) throws Exception {
        var resolver = resolver(session, temp.toRealPath());
        var resolved = resolver.resolve(session.sessionId());
        var runtimeSession = new RuntimeSession(session.sessionId(), UUID.randomUUID().toString(), "bootstrap", resolved.scope());
        var request = new RuntimeProvisionRequest(resolved.scope(), session.sessionId(), "local-process", "storage");
        var bindings = bindings();
        var runtime = readyBinding(bindings, request);
        var lease = runtime.getLease();
        var record = new RuntimeSessionRecord(runtimeSession, runtime.getBindingId(), runtime.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
        var runtimeSessions = new JdbcRuntimeSessionRepository(dataSource);
        record = bindings.admitSession(runtimeSessions, record);
        var http = mock(HttpRuntimeTransport.class);
        when(http.release(any(), any())).thenReturn(CompletableFuture.completedFuture(true));
        return new TransportFixture(new WorkspaceRuntimeTransport(http, resolver, authority, bindings, runtimeSessions),
                http, record, lease, runtime, bindings);
    }

    private record TransportFixture(WorkspaceRuntimeTransport transport, HttpRuntimeTransport http,
            RuntimeSessionRecord record, RuntimeLease lease, RuntimeBindingRecord runtime,
            RuntimeBindingRepository bindings) {
    }

    @Test
    void childWorkspaceMaintenanceAndToolTurnsExcludeEachOther() throws Exception {
        SessionRecord session = createSession("storage", ".");
        RuntimeSessionRecord turn = holder(session, UUID.randomUUID().toString());
        var childStore = new JdbcChildWorkspaceStore(jdbc,
                new DataSourceTransactionManager(dataSource));
        var child = childStore.admit(session.tenantId(), session.sessionId(), "run", session.workspace(), System.currentTimeMillis());
        var claimed = childStore.claim(child, "worker", System.currentTimeMillis(), 60_000);
        String maintenance = claimed.childWorkspaceId();
        long generation = claimed.claimGeneration();

        String maintenanceStep = authority.holdForMaintenance(session.workspace(), maintenance, generation);
        assertBusy(() -> authority.claim(session.workspace(), turn));
        assertBusy(() -> authority.assertHeld(session.workspace(), turn));
        authority.releaseMaintenance(session.workspace(), maintenance, generation, maintenanceStep);

        authority.claim(session.workspace(), turn);
        var refusedStorage = new java.util.ArrayList<String>();
        authority.onMaintenanceBusy(refusedStorage::add);
        assertBusy(() -> authority.holdForMaintenance(session.workspace(), maintenance, generation));
        assertThat(refusedStorage).hasSize(1);
        authority.release(session.workspace(), turn);
        maintenanceStep = authority.holdForMaintenance(session.workspace(), maintenance, generation);
        assertThat(jdbc.queryForList("SELECT maintenance_id FROM ma_storage_owner"
                + " WHERE maintenance_id = ? AND holder_id IS NOT NULL", String.class, maintenance))
                .containsExactly(maintenance);
        authority.releaseMaintenance(session.workspace(), maintenance, generation, maintenanceStep);
    }

    private JdbcRuntimeBindingRepository bindings() {
        return new JdbcRuntimeBindingRepository(dataSource, new AesGcmSecretProtector("test-key", new byte[32]));
    }

    private static RuntimeBindingRecord readyBinding(RuntimeBindingRepository bindings, RuntimeProvisionRequest request) {
        return readyBinding(bindings, request, 1);
    }

    private static RuntimeBindingRecord readyBinding(RuntimeBindingRepository bindings,
            RuntimeProvisionRequest request, int handleVersion) {
        var created = bindings.findOrCreate(request);
        var claimed = bindings.claimOperation(created.getBindingId(), "test", Duration.ofMinutes(5));
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        return bindings.compareAndSet(claimed, claimed.withAttestation(lease,
                new RuntimeResourceHandle("local-process", handleVersion, Map.of("provider", "local-process")),
                Instant.now(), Instant.now()));
    }

    private boolean contend(JdbcWorkspaceExecutionStore store, ContextBinding binding,
            RuntimeSessionRecord holder, CyclicBarrier barrier) throws Exception {
        barrier.await(5, TimeUnit.SECONDS);
        try {
            store.claim(binding, holder);
            return true;
        } catch (RuntimeBrokerException error) {
            assertThat(error.getCode()).isEqualTo("workspace_busy");
            assertThat(error.isRetryable()).isTrue();
            return false;
        }
    }

    @Test
    void heldTenantGuardDoesNotBlockMembershipChanges() throws Exception {
        SessionRecord session = createSession("storage", ".");
        var fixture = transport(session);
        var running = ready(fixture.record());
        String storageKey = com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.key(
                session.tenantId(), session.workspace().getStorageId());
        try (var connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try (var lock = connection.prepareStatement("SELECT tenant_id FROM ma_tenant_guard"
                    + " WHERE tenant_id = ? AND guard_domain = 'runtime_placement' FOR UPDATE")) {
                lock.setString(1, session.tenantId());
                try (var rows = lock.executeQuery()) {
                    assertThat(rows.next()).isTrue();
                }
            }
            authority.claim(session.workspace(), running);
            assertThat(memberCount(storageKey)).isEqualTo(1L);
            authority.beginRewind(session.workspace(), running);
            authority.endRewind(session.workspace(), running);
            authority.release(session.workspace(), running);
            assertThat(memberCount(storageKey)).isZero();
            connection.rollback();
        }
    }

    private long memberCount(String storageKey) {
        return jdbc.queryForObject("SELECT member_count FROM ma_storage_owner WHERE physical_id = ?",
                Long.class, storageKey);
    }

    private SessionRecord createSession(String storage, String cwd) {
        String tenant = UUID.randomUUID().toString();
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, storage);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, 'workspace', 1, ?,"
                + " 'Workspace', ?, ?, 'ACTIVE')", tenant, storage, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, "actor".getBytes(StandardCharsets.UTF_8));
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", cwd))
                .build());
        return sessions.findSessionById(created.sessionId()).orElseThrow();
    }

    private WorkspaceRuntimeResolver resolver(SessionRecord session, Path root) {
        return new WorkspaceRuntimeResolver(sessions, authority, properties(List.of(
                new WorkspaceMount(session.tenantId(), session.workspace().getStorageId(), root.toString()))));
    }

    private static ManagedAgentProperties properties(List<WorkspaceMount> mounts) {
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setWorkspaceMounts(mounts);
        return properties;
    }

    private RuntimeSessionRecord holder(SessionRecord session, String id) {
        var binding = session.workspace();
        var scope = new RuntimeScope(session.tenantId(), binding.getWorkspaceId(), "1", temp.toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var runtime = readyBinding(bindings(), new RuntimeProvisionRequest(scope, id, "local-process",
                binding.getStorageId()));
        return bindings().admitSession(new JdbcRuntimeSessionRepository(dataSource),
                new RuntimeSessionRecord(new RuntimeSession(session.sessionId(), id, "bootstrap", scope),
                        runtime.getBindingId(), runtime.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
    }

    private RuntimeSessionRecord ready(RuntimeSessionRecord session) {
        return new JdbcRuntimeSessionRepository(dataSource).compareAndSet(session,
                session.withState(RuntimeSessionRecord.State.READY, Instant.now()));
    }

    private SessionRecord neighbor(SessionRecord session) {
        var created = sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(session.tenantId()).actorId("actor").idempotencyKey(UUID.randomUUID().toString())
                .requestDigest("sha256:" + "b".repeat(64)).agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", ".")).build());
        return sessions.requireSession(session.tenantId(), created.sessionId());
    }

    private static String digest(String text) throws Exception {
        return "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8)));
    }

    // Every refusal this helper names is the structural, terminal verdict:
    // a retryable workspace_unavailable at any of these call sites is a
    // silently re-classified acquire path, and this is where it goes red.
    private static void assertUnavailable(Runnable operation) {
        assertThatThrownBy(operation::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(error.isRetryable()).isFalse();
                });
    }

    private static void assertBusy(Runnable operation) {
        assertThatThrownBy(operation::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_busy"));
    }
}
