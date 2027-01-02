package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkspaceProvisioner;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Re-acquiring an established head skips the tenant guards (#20962): the
 * Session root and head order it against retirement, and external storage
 * keeps the guards because its execution membership locks the owner row
 * before the Session row.
 */
@Timeout(60)
class WriterReacquisitionGuardsMySqlIT {
    private static final String TENANT = "tenant";
    private static final String TOKEN = "t".repeat(32);
    private IsolatedManagedSchemaMySqlTestDatabase database;
    private ManagedSchemaJdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private TransactionTemplate transactions;
    private JdbcManagedSessionStore sessions;

    @BeforeEach
    void setUp() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
        jdbc = new ManagedSchemaJdbcTemplate(database.source());
        manager = new DataSourceTransactionManager(database.source());
        transactions = new TransactionTemplate(manager);
        sessions = VerificationFixtures.managedSessionStore(jdbc);
    }

    @AfterEach
    void close() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void reacquisitionQueuedBehindARetirementIsRefused() throws Exception {
        sealed("retiring");
        var locked = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var retirement = pool.submit(() -> transactions.executeWithoutResult(status -> {
                ToolPublicationRetentionStore.lockDeletion(jdbc, TENANT, "retiring");
                locked.countDown();
                await(release);
                ToolPublicationRetentionStore.retire(jdbc, TENANT, "retiring", "delete-1");
            }));
            assertThat(locked.await(5, TimeUnit.SECONDS)).isTrue();
            var acquisition = pool.submit(() -> transactions.execute(status ->
                    sessions.acquireWriter(TENANT, "retiring", TOKEN, request("writer-2"))));
            try {
                assertThatThrownBy(() -> acquisition.get(500, TimeUnit.MILLISECONDS)).isInstanceOf(TimeoutException.class);
            } finally {
                release.countDown();
            }
            retirement.get(10, TimeUnit.SECONDS);
            assertThatThrownBy(() -> acquisition.get(10, TimeUnit.SECONDS)).cause()
                    .isInstanceOf(ManagedAgentException.class)
                    .extracting("code").isEqualTo("tool_output_session_retired");
        }
    }

    @Test
    void retirementQueuedBehindAReacquisitionSeesTheWriter() throws Exception {
        sealed("busy");
        var acquired = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var acquisition = pool.submit(() -> transactions.execute(status -> {
                var grant = sessions.acquireWriter(TENANT, "busy", TOKEN, request("writer-2"));
                acquired.countDown();
                await(release);
                return grant;
            }));
            assertThat(acquired.await(5, TimeUnit.SECONDS)).isTrue();
            var retirement = pool.submit(() -> transactions.executeWithoutResult(status -> {
                ToolPublicationRetentionStore.lockDeletion(jdbc, TENANT, "busy");
                ToolPublicationRetentionStore.retire(jdbc, TENANT, "busy", "delete-1");
            }));
            try {
                assertThatThrownBy(() -> retirement.get(500, TimeUnit.MILLISECONDS)).isInstanceOf(TimeoutException.class);
            } finally {
                release.countDown();
            }
            assertThat(acquisition.get(10, TimeUnit.SECONDS).writerGeneration()).isEqualTo(2);
            assertThatThrownBy(() -> retirement.get(10, TimeUnit.SECONDS)).cause()
                    .isInstanceOf(ManagedAgentException.class)
                    .extracting("code").isEqualTo("managed_session_writer_active");
        }
    }

    /**
     * Membership takes placement, then the owner row exclusively, then the
     * Session row; a re-acquisition that skipped placement would hold the
     * Session row and wait for the owner row, which deadlocks.
     */
    @Test
    void externalStorageReacquisitionWaitsForMembershipInsteadOfDeadlocking() throws Exception {
        var external = externalSession();
        transactions.execute(status -> sessions.acquireWriter(TENANT, "harness", TOKEN,
                new AcquireWriterRequest("workspace", "writer", 60_000L)));
        String physical = jdbc.queryForObject("SELECT physical_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?",
                String.class, TENANT, "workspace");
        var ownerLocked = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(3)) {
            var ownerHolder = pool.submit(() -> transactions.executeWithoutResult(status -> {
                jdbc.queryForList("SELECT physical_id FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE", physical);
                ownerLocked.countDown();
                await(release);
            }));
            try {
                assertThat(ownerLocked.await(5, TimeUnit.SECONDS)).isTrue();
                var membership = pool.submit(() -> external.ownership().isHeld(external.context(), external.member(),
                        external.binding(), external.bindings()));
                awaitLockWaits(1);
                var reacquisition = pool.submit(() -> transactions.execute(status -> sessions.acquireWriter(TENANT,
                        "harness", TOKEN, new AcquireWriterRequest("workspace", "writer", 60_000L))));
                awaitLockWaits(2);
                release.countDown();
                ownerHolder.get(10, TimeUnit.SECONDS);
                assertThatCode(() -> membership.get(10, TimeUnit.SECONDS)).doesNotThrowAnyException();
                assertThat(reacquisition.get(10, TimeUnit.SECONDS).writerGeneration()).isEqualTo(1);
            } finally {
                release.countDown();
            }
        }
    }

    private void sealed(String session) {
        var grant = transactions.execute(status -> sessions.acquireWriter(TENANT, session, TOKEN, request("writer-1")));
        transactions.execute(status -> sessions.sealWriter(TENANT, session, TOKEN,
                new SealWriterRequest("workspace", "writer-1", grant.writerGeneration())));
    }

    private static AcquireWriterRequest request(String writer) {
        return new AcquireWriterRequest("workspace", writer, 60_000L);
    }

    private void awaitLockWaits(int waits) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (jdbc.queryForObject("SELECT COUNT(*) FROM performance_schema.data_lock_waits", Long.class) < waits) {
            assertThat(System.nanoTime()).as("%d InnoDB lock waits", waits).isLessThan(deadline);
            Thread.sleep(20);
        }
    }

    private static void await(CountDownLatch latch) {
        try {
            assertThat(latch.await(10, TimeUnit.SECONDS)).isTrue();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(error);
        }
    }

    private record External(JdbcWorkspaceExecutionStore ownership, ContextBinding context, RuntimeSessionRecord member,
            RuntimeBindingRecord binding, JdbcRuntimeBindingRepository bindings) {
    }

    /** The ExternalWorkspaceOwnershipTest fixture: one EXTERNAL Workspace, its attested binding and READY member. */
    private External externalSession() throws Exception {
        var source = database.source();
        var registrations = new ExternalStorageRegistrationStore(jdbc, manager);
        registrations.registerExternalStorage(TENANT, "register", new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("provider", "physical", 7),
                new ExternalStorageRegistration.StorageAlias("workspace", "/aliases/workspace", "/remote/workspace", null)));
        new ExternalWorkspaceMaterializationStore(jdbc, manager).materialize(TENANT, "workspace", "Name", "actor", "materialize", null);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id,"
                + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                + " workspace_config_ref, workspace_policy_ref, tool_profile, creator_actor_key)"
                + " VALUES (?, 'harness', 'qwen-code', 1, 1, 'workspace', 1, 'workspace', '.', ?, 1, ?, ?, ?, 'actor')",
                TENANT, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF, "hosted-workspace-external-files/1");
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("owner-test", new byte[32]));
        var scope = new RuntimeScope(TENANT, "workspace", "1", "/remote/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", ExternalWorkspaceProvisioner.KIND, "workspace");
        var created = bindings.claimOperation(bindings.findOrCreate(request).getBindingId(), "provisioner", Duration.ofMinutes(1));
        ExternalRuntimeClient noNetwork = new ExternalRuntimeClient() {
            @Override
            public CompletionStage<Map<String, Object>> provision(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No allocation in ownership fixture"));
            }

            @Override
            public CompletionStage<Map<String, Object>> observe(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No observation in ownership fixture"));
            }

            @Override
            public CompletionStage<Map<String, Object>> reattach(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No reattach in ownership fixture"));
            }
        };
        RuntimeBindingRecord binding;
        try (var provider = new ExternalWorkspaceProvisioner(noNetwork, registrations, "provider", Duration.ofSeconds(5), null)) {
            var handle = provider.ensureResource(request, created.getProvisionSeed(), null).toCompletableFuture().get();
            var seed = created.getProvisionSeed();
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:19219"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            binding = bindings.compareAndSet(created, created.withAttestation(lease, handle, Instant.now(), Instant.now()));
        }
        binding = bindings.releaseOperation(binding.getBindingId(), binding.getOperationOwner(), binding.getOperationGeneration());
        var runtimeSessions = new JdbcRuntimeSessionRepository(source);
        var member = runtimeSessions.findOrCreate(new RuntimeSessionRecord(new RuntimeSession("harness", "runtime-session",
                "bootstrap", binding.getRequest().getScope()), binding.getBindingId(), binding.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        member = runtimeSessions.compareAndSet(member, member.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        var context = new ContextBinding(TENANT, "workspace", 1, "workspace", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        return new External(new JdbcWorkspaceExecutionStore(jdbc, manager), context, member, binding, bindings);
    }
}
