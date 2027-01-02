package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeProvisioner;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeBrokerTestAccess;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Supplier;

import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.*;

public class RuntimeHarnessDrainTest {
    private final javax.sql.DataSource source;
    private final RuntimeBindingRepository bindings;
    private final RuntimeSessionRepository sessions;
    private final ToolExecutionRepository executions;
    private final RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
            WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
    private final RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, "harness", "local-process", "storage");
    private final RuntimeScope sharedScope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
            WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
    private final RuntimeProvisionRequest shared = new RuntimeProvisionRequest(sharedScope, null, "local-process", "storage");
    private final Provider provisioner = new Provider();
    private final Transport transport = new Transport();

    public RuntimeHarnessDrainTest() {
        this.source = createSource();
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        sessions = new JdbcRuntimeSessionRepository(source);
        executions = new JdbcToolExecutionRepository(source);
    }

    javax.sql.DataSource createSource() {
        return source();
    }

    private JdbcTemplate activeWorkspaceSession() {
        var jdbc = new JdbcTemplate(source);
        jdbc.update("""
                INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,
                    display_name, config_ref, policy_ref, state)
                VALUES ('tenant', 'workspace', 1, 'storage', 'Workspace', 'config', 'policy', 'ACTIVE')
                """);
        jdbc.update("""
                INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified,
                    workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,
                    context_revision, workspace_config_ref, workspace_policy_ref)
                VALUES ('tenant', 'harness', 'qwen-code', 1, 1, 'workspace', 1, 'storage', '.', 'context', 1, 'config', 'policy')
                """);
        return jdbc;
    }

    @Test
    void teamIdleReleaseUsesTheAdministratorForPreviewAndCommit() throws Exception {
        var jdbc = activeWorkspaceSession();
        var team = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]),
                null, () -> UUID.randomUUID().toString(), "team-admin");
        var first = ready(team);
        var id = first.getBindingId();
        long generation = first.getGeneration();
        provisioner.registered = true;
        provisioner.stop = CompletableFuture.completedFuture(receipt(first));
        try (var service = restoredService(team, Duration.ofSeconds(30))) {
            jdbc.update("UPDATE ma_session SET owner_only=1, owner_actor_key='member'");
            assertFalse(service.isIdleBinding("tenant", id, generation));
            assertFalse(service.releaseIdleBinding("tenant", id, generation).toCompletableFuture().get());
            jdbc.update("UPDATE ma_session SET owner_actor_key='team-admin'");
            assertTrue(service.isIdleBinding("tenant", id, generation));
            assertTrue(service.releaseIdleBinding("tenant", id, generation).toCompletableFuture().get(5, TimeUnit.SECONDS));
            assertEquals(RuntimeBindingRecord.State.RELEASED, team.findById(id).getState());
        }
    }

    @Test
    void idleReleaseFencesAdmissionWithoutClosingTheWorkspaceOrHarness() throws Exception {
        var jdbc = activeWorkspaceSession();
        var first = ready();
        var id = first.getBindingId();
        long generation = first.getGeneration();
        provisioner.stop = new CompletableFuture<>();
        transport.allowAcquire = true;
        try (var service = warmingService()) {
            assertFalse(service.isIdleBinding("tenant", id, generation));
            provisioner.registered = true;
            service.acquire("harness", "first", "bootstrap").toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertFalse(service.releaseIdleBinding("tenant", id, generation).toCompletableFuture().get());
            assertTrue(service.release("harness", "first").toCompletableFuture().get(5, TimeUnit.SECONDS));
            assertFalse(service.isIdleBinding("other", id, generation));
            assertFalse(service.isIdleBinding("tenant", id, generation + 1));
            jdbc.update("UPDATE ma_session SET owner_only=1, owner_actor_key='other'");
            assertFalse(service.releaseIdleBinding("tenant", id, generation).toCompletableFuture().get());
            String actor = new ClassPathResource("managed-local/actor-id.txt").getContentAsString(StandardCharsets.UTF_8).strip();
            jdbc.update("UPDATE ma_session SET owner_actor_key=?", actor);
            assertTrue(service.isIdleBinding("tenant", id, generation));
            var release = service.releaseIdleBinding("tenant", id, generation).toCompletableFuture();
            await().atMost(Duration.ofSeconds(5)).until(() -> bindings.findById(id).isDrainRequested());
            assertThrows(RuntimeBrokerException.class, () -> bindings.admitSession(sessions, candidate(first, "late")));
            provisioner.stop.complete(receipt(first));
            assertTrue(release.get(5, TimeUnit.SECONDS));
            assertEquals(1, provisioner.stops);
            assertEquals(RuntimeBindingRecord.State.RELEASED, bindings.findById(id).getState());
            assertNotNull(bindings.findById(id).getDrainReceipt());
            assertFalse(bindings.isHarnessDraining("tenant", "harness"));
            assertEquals("ACTIVE", jdbc.queryForObject("SELECT state FROM ma_workspace", String.class));
            assertEquals("ACTIVE", jdbc.queryForObject("SELECT status FROM ma_session", String.class));
            provisioner.resource = CompletableFuture.completedFuture(handle());
            provisioner.allowReprovision = true;
            var next = service.acquire("harness", "next", "bootstrap").toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(1, provisioner.provisions);
            assertTrue(next.getRuntimeGeneration() > generation);
            assertNotEquals(id, next.getBindingId());
            assertFalse(service.releaseIdleBinding("tenant", id, generation).toCompletableFuture().get());
        }
    }

    @Test
    void idleReleaseAcceptsRegisteredPidWithoutProcessLocalOwnership() throws Exception {
        activeWorkspaceSession();
        var first = ready();
        var id = first.getBindingId();
        try (var service = service()) {
            provisioner.registered = true;
            provisioner.usable = false;
            assertFalse(provisioner.isUsable(first.getLease()));
            assertNotNull(provisioner.registeredLocalPid(first.getProvisionSeed().getProvisionRequestId(),
                    first.getResourceHandle().toJson()));
            assertTrue(service.isIdleBinding("tenant", id, first.getGeneration()));
            assertTrue(service.releaseIdleBinding("tenant", id, first.getGeneration()).toCompletableFuture()
                    .get(5, TimeUnit.SECONDS));
            assertEquals(1, provisioner.stops);
            assertEquals(RuntimeBindingRecord.State.RELEASED, bindings.findById(id).getState());
        }
    }

    @Test
    void idleDrainRechecksTurnsAndExecutionHoldsAfterClaim() {
        var jdbc = activeWorkspaceSession();
        var first = ready();
        var id = first.getBindingId();
        try (var service = service()) {
            provisioner.registered = true;
            assertTrue(service.isIdleBinding("tenant", id, first.getGeneration()));
            var claim = bindings.claimOperation(id, "release", Duration.ofSeconds(30));
            var draining = claim.withDrainRequested(true, Instant.now())
                    .withState(RuntimeBindingRecord.State.DRAINING, claim.getLease(), Instant.now());
            jdbc.update("""
                    INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,
                        status, gmt_create, gmt_modified) VALUES ('tenant','harness','turn','prompt','[]','digest','ACCEPTED',1,1)
                    """);
            assertNull(bindings.beginIdleDrain(claim, draining));
            jdbc.update("UPDATE ma_turn SET status = 'COMPLETED'");
            assertTrue(bindings.isIdleBinding(claim));
            jdbc.update("""
                    INSERT INTO ma_tool_execution (execution_call_id, idempotency_key, binding_id, runtime_generation,
                        harness_session_id, runtime_session_id, turn_id, tool_call_id, request_digest, reference_json,
                        execution_state, last_sequence, is_cancel_requested, dispatch_generation, record_version)
                    VALUES ('terminal-attach:test:process','hold',?,?,'harness','terminal','turn','tool','digest','{}',
                        'EXECUTING',0,0,1,1)
                    """, id, first.getGeneration());
            assertNull(bindings.beginIdleDrain(claim, draining));
            assertEquals(RuntimeBindingRecord.State.READY, bindings.findById(id).getState());
            assertEquals(0, provisioner.stops);
            var sharedBinding = ready(bindings, shared);
            assertFalse(service.isIdleBinding("tenant", sharedBinding.getBindingId(), sharedBinding.getGeneration()));
        }
    }

    @Test
    void lifecycleUpsertsAdvanceModificationTimeOnlyWhenValuesChange() throws Exception {
        RuntimeBrokerTestAccess.transaction(source, connection -> {
            RuntimeAdmissionFences.beginHarnessLifecycle(connection, "tenant", "harness", "first");
            return null;
        });
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            try (var row = statement.executeQuery("SELECT gmt_create, gmt_modified FROM ma_session_head")) {
                assertTrue(row.next());
                assertTrue(row.getLong(1) > 0);
                assertTrue(row.getLong(2) > 0);
            }
            statement.executeUpdate("UPDATE ma_session_head SET gmt_modified = 1");
            RuntimeBrokerTestAccess.transaction(source, transaction -> {
                RuntimeAdmissionFences.beginHarnessLifecycle(transaction, "tenant", "harness", "first");
                return null;
            });
            try (var row = statement.executeQuery("SELECT gmt_modified FROM ma_session_head")) {
                assertTrue(row.next());
                assertEquals(1, row.getLong(1));
            }
            RuntimeBrokerTestAccess.transaction(source, transaction -> {
                RuntimeAdmissionFences.beginHarnessLifecycle(transaction, "tenant", "harness", "second");
                return null;
            });
            try (var row = statement.executeQuery("SELECT gmt_modified FROM ma_session_head")) {
                assertTrue(row.next());
                assertTrue(row.getLong(1) > 1);
            }
            statement.executeUpdate("UPDATE ma_session_head SET gmt_modified = 1");
            bindings.requestHarnessDrain("tenant", "harness");
            try (var row = statement.executeQuery("SELECT gmt_modified FROM ma_session_head")) {
                assertTrue(row.next());
                assertTrue(row.getLong(1) > 1);
            }
            statement.executeUpdate("UPDATE ma_session_head SET gmt_modified = 1");
            bindings.requestHarnessDrain("tenant", "harness");
            try (var row = statement.executeQuery("SELECT gmt_modified FROM ma_session_head")) {
                assertTrue(row.next());
                assertEquals(1, row.getLong(1));
            }
        }
    }

    @Test
    void storageFenceUpsertPreservesCreationTimeAndRejectedOrRepeatedModificationTime() throws Exception {
        bindings.requestStorageFence("tenant", "storage", "migration");
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            long created;
            try (var row = statement.executeQuery("SELECT gmt_create, gmt_modified FROM ma_storage")) {
                assertTrue(row.next());
                created = row.getLong(1);
                assertTrue(created > 0);
                assertTrue(row.getLong(2) > 0);
            }
            statement.executeUpdate("UPDATE ma_storage SET fence_operation_id = NULL, gmt_modified = 1");
            bindings.requestStorageFence("tenant", "storage", "migration");
            try (var row = statement.executeQuery("SELECT gmt_create, gmt_modified FROM ma_storage")) {
                assertTrue(row.next());
                assertEquals(created, row.getLong(1));
                assertTrue(row.getLong(2) > 1);
            }
            statement.executeUpdate("UPDATE ma_storage SET gmt_modified = 1");
            bindings.requestStorageFence("tenant", "storage", "migration");
            assertThrows(RuntimeBrokerException.class,
                    () -> bindings.requestStorageFence("tenant", "storage", "conflict"));
            try (var row = statement.executeQuery("SELECT gmt_modified FROM ma_storage")) {
                assertTrue(row.next());
                assertEquals(1, row.getLong(1));
            }
        }
    }

    @Test
    void storageFenceBlocksLateSessionAdmissionAfterBindingReady() {
        RuntimeBindingRepository registry = bindings;
        RuntimeSessionRepository sessionRepository = sessions;
        var binding = ready(registry);
        var original = candidate(binding, "original");
        registry.admitSession(sessionRepository, original);
        registry.requestStorageFence("tenant", "storage", "migration");

        var failure = assertThrows(RuntimeBrokerException.class,
                () -> registry.admitSession(sessionRepository, candidate(binding, "late")));
        assertEquals(409, failure.getStatusCode());
        assertEquals("workspace_migrating", failure.getCode());
        assertFalse(failure.isRetryable());
        assertNull(sessionRepository.findById(scope, "late"));
        var retained = sessionRepository.findById(scope, "original");
        assertTrue(RuntimeBrokerTestAccess.sameIdentity(original, retained));
        assertEquals(RuntimeSessionRecord.State.ACQUIRING, retained.getState());
        assertEquals(1, sessionRepository.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
        assertEquals(RuntimeBindingRecord.State.READY, registry.findById(binding.getBindingId()).getState());
        assertEquals(binding.getGeneration(), registry.findById(binding.getBindingId()).getGeneration());
        assertTrue(registry.isStorageFenced("tenant", "storage", "migration"));
        assertFalse(registry.isHarnessDraining("tenant", "harness"));
    }

    @Test
    void fenceSurvivesRestartAndBlocksLateWarmAndAdmissions() throws Exception {
        var binding = ready();
        bindings.requestHarnessDrain("tenant", "harness");
        var restored = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        assertTrue(restored.isHarnessDraining("tenant", "harness"));
        assertFalse(restored.isHarnessDraining("Tenant", "harness"));
        assertThrows(RuntimeBrokerException.class, () -> restored.findOrCreate(request));
        var candidate = candidate(binding, "late");
        assertThrows(RuntimeBrokerException.class, () -> restored.admitSession(sessions, candidate));
        var resolved = new CompletableFuture<RuntimeScope>();
        try (var service = new RuntimeBrokerService(ignored -> resolved, provisioner, transport,
                bindings, sessions, executions, "late-warmer", Duration.ofSeconds(2), Duration.ofSeconds(2))) {
            var late = service.warm("harness").toCompletableFuture();
            resolved.complete(scope);
            var rejected = assertThrows(Exception.class, late::get);
            assertEquals("runtime_admission_closed", ((RuntimeBrokerException) rejected.getCause()).getCode());
        }
        assertEquals(0, provisioner.stops);
        assertEquals(0, provisioner.observations);
        assertEquals(1, restored.findByHarnessSession("tenant", "harness", null, 50).size());
    }

    @Test
    void releasesAllOriginalSessionsWithoutScopeResolutionAndPersistsStop() throws Exception {
        var binding = ready();
        for (String id : java.util.List.of("one", "two")) {
            bindings.admitSession(sessions, candidate(binding, id));
        }
        var stopped = new CompletableFuture<RuntimeDrainReceipt>();
        provisioner.stop = stopped;
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var close = service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            assertFalse(close.isDone());
            assertEquals(0, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertEquals(RuntimeBindingRecord.State.DRAINING, bindings.findById(binding.getBindingId()).getState());
            stopped.complete(receipt(binding));
            close.get();
            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertNotNull(retired.getDrainReceipt());
            assertNull(retired.getLossEvidence());
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(1, provisioner.stops);
            assertEquals(2, transport.releases);
        }
    }

    @Test
    void noRuntimeCloseDoesNotProvisionAnything() throws Exception {
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(0, provisioner.stops);
            assertEquals(0, transport.releases);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"READY", "ACQUIRING", "RELEASING"})
    void restartedBrokerReleasesOriginalLiveSessionDuringDrain(String state) throws Exception {
        var binding = ready();
        var saved = bindings.admitSession(sessions, candidate(binding, "original"));
        assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.valueOf(state), Instant.now())));
        try (var service = restoredService(bindings, Duration.ofSeconds(2))) {
            service.requestHarnessDrain("tenant", "harness");
            assertTrue(service.release("harness", "original").toCompletableFuture().get());
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "original").getState());
            assertEquals(1, provisioner.observations);
            assertEquals(1, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, transport.attestations);
            assertEquals(0, provisioner.provisions);
            assertEquals(0, provisioner.stops);
            assertTrue(RuntimeBrokerTestAccess.sameIdentity(binding, bindings.findById(binding.getBindingId())));
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void failedAdoptedReleaseReobservesTheOriginalWorkerWithoutRestart(boolean detach) throws Exception {
        var binding = ready();
        var saved = bindings.admitSession(sessions, candidate(binding, "original"));
        assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        transport.loseReleaseReply = true;
        try (var service = restoredService(bindings, Duration.ofSeconds(2))) {
            service.requestHarnessDrain("tenant", "harness");
            var first = detach ? service.release("harness", "original").toCompletableFuture()
                    : service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            var failure = assertThrows(ExecutionException.class, () -> first.get(5, TimeUnit.SECONDS));
            assertEquals("runtime_session_release_failed", assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertEquals(RuntimeSessionRecord.State.RELEASING, sessions.findById(scope, "original").getState());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(1, provisioner.observations);
            assertEquals(1, transport.releases);
            assertEquals(0, provisioner.stops);

            provisioner.usable = false;
            provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                    evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
            provisioner.stop = new CompletableFuture<>();
            var retry = detach ? service.release("harness", "original").toCompletableFuture()
                    : service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            assertFalse(retry.isDone());
            assertEquals(RuntimeSessionRecord.State.RELEASING, sessions.findById(scope, "original").getState());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(detach ? 3 : 2, provisioner.observations);
            assertEquals(1, provisioner.stops);
            assertEquals(1, transport.releases);
            provisioner.stop.complete(receipt(binding));
            retry.get(5, TimeUnit.SECONDS);

            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertTrue(retired.getDrainReceipt().matches(retired));
            assertEquals(binding.getGeneration(), retired.getGeneration());
            assertEquals(binding.getProvisionSeed(), retired.getProvisionSeed());
            assertEquals(binding.getResourceHandle(), retired.getResourceHandle());
            assertEquals(binding.getLease().getRuntimeInstanceId(), retired.getLease().getRuntimeInstanceId());
            assertEquals(binding.getLease().getEndpoint(), retired.getLease().getEndpoint());
            assertEquals(binding.getLease().getToken(), retired.getLease().getToken());
            assertEquals(binding.getLease().getLeaseId(), retired.getLease().getLeaseId());
            assertEquals(binding.getLease().getEpoch(), retired.getLease().getEpoch());
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "original").getState());
            assertEquals(0, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertTrue(service.release("harness", "original").toCompletableFuture().get());
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(1, provisioner.stops);
            assertEquals(1, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, transport.attestations);
            assertEquals(0, provisioner.provisions);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"handle", "runtime", "lease", "epoch", "endpoint", "unfenced"})
    void restoredLiveReleaseRequiresTheOriginalIdentityAndDrainFence(String mismatch) throws Exception {
        var binding = ready();
        var saved = bindings.admitSession(sessions, candidate(binding, "original"));
        assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        var lease = binding.getLease();
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.ready(
                "handle".equals(mismatch) ? new RuntimeResourceHandle("local-process", 2, java.util.Map.of("resource", "other")) : binding.getResourceHandle(),
                "endpoint".equals(mismatch) ? URI.create("http://127.0.0.1:9998") : lease.getEndpoint(),
                "runtime".equals(mismatch) ? "other-runtime" : lease.getRuntimeInstanceId(),
                "lease".equals(mismatch) ? "other-lease" : lease.getLeaseId(),
                "epoch".equals(mismatch) ? lease.getEpoch() + 1 : lease.getEpoch()));
        try (var service = restoredService(bindings, Duration.ofSeconds(2))) {
            if (!"unfenced".equals(mismatch)) {
                service.requestHarnessDrain("tenant", "harness");
            }
            assertThrows(ExecutionException.class, () -> service.release("harness", "original").toCompletableFuture().get());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(scope, "original").getState());
            assertEquals(0, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, provisioner.stops);
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"READY", "ACQUIRING", "RELEASING"})
    void absentOriginalWorkerReleasesSavedSessionsOnlyAfterStopProof(String state) throws Exception {
        var binding = ready();
        for (String id : java.util.List.of("one", "two")) {
            var saved = bindings.admitSession(sessions, candidate(binding, id));
            assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.valueOf(state), Instant.now())));
        }
        provisioner.usable = false;
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        provisioner.stop = new CompletableFuture<>();
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var close = service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            assertFalse(close.isDone());
            assertEquals(2, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(1, provisioner.stops);
            assertEquals(0, transport.releases);
            provisioner.stop.complete(receipt(binding));
            close.get(5, TimeUnit.SECONDS);
            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertTrue(retired.getDrainReceipt().matches(retired));
            assertEquals(binding.getGeneration(), retired.getGeneration());
            assertEquals(binding.getResourceHandle(), retired.getResourceHandle());
            assertEquals(0, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertEquals(1, provisioner.observations);
            assertEquals(0, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, provisioner.provisions);
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(1, provisioner.stops);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"READY", "ACQUIRING", "RELEASING"})
    void restoredHookDetachDrainsTheAbsentOriginalWorkerBeforeReleasingSessions(String state) throws Exception {
        var binding = ready();
        for (String id : java.util.List.of("original", "earlier-owner")) {
            var saved = bindings.admitSession(sessions, candidate(binding, id));
            assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.valueOf(state), Instant.now())));
        }
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        provisioner.stop = new CompletableFuture<>();
        try (var service = restoredService(bindings, Duration.ofSeconds(2))) {
            service.requestHarnessDrain("tenant", "harness");
            var release = service.release("harness", "original").toCompletableFuture();
            assertFalse(release.isDone());
            assertEquals(2, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            provisioner.stop.complete(receipt(binding));
            assertTrue(release.get(5, TimeUnit.SECONDS));
            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertTrue(retired.getDrainReceipt().matches(retired));
            assertEquals(binding.getGeneration(), retired.getGeneration());
            assertEquals(binding.getResourceHandle(), retired.getResourceHandle());
            assertEquals(0, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertEquals(2, provisioner.observations);
            assertEquals(1, provisioner.stops);
            assertEquals(0, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, provisioner.provisions);
            assertTrue(service.release("harness", "earlier-owner").toCompletableFuture().get());
            assertEquals(1, provisioner.stops);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"missing", "handle", "lease", "unknown"})
    void missingOrForeignAbsenceEvidenceCannotStopTheOriginalWorker(String mismatch) throws Exception {
        var binding = ready();
        bindings.admitSession(sessions, candidate(binding, "original"));
        var loss = evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST);
        if ("handle".equals(mismatch) || "lease".equals(mismatch)) {
            loss = new RuntimeRecoveryEvidence(loss.evidenceId(), loss.fact(), loss.source(), loss.observedAt(), loss.hostDomain(),
                    loss.provisionRequestId(), loss.runtimeInstanceId(), loss.runtimeIncarnation(),
                    "lease".equals(mismatch) ? "other-lease" : loss.leaseId(), loss.epoch(),
                    "handle".equals(mismatch) ? new RuntimeResourceHandle("local-process", 2, java.util.Map.of("resource", "other")) : loss.resourceHandle());
        }
        provisioner.observation = CompletableFuture.completedFuture("missing".equals(mismatch) ? RuntimeObservation.notFound()
                : "unknown".equals(mismatch) ? RuntimeObservation.unknown(binding.getResourceHandle())
                        : RuntimeObservation.notFound(loss, null));
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(ExecutionException.class, () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals(1, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(0, provisioner.stops);
            assertEquals(0, transport.releases);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"rejected", "foreign"})
    void unconfirmedOriginalStopCannotReleaseTheSavedSession(String failure) throws Exception {
        var binding = ready();
        bindings.admitSession(sessions, candidate(binding, "original"));
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        provisioner.stop = "rejected".equals(failure)
                ? CompletableFuture.failedFuture(new RuntimeBrokerException(409, "workspace_close_identity_unverified", "Unknown original PID", false))
                : CompletableFuture.completedFuture(new RuntimeDrainReceipt("other-binding", binding.getGeneration(),
                        binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now()));
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(ExecutionException.class, () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals(1, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(0, transport.releases);
            assertEquals(1, provisioner.stops);
        }
    }

    @Test
    void stoppedSessionReleaseResumesFromThePersistedReceipt() throws Exception {
        var binding = ready();
        bindings.admitSession(sessions, candidate(binding, "original"));
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        var interrupted = (RuntimeBindingRepository) Proxy.newProxyInstance(RuntimeBindingRepository.class.getClassLoader(),
                new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, arguments) -> {
                    if (method.getName().equals("completeStoppedSessionRelease")) {
                        throw new IllegalStateException("Broker stopped after persisting the receipt");
                    }
                    try {
                        return method.invoke(bindings, arguments);
                    } catch (InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        try (var first = restoredService(interrupted, Duration.ofSeconds(2))) {
            first.requestHarnessDrain("tenant", "harness");
            assertThrows(ExecutionException.class, () -> first.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals(RuntimeSessionRecord.State.RELEASING, sessions.findById(scope, "original").getState());
            assertTrue(bindings.findById(binding.getBindingId()).getDrainReceipt().matches(binding));
        }
        try (var second = service()) {
            second.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "original").getState());
            assertEquals(RuntimeBindingRecord.State.RELEASED, bindings.findById(binding.getBindingId()).getState());
            assertEquals(1, provisioner.stops);
            assertEquals(1, provisioner.observations);
            assertEquals(0, transport.releases);
        }
    }

    @Test
    void expiredDrainCannotPersistALateReceiptOrReleaseTheOriginalSession() throws Exception {
        var binding = ready();
        bindings.admitSession(sessions, candidate(binding, "original"));
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        var late = new CompletableFuture<RuntimeDrainReceipt>();
        provisioner.stop = late;
        try (var first = service(Duration.ofMillis(600)); var second = service()) {
            first.requestHarnessDrain("tenant", "harness");
            var expired = first.drainHarnessSession("tenant", "harness").toCompletableFuture();
            assertThrows(ExecutionException.class, () -> expired.get(6, TimeUnit.SECONDS));
            provisioner.stop = new CompletableFuture<>();
            var resumed = second.drainHarnessSession("tenant", "harness").toCompletableFuture();
            late.complete(receipt(binding));
            assertFalse(resumed.isDone());
            assertEquals(1, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            provisioner.stop.complete(receipt(binding));
            resumed.get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "original").getState());
            assertEquals(0, transport.releases);
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @EnabledOnOs(OS.LINUX)
    @EnabledIfSystemProperty(named = "qwen.test.cgroup.root", matches = ".+")
    void cgroupRetirementProvesTheOriginalUnitBeforeClearingTheMember(boolean killWorkerFirst,
            @TempDir Path directory) throws Exception {
        Path delegated = newTestDelegation();
        try {
            Path workerPid = directory.resolve("worker");
            Path childPid = directory.resolve("child");
            var command = List.of("/bin/sh", "-c", """
                    printf '%s\\n' "$$" > "$1"
                    setsid /bin/sleep 120 </dev/null >/dev/null 2>&1 &
                    printf '%s\\n' "$!" > "$2"
                    exec node "$3"
                    """, "fixture", workerPid.toString(), childPid.toString(),
                    Path.of("src/test/resources/fake-attestation-worker.mjs").toAbsolutePath().toString());
            var host = LocalRuntimeStore.HostIdentity.linux();
            var http = new HttpRuntimeTransport();
            RuntimeBindingRecord original;
            try (var local = new LocalProcessRuntimeProvisioner(command, directory, http, ignored -> "storage",
                    new LocalRuntimeStore(directory, host, delegated));
                    var initial = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                            local, http, bindings, sessions, executions, "cgroup-initial",
                            Duration.ofSeconds(10), Duration.ofSeconds(10))) {
                original = initial.warm("harness").toCompletableFuture().get(10, TimeUnit.SECONDS);
            }
            assertTrue(RuntimeProviderKinds.isLocalProcessCgroup(original.getResourceHandle()));
            assertTrue(bindings.findRecoveryCandidates("local-process", null, 10).stream()
                    .anyMatch(candidate -> original.getBindingId().equals(candidate.getBindingId())));
            var unit = LinuxRuntimeCgroup.saved(original.getResourceHandle());
            Path leaf = delegated.resolve("qwen-runtime-" + unit.resourceId());
            ProcessHandle worker = ProcessHandle.of(Long.parseLong(Files.readString(workerPid).strip())).orElseThrow();
            ProcessHandle child = ProcessHandle.of(Long.parseLong(Files.readString(childPid).strip())).orElseThrow();
            String childStart = LocalRuntimeStore.startIdentity(child);
            assertNotNull(childStart);
            Path childStat = Path.of("/proc", Long.toString(child.pid()), "stat");
            await().atMost(Duration.ofSeconds(5)).until(() -> {
                String stat = Files.readString(childStat);
                return Long.toString(child.pid()).equals(stat.substring(stat.lastIndexOf(')') + 1).strip().split("\\s+")[3]);
            });
            assertTrue(unit.contains(worker.pid()));
            assertTrue(unit.contains(child.pid()));

            var jdbc = new JdbcTemplate(source);
            var ownership = new JdbcWorkspaceExecutionStore(jdbc, new DataSourceTransactionManager(source));
            String physical = "a".repeat(64);
            jdbc.update("INSERT INTO ma_storage (tenant_id,storage_id,physical_id,"
                            + "storage_kind,registration_state,registration_revision,registration_json)"
                            + " VALUES (?,?,?,'LOCAL','REGISTERED',1,'{}')",
                    "tenant", "storage", physical);
            jdbc.update("INSERT INTO ma_storage_owner (physical_id,storage_kind,mount_state) VALUES (?,'LOCAL','READY')", physical);
            var context = new ContextBinding("tenant", "workspace", 1, "storage", ".", "fixture", 1);
            bindings.admitSession(sessions, candidate(original, "original"));
            var member = sessions.findById(scope, "original");
            ownership.claim(context, member);
            assertTrue(ownership.hasHolder(original));
            assertEquals(1L, memberCount(jdbc, physical));
            String storageKeyQuery = "SELECT execution_storage_id FROM ma_runtime_session"
                    + " WHERE binding_id = ? AND runtime_generation = ?";
            assertEquals(physical, jdbc.queryForObject(storageKeyQuery, String.class,
                    original.getBindingId(), original.getGeneration()));

            if (killWorkerFirst) {
                assertTrue(worker.destroyForcibly());
                await().atMost(Duration.ofSeconds(5)).until(() -> !worker.isAlive());
            }
            assertFalse(unit.empty());
            assertFalse(LocalRuntimeStore.linuxProcessAbsent(childStat, childStart));

            Path sibling = Files.createDirectory(delegated.resolve("sibling"));
            var canary = new ProcessBuilder("/bin/sh", "-c",
                    "printf '%s\\n' \"$$\" > \"$1\"; exec /bin/sleep 120", "canary",
                    sibling.resolve("cgroup.procs").toString()).start();
            await().atMost(Duration.ofSeconds(5)).until(() ->
                    Files.readAllLines(sibling.resolve("cgroup.procs")).contains(Long.toString(canary.pid())));

            try (var restored = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory, http, null,
                    new LocalRuntimeStore(directory, host));
                    var broker = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                            new WorkspaceRuntimeProvisioner(restored, null, ownership, bindings),
                            new WorkspaceRuntimeTransport(http, ownership, bindings, sessions, ignored -> context),
                            bindings, sessions, executions, "cgroup-restored", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
                if (killWorkerFirst) {
                    var observed = restored.reconcile(request, original.getProvisionSeed(), original.getResourceHandle(),
                            original.getLease()).toCompletableFuture().get(5, TimeUnit.SECONDS);
                    assertEquals(RuntimeObservation.Outcome.NOT_FOUND, observed.getOutcome());
                    assertTrue(observed.getLossEvidence().matches(
                            original.getProvisionSeed(), original.getResourceHandle(), original.getLease()));
                    assertNull(observed.getStopEvidence());
                }
                RuntimeLifecycleAuthority authority = killWorkerFirst ? null : resourceClaim();
                if (authority == null) {
                    broker.requestHarnessDrain("tenant", "harness");
                }
                Supplier<CompletionStage<Void>> drain = () -> authority == null
                        ? broker.drainHarnessSession("tenant", "harness")
                        : broker.drainHarnessResources("tenant", "harness", authority, false);
                bindMount(sibling, leaf);
                try {
                    var rejected = assertThrows(ExecutionException.class,
                            () -> drain.get().toCompletableFuture().get(10, TimeUnit.SECONDS));
                    assertEquals("workspace_close_stop_unconfirmed",
                            assertInstanceOf(RuntimeBrokerException.class, rejected.getCause()).getCode());
                    assertNull(bindings.findById(original.getBindingId()).getDrainReceipt());
                    assertTrue(ownership.hasHolder(original));
                    assertEquals(1L, memberCount(jdbc, physical));
                    assertFalse(LocalRuntimeStore.linuxProcessAbsent(childStat, childStart));
                    assertTrue(canary.isAlive());
                } finally {
                    mountCommand("umount", leaf.toString());
                }
                // An empty child keeps the original leaf from being removed
                // even after the whole unit has stopped.
                Path emptyChild = Files.createDirectory(leaf.resolve("empty-child"));
                try {
                    drain.get().toCompletableFuture().get(10, TimeUnit.SECONDS);
                    assertTrue(unit.empty());
                    assertTrue(Files.isDirectory(leaf));
                } finally {
                    Files.deleteIfExists(emptyChild);
                }
                var retired = bindings.findById(original.getBindingId());
                assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
                assertTrue(retired.getDrainReceipt().matches(retired));
                assertEquals(original.getResourceHandle(), retired.getDrainReceipt().resourceHandle());
                assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "original").getState());
                assertFalse(ownership.hasHolder(original));
                assertEquals(0L, memberCount(jdbc, physical));
                assertNull(jdbc.queryForObject(storageKeyQuery, String.class,
                        original.getBindingId(), original.getGeneration()));
                assertTrue(LocalRuntimeStore.linuxProcessAbsent(childStat, childStart));
                assertTrue(canary.isAlive());

                assertTrue(restored.stopDrained(retired).toCompletableFuture()
                        .get(5, TimeUnit.SECONDS).matches(retired));
                assertFalse(Files.exists(leaf));

                Files.createDirectory(leaf);
                bindMount(sibling, leaf);
                try {
                    var replayed = restored.stopDrained(retired).toCompletableFuture().get(5, TimeUnit.SECONDS);
                    assertTrue(replayed.matches(retired));
                    assertTrue(Files.isDirectory(leaf));
                    assertTrue(canary.isAlive());
                } finally {
                    mountCommand("umount", leaf.toString());
                }
            }
        } finally {
            cleanupDelegation(delegated);
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @EnabledIfSystemProperty(named = "qwen.test.cgroup.root", matches = ".+")
    void liveHandbackWaitsForTheOriginalWorkerToBeTheOnlyCgroupMember(@TempDir Path directory) throws Exception {
        Path delegation = newTestDelegation();
        try {
            var http = new HttpRuntimeTransport();
            var command = List.of("node",
                    Path.of("src/test/resources/fake-attestation-worker.mjs").toAbsolutePath().toString());
            var store = new LocalRuntimeStore(directory, LocalRuntimeStore.HostIdentity.linux(), delegation);
            try (var local = new LocalProcessRuntimeProvisioner(command, directory, http, ignored -> "storage", store);
                    var broker = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                            local, http, bindings, sessions, executions, "handback",
                            Duration.ofSeconds(10), Duration.ofSeconds(10))) {
                var binding = broker.warm("harness").toCompletableFuture().get(10, TimeUnit.SECONDS);
                var unit = LinuxRuntimeCgroup.saved(binding.getResourceHandle());
                Path procs = delegation.resolve("qwen-runtime-" + unit.resourceId()).resolve("cgroup.procs");
                var original = Files.readAllLines(procs);
                assertEquals(1, original.size());
                var worker = ProcessHandle.of(Long.parseLong(original.getFirst())).orElseThrow();
                var writer = new ProcessBuilder("/bin/sleep", "30").start();
                try {
                    Files.writeString(procs, Long.toString(writer.pid()), StandardOpenOption.WRITE);
                    assertTrue(unit.contains(writer.pid()));
                    var refusal = assertThrows(ExecutionException.class,
                            () -> local.verifyConfinedHandback(binding).toCompletableFuture().get(5, TimeUnit.SECONDS));
                    assertEquals("workspace_writer_unproven",
                            assertInstanceOf(RuntimeBrokerException.class, refusal.getCause()).getCode());
                    assertTrue(worker.isAlive());
                    assertTrue(writer.isAlive());
                } finally {
                    writer.destroyForcibly();
                    assertTrue(writer.waitFor(5, TimeUnit.SECONDS));
                }
                await().atMost(Duration.ofSeconds(5)).until(() -> Files.readAllLines(procs).equals(original));
                local.verifyConfinedHandback(binding).toCompletableFuture().get(5, TimeUnit.SECONDS);
                assertTrue(worker.isAlive());
            }
        } finally {
            cleanupDelegation(delegation);
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @EnabledIfSystemProperty(named = "qwen.test.cgroup.root", matches = ".+")
    void invalidReadyRecordRetiresTheOriginalCgroup(@TempDir Path directory) throws Exception {
        Path delegated = newTestDelegation();
        try {
            var command = List.of("node",
                    Path.of("src/test/resources/fake-attestation-worker.mjs").toAbsolutePath().toString(),
                    "--ready-version=2.0000000000000001D");
            var store = new LocalRuntimeStore(directory, LocalRuntimeStore.HostIdentity.linux(), delegated);
            try (var local = new LocalProcessRuntimeProvisioner(command, directory, new HttpRuntimeTransport(),
                    ignored -> "storage", store)) {
                var seed = bindings.findOrCreate(request).getProvisionSeed();
                var handle = local.ensureResource(request, seed, null).toCompletableFuture().get(5, TimeUnit.SECONDS);
                var unit = LinuxRuntimeCgroup.saved(handle);
                Path leaf = delegated.resolve("qwen-runtime-" + unit.resourceId());
                assertTrue(Files.isDirectory(leaf));

                var rejected = assertThrows(ExecutionException.class,
                        () -> local.provision(request, seed).toCompletableFuture().get(15, TimeUnit.SECONDS));
                var error = assertInstanceOf(RuntimeBrokerException.class, rejected.getCause());
                assertEquals("runtime_provision_failed", error.getCode());
                assertFalse(error.isRetryable());
                assertEquals("Managed context startup failed; recovery is blocked.", error.getMessage());
                var registration = store.locked(request, seed, handle, false, (resource, saved) -> saved);
                assertEquals(LocalRuntimeStore.State.RETIRED, registration.state());
                assertTrue(registration.processAbsent());
                assertTrue(Files.notExists(leaf) || unit.empty());
            }
        } finally {
            cleanupDelegation(delegated);
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @EnabledIfSystemProperty(named = "qwen.test.cgroup.root", matches = ".+")
    void pendingCgroupRetirementCompletesOnSameBootWithoutRebootTrust(@TempDir Path directory) throws Exception {
        Path delegated = newTestDelegation();
        try {
            var host = LocalRuntimeStore.HostIdentity.linux();
            var store = new LocalRuntimeStore(directory, host, delegated);
            var original = bindings.findOrCreate(request);
            var seed = original.getProvisionSeed();
            var http = new HttpRuntimeTransport();
            RuntimeResourceHandle handle;
            try (var first = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory, http,
                    null, store, false)) {
                handle = first.ensureResource(request, seed, null).toCompletableFuture().get(5, TimeUnit.SECONDS);
                store.locked(request, seed, handle, false, (resource, saved) -> {
                    resource.save(saved.withState(LocalRuntimeStore.State.RETIRING));
                    return null;
                });
            }

            var restored = new LocalRuntimeStore(directory, host, delegated);
            var draining = original.withResourceHandle(handle, Instant.now()).withDrainRequested(true, Instant.now());
            var unit = LinuxRuntimeCgroup.saved(handle);
            Path leaf = delegated.resolve("qwen-runtime-" + unit.resourceId());
            assertNull(draining.getLease());
            try (var retry = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory, http,
                    null, restored, false)) {
                assertTrue(retry.stopDrained(draining).toCompletableFuture().get(5, TimeUnit.SECONDS).matches(draining));
                var registration = restored.locked(request, seed, handle, false, (resource, saved) -> saved);
                assertEquals(LocalRuntimeStore.State.RETIRED, registration.state());
                assertEquals(0, registration.pid());
                assertTrue(Files.notExists(leaf) || unit.empty());
            }
        } finally {
            cleanupDelegation(delegated);
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    @EnabledIfSystemProperty(named = "qwen.test.cgroup.root", matches = ".+")
    void cgroupWorkerRequiresBothRealMembershipAndTheLaunchGate(@TempDir Path directory) throws Exception {
        Path delegated = newTestDelegation();
        try {
            Path marker = directory.resolve("exec-marker");
            var command = List.of("/bin/sh", "-c", "printf reached > \"$1\"", "fixture", marker.toString());
            var store = new LocalRuntimeStore(directory, LocalRuntimeStore.HostIdentity.linux(), delegated);
            try (var local = new LocalProcessRuntimeProvisioner(command, directory, new HttpRuntimeTransport(), null, store)) {
                var seed = bindings.findOrCreate(request).getProvisionSeed();
                var handle = local.ensureResource(request, seed, null).toCompletableFuture().get(5, TimeUnit.SECONDS);
                var unit = LinuxRuntimeCgroup.saved(handle);
                var trampoline = unit.prepare(new ProcessBuilder(command)).start();
                try {
                    unit.awaitMember(trampoline, Duration.ofSeconds(5));
                    assertFalse(Files.exists(marker));
                    trampoline.getOutputStream().close();
                    assertTrue(trampoline.waitFor(5, TimeUnit.SECONDS));
                    assertEquals(125, trampoline.exitValue());
                    assertFalse(Files.exists(marker));
                } finally {
                    trampoline.destroyForcibly();
                }

                Path procs = delegated.resolve("qwen-runtime-" + unit.resourceId()).resolve("cgroup.procs");
                bindMount(procs, procs);
                try {
                    mountCommand("mount", "-o", "remount,bind,ro", procs.toString());
                    var refused = assertThrows(ExecutionException.class,
                            () -> local.provision(request, seed).toCompletableFuture().get(8, TimeUnit.SECONDS));
                    assertEquals("The Runtime did not join its original cgroup.", refused.getCause().getCause().getMessage());
                    assertFalse(Files.exists(marker));
                    var registration = store.locked(request, seed, handle, false, (resource, saved) -> saved);
                    assertEquals(LocalRuntimeStore.State.RETIRED, registration.state());
                    assertTrue(Files.notExists(procs.getParent()) || unit.empty());
                } finally {
                    if (Files.exists(procs)) {
                        mountCommand("umount", procs.toString());
                    }
                }
            }
        } finally {
            cleanupDelegation(delegated);
        }
    }

    private static long memberCount(JdbcTemplate template, String physical) {
        return template.queryForObject("SELECT member_count FROM ma_storage_owner WHERE physical_id = ?", Long.class, physical);
    }

    private static Path newTestDelegation() throws Exception {
        return Files.createTempDirectory(Path.of(System.getProperty("qwen.test.cgroup.root")).toRealPath(), "broker-");
    }

    private static void mountCommand(String... args) throws Exception {
        var process = new ProcessBuilder(args).inheritIO().start();
        try {
            assertTrue(process.waitFor(5, TimeUnit.SECONDS));
            assertEquals(0, process.exitValue());
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly();
                process.waitFor(5, TimeUnit.SECONDS);
            }
        }
    }

    private static void bindMount(Path source, Path target) throws Exception {
        try {
            mountCommand("mount", "--bind", source.toString(), target.toString());
        } catch (Exception | AssertionError failure) {
            try {
                mountCommand("umount", target.toString());
            } catch (Exception | AssertionError cleanupFailure) {
                failure.addSuppressed(cleanupFailure);
            }
            if (failure instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            throw failure;
        }
    }

    private static void cleanupDelegation(Path delegated) throws Exception {
        try (var children = Files.list(delegated)) {
            for (var group : children.filter(Files::isDirectory).toList()) {
                Files.writeString(group.resolve("cgroup.kill"), "1", StandardOpenOption.WRITE);
                await().atMost(Duration.ofSeconds(5)).until(() ->
                        Files.readAllLines(group.resolve("cgroup.events")).contains("populated 0"));
                Files.delete(group);
            }
        }
        Files.delete(delegated);
    }

    @ParameterizedTest
    @CsvSource({"PROVISIONING,false", "PROVISIONING,true", "RECOVERY_BLOCKED,false", "RECOVERY_BLOCKED,true"})
    @DisabledOnOs(OS.WINDOWS)
    void closeRetiresUnstartedBindingsBeforeTheirHandleWasSaved(String state, boolean intentExists,
            @TempDir Path directory) throws Exception {
        var initial = bindings.findOrCreate(request);
        var seed = initial.getProvisionSeed();
        var store = new LocalRuntimeStore(directory.toRealPath(), DurableLocalProcessRuntimeProvisionerTest.HOST);
        try (var local = new LocalProcessRuntimeProvisioner(java.util.List.of("must-not-run"), directory,
                new HttpRuntimeTransport(), null, store)) {
            if (intentExists) {
                local.ensureResource(request, seed, null).toCompletableFuture().get(5, TimeUnit.SECONDS);
            }
            if ("RECOVERY_BLOCKED".equals(state)) {
                var claimed = bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(10));
                var blocked = bindings.compareAndSet(claimed,
                        claimed.withState(RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, Instant.now()));
                assertNotNull(blocked);
                bindings.releaseOperation(blocked.getBindingId(), "setup", blocked.getOperationGeneration());
            }
            assertNull(bindings.findById(initial.getBindingId()).getResourceHandle());
            try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.failedFuture(new AssertionError()),
                    local, transport, bindings, sessions, executions, "drainer",
                    Duration.ofSeconds(2), Duration.ofSeconds(2))) {
                service.requestHarnessDrain("tenant", "harness");
                service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
                var retired = bindings.findById(initial.getBindingId());
                assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
                assertNotNull(retired.getDrainReceipt());
                assertTrue(retired.getDrainReceipt().matches(retired));
                assertNull(retired.getLossEvidence());
                var registration = store.locked(request, seed, retired.getResourceHandle(), false,
                        (resource, saved) -> saved);
                assertEquals(LocalRuntimeStore.State.RETIRED, registration.state());
                assertEquals(0, registration.pid());
                assertNull(registration.process());
                assertEquals(0, transport.releases);
                var delayed = assertThrows(ExecutionException.class,
                        () -> local.provision(request, seed).toCompletableFuture().get(5, TimeUnit.SECONDS));
                assertEquals("runtime_broker_recovery_blocked",
                        assertInstanceOf(RuntimeBrokerException.class, delayed.getCause()).getCode());
                assertThrows(RuntimeBrokerException.class, () -> bindings.findOrCreate(request));
                service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
            }
        }
    }

    @ParameterizedTest
    @CsvSource({"false,false,executor", "false,false,readers", "true,false,executor", "true,true,executor"})
    @DisabledOnOs(OS.WINDOWS)
    void localCapacityRefusalPreservesTheOriginalBindingForRetry(boolean durable, boolean savedHandle,
            String pool, @TempDir Path directory) throws Exception {
        var store = durable ? new LocalRuntimeStore(directory.toRealPath(),
                DurableLocalProcessRuntimeProvisionerTest.HOST) : null;
        var http = new HttpRuntimeTransport();
        try (var local = new LocalProcessRuntimeProvisioner(java.util.List.of("node",
                Path.of("src/test/resources/fake-attestation-worker.mjs").toAbsolutePath().toString()),
                directory, http, ignored -> "storage", store)) {
            var initial = bindings.findOrCreate(request);
            if (savedHandle) {
                var handle = local.ensureResource(request, initial.getProvisionSeed(), null)
                        .toCompletableFuture().get(5, TimeUnit.SECONDS);
                var claim = bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(10));
                initial = bindings.compareAndSet(claim, claim.withResourceHandle(handle, Instant.now()));
                assertNotNull(initial);
                bindings.releaseOperation(initial.getBindingId(), "setup", initial.getOperationGeneration());
                initial = bindings.findById(initial.getBindingId());
            }
            try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                    local, http, bindings, sessions, executions, "capacity", Duration.ofSeconds(10),
                    Duration.ofSeconds(10))) {
                RuntimeBindingRecord ready = null;
                try {
                    try (var blocked = new LocalProcessExecutorTest.Saturation(
                            LocalProcessExecutorTest.pool(local, pool), "readers".equals(pool) ? 256 : 16)) {
                        var error = assertThrows(ExecutionException.class,
                                () -> service.warm("harness").toCompletableFuture().get(5, TimeUnit.SECONDS));
                        var refusal = assertInstanceOf(RuntimeBrokerException.class, error.getCause());
                        assertEquals(503, refusal.getStatusCode());
                        assertEquals("runtime_local_capacity", refusal.getCode());
                        assertTrue(refusal.isRetryable());
                        var retained = bindings.findById(initial.getBindingId());
                        assertEquals(RuntimeBindingRecord.State.PROVISIONING, retained.getState());
                        assertEquals(initial.getProvisionSeed(), retained.getProvisionSeed());
                        assertEquals(initial.getResourceHandle(), retained.getResourceHandle());
                        assertNull(retained.getOperationOwner());
                    }
                    ready = service.warm("harness").toCompletableFuture().get(10, TimeUnit.SECONDS);
                    assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
                    assertEquals(initial.getBindingId(), ready.getBindingId());
                    assertEquals(initial.getProvisionSeed(), ready.getProvisionSeed());
                } finally {
                    if (durable && ready != null) {
                        local.stopDrained(ready.withDrainRequested(true, Instant.now()))
                                .toCompletableFuture().get(10, TimeUnit.SECONDS);
                    }
                }
            }
        }
    }

    @Test
    @DisabledOnOs(OS.WINDOWS)
    void brokerCloseWithQueuedLocalStartupClearsThePlaceholderForRetry(@TempDir Path directory) throws Exception {
        var marker = directory.resolve("worker-spawned");
        var command = List.of("/bin/sh", "-c",
                "printf '%s\\n' \"$$\" >> \"$1\"; shift; exec node \"$@\"",
                "fixture", marker.toString(),
                Path.of("src/test/resources/fake-attestation-worker.mjs").toAbsolutePath().toString());
        var http = new HttpRuntimeTransport();
        var initial = bindings.findOrCreate(request);
        var seed = initial.getProvisionSeed();
        try (var local = new LocalProcessRuntimeProvisioner(command, directory, http, ignored -> "storage")) {
            var first = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                    local, http, bindings, sessions, executions, "close-queued",
                    Duration.ofSeconds(10), Duration.ofSeconds(10));
            try {
                var executor = LocalProcessExecutorTest.pool(local, "executor");
                try (var held = new LocalProcessExecutorTest.Saturation(executor, 16, false)) {
                    var warm = first.warm("harness").toCompletableFuture();
                    await().atMost(Duration.ofSeconds(5)).until(() -> executor.getQueue().size() == 1);
                    var claimed = bindings.findById(initial.getBindingId());
                    assertEquals(RuntimeBindingRecord.State.PROVISIONING, claimed.getState());
                    assertNotNull(claimed.getResourceHandle());
                    assertEquals("local-process", claimed.getResourceHandle().getKind());
                    assertEquals(1, claimed.getResourceHandle().getVersion());
                    assertEquals(seed, claimed.getProvisionSeed());
                    assertFalse(warm.isDone());
                    assertTrue(Files.notExists(marker));
                    first.close();
                }
                await().atMost(Duration.ofSeconds(5)).until(
                        () -> bindings.findById(initial.getBindingId()).getOperationOwner() == null);
                var retained = bindings.findById(initial.getBindingId());
                assertEquals(RuntimeBindingRecord.State.PROVISIONING, retained.getState());
                assertNull(retained.getResourceHandle());
                assertEquals(seed, retained.getProvisionSeed());
                assertTrue(Files.notExists(marker));
            } finally {
                first.close();
            }
        }
        var retryHttp = new HttpRuntimeTransport();
        try (var retryLocal = new LocalProcessRuntimeProvisioner(command, directory, retryHttp, ignored -> "storage");
                var second = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                        retryLocal, retryHttp, bindings, sessions, executions, "retry-queued",
                        Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            var ready = second.warm("harness").toCompletableFuture().get(15, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(initial.getBindingId(), ready.getBindingId());
            assertEquals(seed, ready.getProvisionSeed());
            assertTrue(Files.exists(marker));
            assertEquals(1, Files.readAllLines(marker).size());
        } finally {
            retryHttp.close();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void capacityCodeOrRejectionCauseAloneCannotBypassRecoveryBlocking(boolean matchingCode) throws Exception {
        var initial = bindings.findOrCreate(request);
        provisioner.resource = CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                matchingCode ? "runtime_local_capacity" : "runtime_provision_failed", "Worker failure", true,
                matchingCode ? null : new java.util.concurrent.RejectedExecutionException()));
        try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                provisioner, transport, bindings, sessions, executions, "capacity", Duration.ofSeconds(10),
                Duration.ofSeconds(10))) {
            var error = assertThrows(ExecutionException.class,
                    () -> service.warm("harness").toCompletableFuture().get(5, TimeUnit.SECONDS));
            var refusal = assertInstanceOf(RuntimeBrokerException.class, error.getCause());
            assertEquals("runtime_broker_recovery_blocked", refusal.getCode());
            assertFalse(refusal.isRetryable());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findById(initial.getBindingId()).getState());
            assertEquals(0, provisioner.provisions);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"stop", "reconcile", "release"})
    void stalledDrainReleasesItsClaimAndFencesLateCompletion(String step) throws Exception {
        var binding = ready();
        if (!"stop".equals(step)) {
            bindings.admitSession(sessions, candidate(binding, "original"));
        }
        var stopped = new CompletableFuture<RuntimeDrainReceipt>();
        var observed = new CompletableFuture<RuntimeObservation>();
        var released = new CompletableFuture<Boolean>();
        provisioner.stop = "stop".equals(step) ? stopped : null;
        provisioner.observation = "reconcile".equals(step) ? observed : null;
        transport.releaseResponse = "release".equals(step) ? released : null;
        try (var first = service(Duration.ofMillis(600)); var second = service()) {
            first.requestHarnessDrain("tenant", "harness");
            var close = first.drainHarnessSession("tenant", "harness").toCompletableFuture();
            var timeout = assertThrows(ExecutionException.class, () -> close.get(6, TimeUnit.SECONDS));
            var failure = assertInstanceOf(RuntimeBrokerException.class, timeout.getCause());
            assertEquals("runtime_broker_reconcile_timeout", failure.getCode());
            assertTrue(failure.isRetryable());
            assertNull(bindings.findById(binding.getBindingId()).getOperationOwner());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            provisioner.observation = null;
            transport.releaseResponse = null;
            var replacementStop = new CompletableFuture<RuntimeDrainReceipt>();
            provisioner.stop = replacementStop;
            var replacement = second.drainHarnessSession("tenant", "harness").toCompletableFuture();
            var current = bindings.findById(binding.getBindingId());
            stopped.complete(receipt(binding));
            observed.complete(RuntimeObservation.ready(binding.getResourceHandle(), binding.getLease().getEndpoint(),
                    binding.getLease().getRuntimeInstanceId(), binding.getLease().getLeaseId(), binding.getLease().getEpoch()));
            released.complete(true);
            assertFalse(replacement.isDone());
            assertEquals(current.getOperationGeneration(), bindings.findById(binding.getBindingId()).getOperationGeneration());
            assertEquals(RuntimeBindingRecord.State.DRAINING, bindings.findById(binding.getBindingId()).getState());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            replacementStop.complete(receipt(binding));
            replacement.get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.RELEASED, bindings.findById(binding.getBindingId()).getState());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"RECOVERY_BLOCKED", "LOST"})
    void drainingBlocksRivalStoragePlacementUntilStopIsProven(String state) throws Exception {
        RuntimeBindingRepository registry = bindings;
        var ready = ready(registry);
        var claimed = registry.claimOperation(ready.getBindingId(), "block", Duration.ofSeconds(10));
        var blocked = registry.compareAndSet(claimed, claimed.withState(RuntimeBindingRecord.State.valueOf(state),
                claimed.getLease(), Instant.now()));
        assertNotNull(blocked);
        var binding = registry.releaseOperation(blocked.getBindingId(), "block", blocked.getOperationGeneration());
        var rivalScope = new RuntimeScope("tenant", "other-workspace", "1", "/different-path",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var rival = new RuntimeProvisionRequest(rivalScope, "rival", "local-process", "storage");
        RuntimeBrokerException initialFailure = assertThrows(RuntimeBrokerException.class,
                () -> registry.findOrCreate(rival));
        assertEquals("runtime_placement_recovery_required", initialFailure.getCode());
        assertFalse(initialFailure.isRetryable());
        var stop = new CompletableFuture<RuntimeDrainReceipt>();
        provisioner.stop = stop;
        try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.failedFuture(new AssertionError()),
                provisioner, transport, registry, sessions, executions, "drainer", Duration.ofSeconds(2), Duration.ofSeconds(2))) {
            service.requestHarnessDrain("tenant", "harness");
            var close = service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            assertEquals("LOST".equals(state) ? RuntimeBindingRecord.State.LOST : RuntimeBindingRecord.State.DRAINING,
                    registry.findById(binding.getBindingId()).getState());
            RuntimeBrokerException duringDrain = assertThrows(RuntimeBrokerException.class,
                    () -> registry.findOrCreate(rival));
            assertEquals("runtime_placement_recovery_required", duringDrain.getCode());
            assertEquals("RECOVERY_BLOCKED".equals(state), duringDrain.isRetryable());
            registry.findOrCreate(new RuntimeProvisionRequest(rivalScope, "unrelated", "local-process", "other-storage"));
            stop.completeExceptionally(LocalRuntimeStore.blocked());
            var failure = assertThrows(ExecutionException.class, close::get);
            assertEquals("runtime_broker_recovery_blocked", ((RuntimeBrokerException) failure.getCause()).getCode());
            assertNull(registry.findById(binding.getBindingId()).getDrainReceipt());
            RuntimeBrokerException afterFailure = assertThrows(RuntimeBrokerException.class,
                    () -> registry.findOrCreate(rival));
            assertEquals("runtime_placement_recovery_required", afterFailure.getCode());
            assertEquals("RECOVERY_BLOCKED".equals(state), afterFailure.isRetryable());
            provisioner.stop = null;
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(RuntimeBindingRecord.State.RELEASED, registry.findById(binding.getBindingId()).getState());
            assertNotNull(registry.findOrCreate(rival));
        }
    }

    @Test
    void healthyOverlappedClosePreservesSiblingAndUnblocksSameWorkspaceRival() throws Exception {
        RuntimeBindingRepository registry = bindings;
        var siblingRequest = new RuntimeProvisionRequest(scope, "sibling", "local-process", "storage");
        var sibling = ready(registry, siblingRequest);
        var siblingSession = registry.admitSession(sessions, new RuntimeSessionRecord(
                new RuntimeSession("sibling", "sibling-runtime", "bootstrap", scope),
                sibling.getBindingId(), sibling.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        var siblingReady = sessions.compareAndSet(siblingSession,
                siblingSession.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        assertNotNull(siblingReady);
        var closing = ready(registry, request);
        provisioner.original = closing;
        var rivalSameWorkspace = new RuntimeProvisionRequest(scope, "rival", "local-process", "storage");
        var separateScope = new RuntimeScope("tenant", "other-workspace", "1", "/other-workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var separateWorkspace = new RuntimeProvisionRequest(separateScope, "separate", "local-process", "other-storage");
        var stop = new CompletableFuture<RuntimeDrainReceipt>();
        provisioner.stop = stop;
        try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.failedFuture(new AssertionError()),
                provisioner, transport, registry, sessions, executions, "drainer", Duration.ofSeconds(2), Duration.ofSeconds(2))) {
            service.requestHarnessDrain("tenant", "harness");
            var close = service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            assertEquals(RuntimeBindingRecord.State.DRAINING, registry.findById(closing.getBindingId()).getState());
            assertEquals(RuntimeBindingRecord.State.READY, registry.findById(sibling.getBindingId()).getState());
            assertEquals(RuntimeSessionRecord.State.READY,
                    sessions.findById(scope, siblingReady.getRuntimeSessionId()).getState());
            RuntimeBrokerException overlapping = assertThrows(RuntimeBrokerException.class,
                    () -> registry.findOrCreate(rivalSameWorkspace));
            assertEquals("runtime_placement_recovery_required", overlapping.getCode());
            assertTrue(overlapping.isRetryable());
            assertTrue(registry.findByHarnessSession("tenant", "rival", null, 10).isEmpty());
            assertNotNull(registry.findOrCreate(separateWorkspace));
            stop.complete(receipt(closing));
            close.get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.RELEASED, registry.findById(closing.getBindingId()).getState());
            assertEquals(RuntimeBindingRecord.State.READY, registry.findById(sibling.getBindingId()).getState());
            assertEquals(RuntimeSessionRecord.State.READY,
                    sessions.findById(scope, siblingReady.getRuntimeSessionId()).getState());
            assertNotNull(registry.findOrCreate(rivalSameWorkspace));
        }
    }

    @Test
    void closeDoesNotReuseTheSameBrokersProvisioningClaim() throws Exception {
        provisioner.resource = new CompletableFuture<>();
        try (var service = warmingService()) {
            var warm = service.warm("harness").toCompletableFuture();
            var original = bindings.findByHarnessSession("tenant", "harness", null, 50).getFirst();
            provisioner.original = original;
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(Exception.class, () -> service.drainHarnessSession("tenant", "harness")
                    .toCompletableFuture().get());
            assertEquals(RuntimeBindingRecord.State.PROVISIONING,
                    bindings.findById(original.getBindingId()).getState());
            assertEquals(0, provisioner.stops);
            provisioner.resource.completeExceptionally(new RuntimeBrokerException(503,
                    "fixture_unavailable", "Resource reply failed", true));
            assertThrows(Exception.class, warm::get);
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(RuntimeBindingRecord.State.RELEASED, bindings.findById(original.getBindingId()).getState());
        }
    }

    @Test
    void oldProvisioningReplyCannotLaunchAfterAnotherBrokerRetiresItsIntent() throws Exception {
        provisioner.resource = new CompletableFuture<>();
        try (var originalService = warmingService(); var replacement = service()) {
            var warm = originalService.warm("harness").toCompletableFuture();
            var original = bindings.findByHarnessSession("tenant", "harness", null, 50).getFirst();
            provisioner.original = original;
            replacement.requestHarnessDrain("tenant", "harness");
            try (var connection = source.getConnection(); var statement = connection.prepareStatement(
                    "UPDATE ma_runtime_binding SET operation_lease_until = 946684800000 WHERE binding_id = ?")) {
                statement.setString(1, original.getBindingId());
                statement.executeUpdate();
            }
            replacement.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            provisioner.resource.complete(handle());
            assertThrows(Exception.class, warm::get);
            var retired = bindings.findById(original.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertNotNull(retired.getDrainReceipt());
            assertNull(retired.getLossEvidence());
            assertEquals(1, provisioner.stops);
            assertEquals(0, provisioner.provisions);
        }
    }

    @Test
    void lostBindingWithAnUnreleasedSessionStillRequiresRecovery() throws Exception {
        var binding = ready();
        var session = bindings.admitSession(sessions, candidate(binding, "one"));
        var claimed = bindings.claimOperation(binding.getBindingId(), "setup", Duration.ofSeconds(10));
        var lost = bindings.compareAndSet(claimed, claimed.withState(RuntimeBindingRecord.State.LOST,
                claimed.getLease(), Instant.now()));
        bindings.releaseOperation(lost.getBindingId(), "setup", lost.getOperationGeneration());
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var failure = assertThrows(ExecutionException.class,
                    () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals("workspace_close_execution_unsettled",
                    assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertTrue(sessions.findById(scope, session.getRuntimeSessionId()).isActive());
            assertEquals(RuntimeBindingRecord.State.LOST, bindings.findById(binding.getBindingId()).getState());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(0, transport.releases);
            assertEquals(0, provisioner.stops);
        }
    }

    @Test
    void stoppedResourcesReleaseLostOwnersOnlyAfterOriginalStopProof() throws Exception {
        var binding = ready();
        for (String id : java.util.List.of("mcp-owner", "hook-owner")) {
            var owner = bindings.admitSession(sessions, candidate(binding, id));
            assertNotNull(sessions.compareAndSet(owner, owner.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        }
        var claimed = bindings.claimOperation(binding.getBindingId(), "setup", Duration.ofSeconds(10));
        var lost = bindings.compareAndSet(claimed, claimed.withState(RuntimeBindingRecord.State.LOST, claimed.getLease(), Instant.now()));
        assertNotNull(lost);
        bindings.releaseOperation(lost.getBindingId(), "setup", lost.getOperationGeneration());
        provisioner.usable = false;
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        provisioner.stop = new CompletableFuture<>();
        var authority = resourceClaim();
        try (var service = service()) {
            var cleanup = service.drainHarnessResources("tenant", "harness", authority, true).toCompletableFuture();
            assertFalse(cleanup.isCompletedExceptionally(),
                    () -> cleanup.handle((ignored, error) -> String.valueOf(error)).join());
            assertFalse(cleanup.isDone());
            assertEquals(2, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(1, provisioner.stops);
            provisioner.stop.complete(receipt(binding));
            cleanup.get(5, TimeUnit.SECONDS);
            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertTrue(retired.getDrainReceipt().matches(retired));
            assertEquals(0, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertEquals(0, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, provisioner.provisions);
            service.drainHarnessResources("tenant", "harness", authority, true).toCompletableFuture().get();
            assertEquals(1, provisioner.stops);
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void stoppedResourceRecoveryDoesNotClearUnknownExecution(boolean lost) throws Exception {
        var binding = ready();
        var owner = bindings.admitSession(sessions, candidate(binding, "mcp-owner"));
        var prepared = ToolExecutionRecord.prepared("execution", "key", binding.getBindingId(), binding.getGeneration(),
                "harness", "mcp-owner", "prompt", "call", "digest", java.util.Map.of("sessionId", "mcp-owner", "promptId", "prompt", "callId", "call", "argsDigest", "digest"));
        executions.findOrCreate(prepared);
        var dispatch = executions.claimDispatch("execution", "dispatcher", Duration.ofSeconds(10));
        assertNotNull(executions.compareAndSet(dispatch, dispatch.withUnknown(), "dispatcher", dispatch.getDispatchGeneration()));
        if (lost) {
            var claimed = bindings.claimOperation(binding.getBindingId(), "setup", Duration.ofSeconds(10));
            var absent = bindings.compareAndSet(claimed, claimed.withState(RuntimeBindingRecord.State.LOST, claimed.getLease(), Instant.now()));
            bindings.releaseOperation(absent.getBindingId(), "setup", absent.getOperationGeneration());
        }
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        var authority = resourceClaim();
        try (var service = service()) {
            var failure = assertThrows(ExecutionException.class,
                    () -> service.drainHarnessResources("tenant", "harness", authority, true).toCompletableFuture().get());
            assertEquals("workspace_close_execution_unsettled", assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertTrue(sessions.findById(scope, owner.getRuntimeSessionId()).isActive());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(0, provisioner.stops);
            assertEquals(0, transport.releases);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"stop", "release", "complete"})
    void stoppedResourceReplyCannotReleaseOwnersUnderASupersededClaim(String phase) throws Exception {
        var binding = ready();
        var owner = bindings.admitSession(sessions, candidate(binding, "mcp-owner"));
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        provisioner.stop = new CompletableFuture<>();
        var authority = resourceClaim();
        var switched = new java.util.concurrent.atomic.AtomicBoolean();
        var guarded = (RuntimeBindingRepository) Proxy.newProxyInstance(RuntimeBindingRepository.class.getClassLoader(),
                new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, arguments) -> {
                    if (("release".equals(phase) && method.getName().equals("completeStoppedSessionRelease")
                            || "complete".equals(phase) && method.getName().equals("compareAndSet")
                                    && ((RuntimeBindingRecord) arguments[1]).getState() == RuntimeBindingRecord.State.RELEASED)
                            && switched.compareAndSet(false, true)) {
                        advanceResourceClaim();
                    }
                    try {
                        return method.invoke(bindings, arguments);
                    } catch (InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.failedFuture(new AssertionError()),
                provisioner, transport, guarded, sessions, executions, "drainer", Duration.ofSeconds(2), Duration.ofSeconds(2))) {
            var cleanup = service.drainHarnessResources("tenant", "harness", authority, true).toCompletableFuture();
            assertFalse(cleanup.isDone());
            if ("stop".equals(phase)) {
                advanceResourceClaim();
            }
            provisioner.stop.complete(receipt(binding));
            assertThrows(ExecutionException.class, cleanup::get);
            assertEquals(!"complete".equals(phase), sessions.findById(scope, owner.getRuntimeSessionId()).isActive());
            assertEquals("stop".equals(phase), bindings.findById(binding.getBindingId()).getDrainReceipt() == null);
            assertNotEquals(RuntimeBindingRecord.State.RELEASED, bindings.findById(binding.getBindingId()).getState());
            var current = new RuntimeLifecycleAuthority(authority.operationId(), 2);
            service.drainHarnessResources("tenant", "harness", current, true).toCompletableFuture().get();
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, owner.getRuntimeSessionId()).getState());
            assertEquals(0, transport.releases);
            assertEquals(0, provisioner.provisions);
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void unknownExecutionBlocksReleaseAndStop(boolean absent) throws Exception {
        var binding = ready();
        var session = bindings.admitSession(sessions, candidate(binding, "one"));
        var prepared = ToolExecutionRecord.prepared("execution", "key", binding.getBindingId(), binding.getGeneration(),
                "harness", "one", "prompt", "call", "digest", java.util.Map.of("sessionId", "one", "promptId", "prompt", "callId", "call", "argsDigest", "digest"));
        executions.findOrCreate(prepared);
        var claimed = executions.claimDispatch("execution", "dispatcher", Duration.ofSeconds(10));
        assertNotNull(executions.compareAndSet(claimed, claimed.withUnknown(), "dispatcher", claimed.getDispatchGeneration()));
        if (absent) {
            provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                    evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        }
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(Exception.class, () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertTrue(sessions.findById(scope, session.getRuntimeSessionId()).isActive());
            assertEquals(0, provisioner.stops);
            assertEquals(0, transport.releases);
        }
    }

    @Test
    void lostStopReplyRetriesOriginalGeneration() throws Exception {
        var binding = ready();
        provisioner.loseReply = true;
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(Exception.class, () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
        }
        try (var restored = service()) {
            var before = bindings.findById(binding.getBindingId());
            var observed = restored.recoverBinding(binding.getBindingId(), binding.getGeneration())
                    .toCompletableFuture().get();
            assertEquals(before.getVersion(), observed.getVersion());
            assertNull(observed.getLossEvidence());
            assertEquals(0, provisioner.observations);
            restored.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(binding.getGeneration(), bindings.findById(binding.getBindingId()).getGeneration());
            assertEquals(2, provisioner.stops);
        }
    }

    @Test
    void lostReleaseReplyPinsTheWorkerUntilTheSavedSessionIsConfirmed() throws Exception {
        var binding = ready();
        var session = bindings.admitSession(sessions, candidate(binding, "original"));
        transport.loseReleaseReply = true;
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(Exception.class, () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals(RuntimeSessionRecord.State.RELEASING, sessions.findById(scope, "original").getState());
            assertEquals(0, provisioner.stops);
        }
        try (var replacement = service()) {
            replacement.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            var released = sessions.findById(scope, session.getRuntimeSessionId());
            assertEquals(RuntimeSessionRecord.State.RELEASED, released.getState());
            assertEquals(binding.getGeneration(), released.getRuntimeGeneration());
            assertEquals(2, transport.releases);
            assertEquals(1, provisioner.stops);
        }
    }

    @Test
    void claimCleanupFailureDoesNotMaskPersistedDrainCompletion() throws Exception {
        var binding = ready();
        var tracked = (RuntimeBindingRepository) Proxy.newProxyInstance(RuntimeBindingRepository.class.getClassLoader(),
                new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, arguments) -> {
                    if (method.getName().equals("releaseOperation")) {
                        throw new IllegalStateException("Claim cleanup connection failed");
                    }
                    try {
                        return method.invoke(bindings, arguments);
                    } catch (InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.failedFuture(new AssertionError()),
                provisioner, transport, tracked, sessions, executions, "drainer", Duration.ofSeconds(2), Duration.ofSeconds(2))) {
            service.requestHarnessDrain("tenant", "harness");
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertTrue(retired.getDrainReceipt().matches(binding));
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(1, provisioner.stops);
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void unusableOriginalWorkerBlocksCloseWithoutReenteringItsClaim(boolean cachedContext) throws Exception {
        var binding = ready();
        var claims = new AtomicInteger();
        var releases = new AtomicInteger();
        var tracked = (RuntimeBindingRepository) Proxy.newProxyInstance(RuntimeBindingRepository.class.getClassLoader(),
                new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, arguments) -> {
                    if (method.getName().equals("claimOperation")) {
                        claims.incrementAndGet();
                    }
                    if (method.getName().equals("releaseOperation")) {
                        releases.incrementAndGet();
                    }
                    try {
                        return method.invoke(bindings, arguments);
                    } catch (InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        try (var service = new RuntimeBrokerService(ignored -> {
            assertTrue(cachedContext, "Restored close must not resolve current authorization or mount");
            return CompletableFuture.completedFuture(scope);
        }, provisioner, transport, tracked, sessions, executions, UUID.randomUUID().toString(),
                Duration.ofSeconds(30), Duration.ofSeconds(30))) {
            if (cachedContext) {
                transport.allowAcquire = true;
                assertEquals(RuntimeSessionRecord.State.READY,
                        service.acquire("harness", "original", "bootstrap").toCompletableFuture().get().getState());
                transport.allowAcquire = false;
                assertEquals(1, transport.acquires);
            } else {
                var saved = bindings.admitSession(sessions, candidate(binding, "original"));
                assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.READY, Instant.now())));
            }
            int claimsBefore = claims.get();
            int releasesBefore = releases.get();
            int observationsBefore = provisioner.observations;
            int acquiresBefore = transport.acquires;
            int attestationsBefore = transport.attestations;
            provisioner.usable = false;
            service.requestHarnessDrain("tenant", "harness");
            var failure = assertThrows(Exception.class,
                    () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            var error = assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            var blocked = bindings.findById(binding.getBindingId());
            assertAll(
                    () -> assertEquals("workspace_close_identity_unverified", error.getCode()),
                    () -> assertEquals(409, error.getStatusCode()),
                    () -> assertFalse(error.isRetryable()),
                    () -> assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(scope, "original").getState()),
                    () -> assertEquals(RuntimeBindingRecord.State.DRAINING, blocked.getState()),
                    () -> assertTrue(blocked.isDrainRequested()),
                    () -> assertNull(blocked.getLossEvidence()),
                    () -> assertNull(blocked.getDrainReceipt()),
                    () -> assertNull(blocked.getOperationOwner()),
                    () -> assertEquals(claimsBefore + 1, claims.get(), "Close must claim only once"),
                    () -> assertEquals(releasesBefore + 1, releases.get(), "Close must release only its own final claim"),
                    () -> assertEquals(observationsBefore + (cachedContext ? 0 : 1), provisioner.observations),
                    () -> assertEquals(acquiresBefore, transport.acquires),
                    () -> assertEquals(attestationsBefore, transport.attestations),
                    () -> assertEquals(0, provisioner.provisions),
                    () -> assertEquals(0, provisioner.stops),
                    () -> assertEquals(0, transport.releases));
            var next = bindings.claimOperation(binding.getBindingId(), "next-broker", Duration.ofSeconds(10));
            assertNotNull(next);
            assertNotNull(bindings.releaseOperation(next.getBindingId(), "next-broker", next.getOperationGeneration()));
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void classifiesReleaseFailureWithoutDroppingTheOriginalSession(boolean retryable) throws Exception {
        var binding = ready();
        bindings.admitSession(sessions, candidate(binding, "original"));
        transport.releaseFailure = new RuntimeBrokerException(retryable ? 503 : 409,
                retryable ? "runtime_transport_unavailable" : "runtime_transport_conflict",
                "Original activation could not be cleared", retryable);
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var failure = assertThrows(Exception.class,
                    () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            var error = assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals(retryable ? "runtime_transport_unavailable" : "workspace_close_identity_unverified", error.getCode());
            assertEquals(retryable ? 503 : 409, error.getStatusCode());
            assertEquals(retryable, error.isRetryable());
            var saved = sessions.findById(scope, "original");
            assertEquals(RuntimeSessionRecord.State.RELEASING, saved.getState());
            assertEquals(binding.getGeneration(), saved.getRuntimeGeneration());
            assertTrue(saved.isActive());
            var blocked = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.DRAINING, blocked.getState());
            assertNull(blocked.getDrainReceipt());
            assertNull(blocked.getLossEvidence());
            assertNull(blocked.getOperationOwner());
            assertEquals(1, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, transport.attestations);
            assertEquals(0, provisioner.provisions);
            assertEquals(0, provisioner.stops);
            if (retryable) {
                transport.releaseFailure = null;
                service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
                assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "original").getState());
                var closed = bindings.findById(binding.getBindingId());
                assertEquals(RuntimeBindingRecord.State.RELEASED, closed.getState());
                assertNotNull(closed.getDrainReceipt());
                assertEquals(2, transport.releases);
                assertEquals(1, provisioner.stops);
                assertEquals(0, transport.acquires);
                assertEquals(0, provisioner.provisions);
            }
        }
    }

    @Test
    void closingFenceStillAllowsAlreadyProvenLossToFinishExistingRecovery() throws Exception {
        var binding = ready();
        var claimed = bindings.claimOperation(binding.getBindingId(), "operator", Duration.ofSeconds(10));
        var seed = binding.getProvisionSeed();
        var loss = evidence(seed, binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST);
        var stopped = evidence(seed, binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED);
        var lost = bindings.compareAndSet(claimed, claimed.withRecoveryEvidence(loss, stopped, Instant.now()));
        bindings.releaseOperation(lost.getBindingId(), "operator", lost.getOperationGeneration());
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var recovered = service.recoverBinding(binding.getBindingId(), binding.getGeneration()).toCompletableFuture().get();
            assertEquals(RuntimeBindingRecord.State.RELEASED, recovered.getState());
            assertEquals(stopped, recovered.getStopEvidence());
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(0, provisioner.stops);
            assertEquals(0, provisioner.observations);
        }
    }

    @Test
    void sessionCloseReleasesOnlyTheClosingSessionsSharedRuntimeSessions() throws Exception {
        var binding = ready(bindings, shared);
        var ours = bindings.admitSession(sessions, sharedCandidate(binding, "harness", "ours"));
        assertNotNull(sessions.compareAndSet(ours, ours.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        var theirs = bindings.admitSession(sessions, sharedCandidate(binding, "harness-b", "theirs"));
        assertNotNull(sessions.compareAndSet(theirs, theirs.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(sharedScope, "ours").getState());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(sharedScope, "theirs").getState());
            var current = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.READY, current.getState());
            assertFalse(current.isDrainRequested());
            assertNull(current.getDrainReceipt());
            assertEquals(1, transport.releases);
            assertEquals(0, provisioner.stops);
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(1, transport.releases);
        }
    }

    @Test
    void resourceCleanupReleasesSharedRuntimeSessionsWithTheClosingSessionsClaim() throws Exception {
        var binding = ready(bindings, shared);
        var ours = bindings.admitSession(sessions, sharedCandidate(binding, "harness", "ours"));
        assertNotNull(sessions.compareAndSet(ours, ours.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        var theirs = bindings.admitSession(sessions, sharedCandidate(binding, "harness-b", "theirs"));
        assertNotNull(sessions.compareAndSet(theirs, theirs.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        var authority = resourceClaim();
        try (var service = service()) {
            service.prepareHarnessResources("tenant", "harness", authority).toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(sharedScope, "ours").getState());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(sharedScope, "theirs").getState());
            assertEquals(0, transport.releases);
            assertEquals(0, provisioner.stops);
            service.drainHarnessResources("tenant", "harness", authority, false).toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(sharedScope, "ours").getState());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(sharedScope, "theirs").getState());
            var current = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.READY, current.getState());
            assertNull(current.getDrainReceipt());
            assertEquals(1, transport.releases);
            assertEquals(0, provisioner.stops);
        }
    }

    @Test
    void resourceCleanupWithAForeignClaimLeavesSharedRuntimeSessionsActive() throws Exception {
        var binding = ready(bindings, shared);
        var ours = bindings.admitSession(sessions, sharedCandidate(binding, "harness", "ours"));
        assertNotNull(sessions.compareAndSet(ours, ours.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        resourceClaim();
        try (var service = service()) {
            var failure = assertThrows(ExecutionException.class, () -> service.drainHarnessResources("tenant", "harness",
                    new RuntimeLifecycleAuthority("foreign", 1), false).toCompletableFuture().get());
            assertEquals("runtime_admission_closed",
                    assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(sharedScope, "ours").getState());
            assertEquals(0, transport.releases);
            assertEquals(0, provisioner.stops);
        }
    }

    @Test
    void lostSharedWorkerBlocksSessionClose() throws Exception {
        var binding = ready(bindings, shared);
        var ours = bindings.admitSession(sessions, sharedCandidate(binding, "harness", "ours"));
        assertNotNull(sessions.compareAndSet(ours, ours.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var failure = assertThrows(ExecutionException.class,
                    () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals("workspace_close_identity_unverified",
                    assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertTrue(sessions.findById(sharedScope, "ours").isActive());
            var current = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.READY, current.getState());
            assertNull(current.getDrainReceipt());
            assertEquals(0, transport.releases);
            assertEquals(0, provisioner.stops);
            // Even with the storage fenced for retirement, one Session's close
            // never stops a shared worker through the loss path.
            bindings.requestStorageFence("tenant", "storage", "retirement");
            var fenced = assertThrows(ExecutionException.class,
                    () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals("workspace_close_identity_unverified",
                    assertInstanceOf(RuntimeBrokerException.class, fenced.getCause()).getCode());
            assertEquals(RuntimeBindingRecord.State.READY, bindings.findById(binding.getBindingId()).getState());
            assertEquals(0, provisioner.stops);
        }
    }

    private RuntimeRecoveryEvidence evidence(RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
            RuntimeRecoveryEvidence.Fact fact) {
        return new RuntimeRecoveryEvidence(fact.name(), fact, "operator-attested:original", Instant.now(), "original-host",
                seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation(),
                seed.getLeaseId(), seed.getEpoch(), handle);
    }

    private RuntimeLifecycleAuthority resourceClaim() throws Exception {
        bindings.requestHarnessDrain("tenant", "harness");
        try (var connection = source.getConnection(); var statement = connection.prepareStatement(
                "UPDATE ma_session_head SET operation_id = ?, claim_generation = 1,"
                        + " claim_lease_until = ? WHERE tenant_id = ? AND harness_session_id = ?")) {
            RuntimeBrokerTestAccess.setIdentity(statement, 1, "lifecycle");
            statement.setLong(2, System.currentTimeMillis() + 30_000);
            RuntimeBrokerTestAccess.setIdentity(statement, 3, "tenant");
            RuntimeBrokerTestAccess.setIdentity(statement, 4, "harness");
            assertEquals(1, statement.executeUpdate());
        }
        return new RuntimeLifecycleAuthority("lifecycle", 1);
    }

    private void advanceResourceClaim() throws Exception {
        try (var connection = source.getConnection(); var statement = connection.prepareStatement(
                "UPDATE ma_session_head SET claim_generation = 2")) {
            assertEquals(1, statement.executeUpdate());
        }
    }

    private RuntimeBrokerService service() {
        return service(Duration.ofSeconds(2));
    }

    private RuntimeBrokerService service(Duration leaseDuration) {
        return new RuntimeBrokerService(ignored -> CompletableFuture.failedFuture(
                new IllegalStateException("Current authorization/mount is unavailable")), provisioner, transport,
                bindings, sessions, executions, UUID.randomUUID().toString(), leaseDuration, leaseDuration);
    }

    private RuntimeBrokerService restoredService(RuntimeBindingRepository registry, Duration leaseDuration) {
        var resolver = new HarnessSessionResolver() {
            public java.util.concurrent.CompletionStage<RuntimeScope> resolve(String harnessSessionId) {
                throw new AssertionError("Close must not resolve current authorization or mount");
            }
            public java.util.concurrent.CompletionStage<String> resolveTenant(String harnessSessionId) {
                return CompletableFuture.completedFuture(scope.getTenantId());
            }
        };
        return new RuntimeBrokerService(resolver, provisioner, transport, registry, sessions, executions,
                UUID.randomUUID().toString(), leaseDuration, leaseDuration);
    }

    private RuntimeBrokerService warmingService() {
        return new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope), provisioner, transport,
                bindings, sessions, executions, UUID.randomUUID().toString(), Duration.ofSeconds(30), Duration.ofSeconds(30));
    }

    private RuntimeBindingRecord ready() {
        return ready(bindings);
    }

    private RuntimeBindingRecord ready(RuntimeBindingRepository registry) {
        return ready(registry, request);
    }

    private RuntimeBindingRecord ready(RuntimeBindingRepository registry, RuntimeProvisionRequest provisionRequest) {
        var initial = registry.findOrCreate(provisionRequest);
        var claimed = registry.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(10));
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9999"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var handle = handle();
        var ready = registry.compareAndSet(claimed, claimed.withAttestation(lease, handle, Instant.now(), Instant.now()));
        provisioner.original = ready;
        return registry.releaseOperation(ready.getBindingId(), "setup", ready.getOperationGeneration());
    }

    private RuntimeSessionRecord candidate(RuntimeBindingRecord binding, String id) {
        return new RuntimeSessionRecord(new RuntimeSession("harness", id, "bootstrap", scope), binding.getBindingId(),
                binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
    }

    private RuntimeSessionRecord sharedCandidate(RuntimeBindingRecord binding, String harnessSessionId, String id) {
        return new RuntimeSessionRecord(new RuntimeSession(harnessSessionId, id, "bootstrap", sharedScope),
                binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
    }

    private RuntimeDrainReceipt receipt(RuntimeBindingRecord binding) {
        return new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                binding.getProvisionSeed().getProvisionRequestId(),
                binding.getResourceHandle() == null ? handle() : binding.getResourceHandle(), Instant.now());
    }

    private RuntimeResourceHandle handle() {
        return new RuntimeResourceHandle("local-process", 2, java.util.Map.of("resource", "original"));
    }

    private class Provider implements RuntimeProvisioner {
        RuntimeBindingRecord original;
        boolean registered;
        public Long registeredLocalPid(String requestId, String handleJson) {
            return registered && requestId.equals(original.getProvisionSeed().getProvisionRequestId())
                    && handleJson.equals(original.getResourceHandle().toJson()) ? 123L : null;
        }
        CompletableFuture<RuntimeDrainReceipt> stop;
        CompletableFuture<RuntimeObservation> observation;
        CompletableFuture<RuntimeResourceHandle> resource;
        boolean loseReply;
        boolean usable = true;
        int stops;
        int observations;
        int provisions;
        public String kind() { return "local-process"; }
        public boolean supportsStartupRecovery(RuntimeResourceHandle handle) { return handle != null; }
        public java.util.concurrent.CompletionStage<Void> recoverResources(RuntimeBindingRecord binding) {
            assertTrue(binding.hasStoppedWriters());
            return CompletableFuture.completedFuture(null);
        }
        public boolean supportsDrainedStop() { return true; }
        public RuntimeProvisionRequest createRequest(RuntimeScope scope, String id) { return request; }
        public java.util.concurrent.CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed, RuntimeResourceHandle known) { return resource; }
        boolean allowReprovision;
        public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            if (!allowReprovision) {
                return provision(request);
            }
            provisions++;
            return CompletableFuture.completedFuture(new RuntimeLease(seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:9998"), seed.getToken(), seed.getLeaseId(), seed.getEpoch()));
        }
        public java.util.concurrent.CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
            provisions++;
            throw new AssertionError("Close must not provision");
        }
        public java.util.concurrent.CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lease) {
            observations++;
            assertEquals(original.getProvisionSeed(), seed);
            if (observation != null) {
                return observation;
            }
            return CompletableFuture.completedFuture(RuntimeObservation.ready(handle, lease.getEndpoint(),
                    lease.getRuntimeInstanceId(), lease.getLeaseId(), lease.getEpoch()));
        }
        public boolean isUsable(RuntimeLease lease) { return usable; }
        public java.util.concurrent.CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
            assertEquals(original.getBindingId(), binding.getBindingId());
            assertEquals(original.getGeneration(), binding.getGeneration());
            assertTrue(binding.isDrainRequested());
            stops++;
            if (loseReply && stops == 1) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                        "workspace_close_stop_unconfirmed", "Lost stop reply", true));
            }
            return stop == null ? CompletableFuture.completedFuture(receipt(binding)) : stop;
        }
    }

    private static class Transport implements RuntimeTransport {
        int releases;
        int acquires;
        int attestations;
        boolean allowAcquire;
        boolean loseReleaseReply;
        RuntimeBrokerException releaseFailure;
        CompletableFuture<Boolean> releaseResponse;
        public java.util.concurrent.CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            assertTrue(allowAcquire, "Close must not attest or reacquire");
            attestations++;
            return CompletableFuture.completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(),
                    seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                    seed.getProvisionRequestId(), request.getStorageId()));
        }
        public java.util.concurrent.CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
            acquires++;
            if (allowAcquire) {
                return CompletableFuture.completedFuture(null);
            }
            throw new AssertionError("Close must not acquire");
        }
        public java.util.concurrent.CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session,
                java.util.Map<String, Object> operation) { throw new AssertionError("Close must not control"); }
        public java.util.concurrent.CompletionStage<java.util.Map<String, Object>> execute(RuntimeLease lease,
                RuntimeSession session, java.util.Map<String, Object> ref) { throw new AssertionError("Close must not execute"); }
        public java.util.concurrent.CompletionStage<java.util.Map<String, Object>> cancel(RuntimeLease lease,
                RuntimeSession session, java.util.Map<String, Object> ref) { throw new AssertionError("Idle close must not cancel"); }
        public java.util.concurrent.CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
            releases++;
            if (releaseResponse != null) {
                return releaseResponse;
            }
            if (releaseFailure != null) {
                return CompletableFuture.failedFuture(releaseFailure);
            }
            if (loseReleaseReply && releases == 1) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                        "runtime_session_release_failed", "Release reply was lost", true));
            }
            return CompletableFuture.completedFuture(true);
        }
    }

    private static JdbcDataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:close-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return source;
    }
}
