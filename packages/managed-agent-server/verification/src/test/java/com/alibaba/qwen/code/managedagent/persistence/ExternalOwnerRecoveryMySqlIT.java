package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ExternalReattachResult;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeOwnerLossDeclaration;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalOwnerLossDeclarer.ClearedBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Real MySQL 8.4 strict-mode integration test verifying zero-DDL private
 * external workspace isolation, concurrent owner-confirmed loss declaration
 * ({@link RuntimeOwnerLossDeclaration}), atomic fencing against active/UNKNOWN
 * executions, and {@code ma_operation} idempotent replay under concurrency.
 */
@EnabledIfSystemProperty(named = "mysql.url", matches = "jdbc:mysql://.*")
class ExternalOwnerRecoveryMySqlIT {
    @Test
    void verifiesPrivateExternalIsolationConcurrentOwnerRecoveryAndAtomicFenceOnRealMySql()
            throws Exception {
        try (IsolatedManagedSchemaMySqlTestDatabase db =
                new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(db.source());
            JdbcTemplate jdbc = new JdbcTemplate(db.source());
            DataSourceTransactionManager txManager = new DataSourceTransactionManager(db.source());

            String keyBase64 = Base64.getEncoder().encodeToString(
                    "0123456789abcdef0123456789abcdef".getBytes(StandardCharsets.UTF_8));
            AesGcmSecretProtector protector = AesGcmSecretProtector.fromBase64(
                    "mysql-ext-key", keyBase64, Map.of());

            ExternalStorageRegistrationStore registrations =
                    new ExternalStorageRegistrationStore(jdbc, txManager);
            ExternalWorkspaceMaterializationStore materializations =
                    new ExternalWorkspaceMaterializationStore(jdbc, txManager);
            JdbcManagedWorkspaceRegistry workspaces =
                    new JdbcManagedWorkspaceRegistry(jdbc);
            JdbcExternalOwnerRecoveryRepository recoveryRepo =
                    new JdbcExternalOwnerRecoveryRepository(jdbc, registrations, txManager);
            JdbcRuntimeBindingRepository bindings =
                    new JdbcRuntimeBindingRepository(db.source(), protector);
            JdbcRuntimeSessionRepository sessions =
                    new JdbcRuntimeSessionRepository(db.source());
            JdbcToolExecutionRepository executions =
                    new JdbcToolExecutionRepository(db.source());

            RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
            when(provisioner.recoverResources(any()))
                    .thenReturn(CompletableFuture.completedFuture(null));

            String tenant = UUID.randomUUID().toString();
            String wsId = "ws-mysql-" + UUID.randomUUID().toString().substring(0, 8);
            ExternalStorageRegistration reg = new ExternalStorageRegistration(
                    new ExternalStorageIdentity("worker-gateway", "pk-" + wsId, 1L),
                    new StorageAlias(wsId, "/personal/" + wsId, "/personal/" + wsId,
                            "session", "alice", Boolean.TRUE));
            registrations.registerExternalStorage(tenant, "idem-mysql-reg-" + wsId, reg);

            // Cross-actor materialize fails closed on MySQL.
            assertThatThrownBy(() -> materializations.materialize(
                    tenant, wsId, "Alice MySQL", "bob", "idem-mysql-bob", List.of()))
                    .isInstanceOf(RuntimeBrokerException.class)
                    .satisfies(ex -> assertThat(((RuntimeBrokerException) ex).getStatusCode()).isEqualTo(409));

            materializations.materialize(
                    tenant, wsId, "Alice MySQL", "alice", "idem-mysql-alice", List.of());

            // Out-of-band DB grant for bob is still hidden/blocked by ExternalPrivateWorkspaceGuard.
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, ?, ?, 'OWNER')",
                    tenant, wsId, "bob".getBytes(StandardCharsets.UTF_8));
            assertThat(workspaces.accessOf(tenant, "bob", wsId)).isEqualTo(WorkspaceAccess.NONE);
            assertThat(workspaces.findReadable(tenant, "bob", wsId)).isNull();
            assertThat(workspaces.accessOf(tenant, "alice", wsId)).isEqualTo(WorkspaceAccess.OWNER);
            assertThat(recoveryRepo.isOwnerSelfRecoveryEligible(tenant, "bob", wsId)).isFalse();
            assertThat(recoveryRepo.isOwnerSelfRecoveryEligible(tenant, "alice", wsId)).isTrue();

            // 1. Atomic fence on READY binding with UNKNOWN execution under real MySQL 8.4.
            String sessionFence = "sess-fence-" + UUID.randomUUID().toString().substring(0, 8);
            RuntimeBindingRecord readyFence = createReadyBinding(bindings, tenant, sessionFence, wsId);
            String unkDigest = "sha256:" + "b".repeat(64);
            String rtSessionId = "rt-sess-" + wsId;
            String execId = "exec-mysql-unk-" + UUID.randomUUID().toString().substring(0, 8);
            executions.findOrCreate(new ToolExecutionRecord(
                    execId,
                    "idem-mysql-unk-" + UUID.randomUUID().toString().substring(0, 8),
                    readyFence.getBindingId(), readyFence.getGeneration(),
                    sessionFence, rtSessionId, "turn-1", "call-mysql-1",
                    unkDigest,
                    Map.of("sessionId", rtSessionId, "promptId", "turn-1",
                            "callId", "call-mysql-1", "argsDigest", unkDigest),
                    ToolExecutionRecord.State.PREPARED,
                    null, null, 0L, false, null, null, 0L, 0L, null));
            jdbc.update("UPDATE ma_tool_execution SET execution_state = 'UNKNOWN'"
                    + " WHERE execution_call_id = ?", execId);

            RuntimeOwnerLossDeclaration declarer = new RuntimeOwnerLossDeclaration(
                    bindings, sessions, executions, provisioner,
                    recoveryRepo::releaseExternalHolders,
                    "broker-mysql-1", Duration.ofSeconds(30), Clock.systemUTC());
            assertThatThrownBy(() -> declarer.declareOwnerConfirmedLoss(
                    tenant, sessionFence, wsId, wsId, "op-fence-1"))
                    .isInstanceOf(RuntimeBrokerException.class)
                    .satisfies(ex -> {
                        RuntimeBrokerException rbe = (RuntimeBrokerException) ex;
                        assertThat(rbe.getStatusCode()).isEqualTo(409);
                        assertThat(rbe.getCode()).isEqualTo("external_owner_recovery_active_execution");
                    });
            RuntimeBindingRecord afterFence = bindings.findById(readyFence.getBindingId());
            assertThat(afterFence.getState()).isEqualTo(RuntimeBindingRecord.State.RECOVERY_BLOCKED);
            assertThat(afterFence.getLossEvidence()).isNull();

            // Settle the UNKNOWN execution, clear the fenced binding via confirm-reattach,
            // and verify a fresh replacement binding can immediately be created on the same storage.
            ToolExecutionRecord unknownRow = executions.findByExecutionCallId(execId);
            executions.resolveUnknown(unknownRow, Map.of("executionStatus", "cancelled"), Instant.now());
            List<ClearedBinding> clearedFence = declarer.declareOwnerConfirmedLoss(
                    tenant, sessionFence, wsId, wsId, "op-fence-clear-1");
            assertThat(clearedFence).hasSize(1);
            assertThat(bindings.findById(readyFence.getBindingId()).getState())
                    .isEqualTo(RuntimeBindingRecord.State.RELEASED);

            // A stop that lost its Worker: refused while it makes progress, recovered afterwards.
            RuntimeBindingRecord draining = createReadyBinding(bindings, tenant, sessionFence, wsId);
            RuntimeBindingRecord stop = bindings.claimOperation(draining.getBindingId(), "close", Duration.ofSeconds(30));
            stop = bindings.compareAndSet(stop, stop.withDrainRequested(true, Instant.now())
                    .withState(RuntimeBindingRecord.State.DRAINING, stop.getLease(), Instant.now()));
            assertThat(declarer.hasStalledExternalBinding(tenant, sessionFence, wsId, wsId)).isFalse();
            assertThatThrownBy(() -> declarer.declareOwnerConfirmedLoss(tenant, sessionFence, wsId, wsId, "op-stop-1"))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            busy -> assertThat(busy.getCode()).isEqualTo("runtime_broker_busy"));
            bindings.releaseOperation(draining.getBindingId(), "close", stop.getOperationGeneration());
            assertThat(declarer.hasStalledExternalBinding(tenant, sessionFence, wsId, wsId)).isTrue();
            assertThat(declarer.declareOwnerConfirmedLoss(tenant, sessionFence, wsId, wsId, "op-stop-2")).hasSize(1);
            assertThat(bindings.findById(draining.getBindingId()).getState())
                    .isEqualTo(RuntimeBindingRecord.State.RELEASED);

            // 2. 8-thread concurrent confirm-reattach on real MySQL 8.4 (same storage re-provisioned,
            //    with live ma_runtime_session + ma_storage_owner exclusive holder to exercise full cleanup):
            //    zero 500s, single binding transition, durable loss_evidence_json + ma_operation.
            String sessionConc = "sess-conc-" + UUID.randomUUID().toString().substring(0, 8);
            RuntimeBindingRecord readyConc = createReadyBinding(bindings, tenant, sessionConc, wsId);
            byte[] physicalId = jdbc.queryForObject(
                    "SELECT physical_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?",
                    (rs, idx) -> rs.getBytes("physical_id"), tenant, wsId);
            assertThat(physicalId).isNotNull();
            String concRtSessionId = "rts-conc-" + wsId;
            RuntimeSession rtSession = new RuntimeSession(
                    sessionConc, concRtSessionId, "bootstrap", readyConc.getRequest().getScope());
            RuntimeSessionRecord createdSession = sessions.findOrCreate(new RuntimeSessionRecord(
                    rtSession, readyConc.getBindingId(), readyConc.getGeneration(),
                    RuntimeSessionRecord.State.ACQUIRING, 0L, Instant.now()));
            sessions.compareAndSet(createdSession,
                    createdSession.withState(RuntimeSessionRecord.State.READY, Instant.now()));
            jdbc.update("UPDATE ma_storage_owner SET holder_id = ?, binding_id = ?,"
                    + " runtime_generation = ?, runtime_session_id = ? WHERE physical_id = ?",
                    ManagedSchemaKeys.identity("holder-" + readyConc.getBindingId()),
                    readyConc.getBindingId(), readyConc.getGeneration(), concRtSessionId, physicalId);
            jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = ?"
                    + " WHERE binding_id = ? AND runtime_generation = ?",
                    physicalId, readyConc.getBindingId(), readyConc.getGeneration());
            int threads = 8;
            ExecutorService pool = Executors.newFixedThreadPool(threads);
            CountDownLatch readyLatch = new CountDownLatch(threads);
            CountDownLatch startLatch = new CountDownLatch(1);
            String sharedIdemKey = "mysql-conc-idem-1";
            String sharedDigest = ManagedSchemaKeys.key(sessionConc, wsId, "rebooted");
            try {
                List<Future<ExternalReattachResult>> futures = new ArrayList<>();
                for (int i = 0; i < threads; i++) {
                    final int idx = i;
                    Callable<ExternalReattachResult> task = () -> {
                        readyLatch.countDown();
                        startLatch.await(5, TimeUnit.SECONDS);
                        RuntimeOwnerLossDeclaration threadDeclarer = new RuntimeOwnerLossDeclaration(
                                bindings, sessions, executions, provisioner,
                                recoveryRepo::releaseExternalHolders,
                                "broker-mysql-t" + idx, Duration.ofSeconds(30), Clock.systemUTC());
                        for (int attempt = 0; attempt < 20; attempt++) {
                            try {
                                var claim = recoveryRepo.claimOrLoad(
                                        tenant, sessionConc, wsId, wsId, "alice",
                                        sharedIdemKey, sharedDigest, "rebooted",
                                        () -> threadDeclarer.findTargets(tenant, sessionConc, wsId, wsId));
                                if (claim.isCompleted()) {
                                    return claim.replay();
                                }
                                try {
                                    List<ClearedBinding> cleared = threadDeclarer.declareOwnerConfirmedLoss(
                                            tenant, sessionConc, wsId, wsId,
                                            claim.operationId(), claim.targets());
                                    List<String> clearedIds = cleared.stream()
                                            .map(ClearedBinding::bindingId).toList();
                                    List<String> evidenceIds = cleared.stream()
                                            .map(ClearedBinding::evidenceId)
                                            .filter(id -> id != null).toList();
                                    String state = clearedIds.isEmpty() ? "already_clear" : "reattached";
                                    return recoveryRepo.complete(
                                            tenant, sessionConc, wsId, wsId, "alice",
                                            claim.operationId(), sharedIdemKey, sharedDigest,
                                            claim.claimOwner(), claim.claimGeneration(),
                                            "rebooted", claim.targets(),
                                            clearedIds, evidenceIds, state);
                                } catch (RuntimeException error) {
                                    recoveryRepo.releaseClaim(tenant, sessionConc, wsId,
                                            claim.operationId(), claim.claimOwner(),
                                            claim.claimGeneration());
                                    throw error;
                                }
                            } catch (RuntimeBrokerException busy) {
                                if (!busy.isRetryable()) {
                                    throw busy;
                                }
                                Thread.sleep(25L);
                            }
                        }
                        throw new IllegalStateException("Exhausted retry attempts under concurrency");
                    };
                    futures.add(pool.submit(task));
                }
                assertThat(readyLatch.await(5, TimeUnit.SECONDS)).isTrue();
                startLatch.countDown();
                List<ExternalReattachResult> results = new ArrayList<>();
                for (Future<ExternalReattachResult> future : futures) {
                    results.add(future.get(20, TimeUnit.SECONDS));
                }
                assertThat(results).hasSize(threads);
                assertThat(results.stream().map(ExternalReattachResult::operationId).distinct())
                        .hasSize(1);
                assertThat(results.stream().filter(r -> !r.replayed()).count()).isEqualTo(1L);
                assertThat(results).allSatisfy(r -> assertThat(r.clearedBindingIds())
                        .containsExactly(readyConc.getBindingId()));
            } finally {
                pool.shutdownNow();
            }

            // Delayed same-key retry after a brand-new READY binding is provisioned must replay
            // and leave the new READY binding untouched under real MySQL 8.4 READ-COMMITTED.
            RuntimeBindingRecord nextGenReady = createReadyBinding(bindings, tenant, sessionConc, wsId);
            var lateClaim = recoveryRepo.claimOrLoad(
                    tenant, sessionConc, wsId, wsId, "alice", sharedIdemKey, sharedDigest,
                    "rebooted", () -> {
                        throw new AssertionError("completed replay must not scan active bindings");
                    });
            assertThat(lateClaim.isCompleted()).isTrue();
            assertThat(lateClaim.replay().replayed()).isTrue();
            assertThat(lateClaim.replay().clearedBindingIds()).containsExactly(readyConc.getBindingId());
            assertThat(bindings.findById(nextGenReady.getBindingId()).getState())
                    .isEqualTo(RuntimeBindingRecord.State.READY);

            RuntimeBindingRecord finalBinding = bindings.findById(readyConc.getBindingId());
            assertThat(finalBinding.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
            assertThat(finalBinding.getLossEvidence()).isNotNull();
            assertThat(finalBinding.getLossEvidence().source()).isEqualTo("owner-confirmed-reattach");
            assertThat(finalBinding.hasStoppedWriters()).isTrue();

            Integer slotActiveCount = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_runtime_slot WHERE active_binding_id = ?",
                    Integer.class, readyConc.getBindingId());
            assertThat(slotActiveCount).isEqualTo(0);

            Integer holderRows = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_runtime_session WHERE binding_id = ?"
                            + " AND execution_storage_id IS NOT NULL",
                    Integer.class, readyConc.getBindingId());
            assertThat(holderRows).isEqualTo(0);
            Map<String, Object> ownerAfter = jdbc.queryForMap(
                    "SELECT holder_id, binding_id, runtime_generation, runtime_session_id"
                            + " FROM ma_storage_owner WHERE physical_id = ?",
                    (Object) physicalId);
            assertThat(ownerAfter.get("holder_id")).isNull();
            assertThat(ownerAfter.get("binding_id")).isNull();
            assertThat(ownerAfter.get("runtime_generation")).isNull();
            assertThat(ownerAfter.get("runtime_session_id")).isNull();
            assertThat(sessions.countActiveByBinding(readyConc.getBindingId(), readyConc.getGeneration()))
                    .isEqualTo(0L);

            Integer opRows = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_operation WHERE session_id = ?"
                            + " AND operation_kind = 'WORKSPACE_RECOVERY'"
                            + " AND target_kind = 'EXTERNAL_OWNER_REATTACH' AND state = 'COMPLETED'",
                    Integer.class, sessionConc);
            assertThat(opRows).isEqualTo(1);
        }
    }

    private static RuntimeBindingRecord createReadyBinding(JdbcRuntimeBindingRepository bindings,
            String tenant, String sessionId, String wsId) {
        RuntimeScope scope = new RuntimeScope(
                tenant, wsId, "1", "/personal/" + wsId,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, sessionId, RuntimeProviderKinds.EXTERNAL_WORKSPACE, wsId);
        RuntimeBindingRecord created = bindings.findOrCreate(request);
        RuntimeBindingRecord claimed = bindings.claimOperation(
                created.getBindingId(), "test-owner", Duration.ofSeconds(30));
        assertThat(claimed).isNotNull();
        RuntimeProvisionSeed seed = claimed.getProvisionSeed();
        RuntimeResourceHandle handle = new RuntimeResourceHandle(
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, 1, Map.of("handleId", "ext-handle-" + sessionId));
        RuntimeLease lease = new RuntimeLease(
                seed.getProvisionalRuntimeId(),
                URI.create("http://127.0.0.1:19443"),
                seed.getToken(),
                seed.getLeaseId(),
                seed.getEpoch());
        Instant now = Instant.now();
        RuntimeBindingRecord ready = bindings.compareAndSet(
                claimed, claimed.withAttestation(lease, handle, now, now));
        assertThat(ready).isNotNull();
        bindings.releaseOperation(ready.getBindingId(), "test-owner", ready.getOperationGeneration());
        return ready;
    }
}
