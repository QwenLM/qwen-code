package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.PublishToolResultRequest;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

@Timeout(30)
class ManagedLockScopeConcurrencyMySqlIT {
    private static final String TENANT = "scope-tenant";
    private static final String TOKEN = "a".repeat(32);
    private IsolatedManagedSchemaMySqlTestDatabase database;
    private ManagedSchemaJdbcTemplate jdbc;
    private TransactionTemplate transactions;
    private ManagedAgentStore agents;

    @BeforeEach
    void setUp() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
        jdbc = new ManagedSchemaJdbcTemplate(database.source());
        transactions = new TransactionTemplate(new DataSourceTransactionManager(database.source()));
        agents = VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                events -> {}, mock(JdbcManagedWorkspaceRegistry.class), new ManagedAgentProperties(), new SdkHarnessRules());
    }

    @AfterEach
    void close() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void answeredWatermarkDoesNotWaitForUnrelatedTenantPlacement() throws Exception {
        String session = transactions.execute(status -> agents.insertSessionCommand(TENANT, "CREATE_SESSION",
                "create", "digest", "qwen-code", "1", null, List.of(), null).sessionId());
        var admitted = transactions.execute(status -> agents.beginOperation(TENANT, session, OperationKind.CLOSE,
                "sha256:" + "d".repeat(64), "close", "close-digest").operation());
        var claimed = transactions.execute(status -> agents.claimOperation(TENANT, session, admitted.operationId(),
                "owner", Duration.ofMinutes(1)).orElseThrow());
        assertWithoutGuardWait("answered", "placement", () -> transactions.executeWithoutResult(status ->
                agents.markOperationAnswered(TENANT, session, claimed.operationId(), "owner", claimed.claimGeneration())));
        assertThat(jdbc.queryForObject("SELECT budget_exempt_attempt FROM ma_operation WHERE operation_id = ?",
                Integer.class, claimed.operationId())).isEqualTo(1);
        transactions.executeWithoutResult(status -> agents.markOperationAnswered(TENANT, session,
                claimed.operationId(), "other-owner", claimed.claimGeneration()));
        transactions.executeWithoutResult(status -> agents.markOperationAnswered(TENANT, session,
                claimed.operationId(), "owner", claimed.claimGeneration() - 1));
        jdbc.update("UPDATE ma_operation SET claim_until = 0 WHERE operation_id = ?", claimed.operationId());
        transactions.executeWithoutResult(status -> agents.markOperationAnswered(TENANT, session,
                claimed.operationId(), "owner", claimed.claimGeneration()));
        assertThat(jdbc.queryForObject("SELECT budget_exempt_attempt FROM ma_operation WHERE operation_id = ?",
                Integer.class, claimed.operationId())).isEqualTo(1);
    }

    @Test
    void ordinaryInlineToolResultDoesNotWaitForUnrelatedPublication() throws Exception {
        var journal = VerificationFixtures.managedSessionStore(jdbc);
        transactions.execute(status -> journal.acquireWriter(TENANT, "journal-session", TOKEN,
                new AcquireWriterRequest("workspace", "writer", 60_000L)));
        var request = new PublishToolResultRequest("workspace", "writer", 1, "result",
                "managed-tool-result-content", 1, 1, DigestUtils.sha256Hex(new byte[] {1}), "AQ==");
        assertWithoutGuardWait("inline-result", "publication", () -> transactions.executeWithoutResult(status ->
                journal.publishToolResult(TENANT, "journal-session", TOKEN, request)));
    }

    /**
     * Re-acquiring a writer inserts no stream or head row that already exists: a
     * duplicate insert holds its table's AUTO_INCREMENT primary-key tail until
     * commit, so another tenant's re-acquisition would queue on it (#20962).
     */
    @Test
    void writerReacquisitionDoesNotWaitForAnotherTenantsOpenReacquisition() throws Exception {
        var journal = VerificationFixtures.managedSessionStore(jdbc);
        var request = new AcquireWriterRequest("workspace", "writer", 60_000L);
        for (String tenant : List.of("tenant-a", "tenant-b")) {
            transactions.execute(status -> journal.acquireWriter(tenant, "session", TOKEN, request));
        }
        CountDownLatch acquired = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> open = executor.submit(() -> transactions.executeWithoutResult(status -> {
                journal.acquireWriter("tenant-b", "session", TOKEN, request);
                acquired.countDown();
                try {
                    assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
            }));
            assertThat(acquired.await(5, TimeUnit.SECONDS)).isTrue();
            Future<?> neighbour = executor.submit(() -> transactions.execute(status ->
                    journal.acquireWriter("tenant-a", "session", TOKEN, request)));
            boolean blocked;
            try {
                blocked = waitsForLock("writer-reacquire", neighbour);
            } finally {
                release.countDown();
            }
            open.get(5, TimeUnit.SECONDS);
            neighbour.get(5, TimeUnit.SECONDS);
            assertThat(blocked).as("another tenant's open re-acquisition must not hold this one").isFalse();
        } finally {
            release.countDown();
        }
    }

    @Test
    void lifecycleRenewDoesNotWaitForUnrelatedTenantPlacement() throws Exception {
        var fixture = new WorkspaceLifecycleStoreTest.Fixture(database.source());
        var operation = fixture.admit(OperationKind.CLOSE);
        assertWithoutGuardWait("lifecycle-renew", "placement", "tenant", () ->
                assertThat(fixture.transactions.<Boolean>execute(status -> fixture.store.renewLifecycleOperation(
                        "tenant", fixture.session, operation.operationId(), operation.leaseOwner(),
                        operation.claimGeneration(), Duration.ofSeconds(30)))).isTrue());
    }

    @Test
    void missingLifecycleSessionDoesNotMaterializeRoots() {
        var claim = transactions.execute(status -> agents.claimOperation(TENANT, "missing-session", "missing-operation",
                "owner", Duration.ofSeconds(30)));
        assertThat(claim).isEmpty();
        Boolean renewed = transactions.execute(status -> agents.renewLifecycleOperation(TENANT, "missing-session",
                "missing-operation", "owner", 1, Duration.ofSeconds(30)));
        assertThat(renewed).isFalse();
        transactions.executeWithoutResult(status -> agents.markOperationAnswered(TENANT, "missing-session",
                "missing-operation", "owner", 1));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head", Long.class)).isZero();
    }

    @ParameterizedTest
    @ValueSource(strings = {"retry", "block", "fail"})
    void clearedClaimCannotAuthorizeThroughAnOlderRepeatableReadSnapshot(String action) throws Exception {
        var fixture = new WorkspaceLifecycleStoreTest.Fixture(database.source());
        var operation = fixture.admit(OperationKind.CLOSE);
        var authority = new RuntimeLifecycleAuthority(operation.operationId(), operation.claimGeneration());
        try (Connection readView = database.source().getConnection()) {
            readView.setTransactionIsolation(Connection.TRANSACTION_REPEATABLE_READ);
            readView.setAutoCommit(false);
            try (var snapshot = readView.prepareStatement("SELECT claim_lease_until FROM ma_session_head"
                    + " WHERE head_kind = 'HARNESS' AND tenant_id = 'tenant' AND harness_session_id = ?")) {
                snapshot.setString(1, fixture.session);
                try (var rows = snapshot.executeQuery()) {
                    assertThat(rows.next()).isTrue();
                    assertThat(rows.getLong(1)).isGreaterThan(System.currentTimeMillis());
                }
            }
            fixture.transactions.executeWithoutResult(status -> {
                switch (action) {
                    case "retry" -> fixture.store.retryOperation("tenant", fixture.session, operation.operationId(),
                            operation.leaseOwner(), operation.claimGeneration(), System.currentTimeMillis() + 1_000);
                    case "block" -> fixture.store.blockLifecycleOperation("tenant", fixture.session, operation.operationId(),
                            operation.leaseOwner(), operation.claimGeneration(), "blocked", System.currentTimeMillis() + 1_000);
                    case "fail" -> assertThat(fixture.store.failOperation("tenant", fixture.session, operation.operationId(),
                            operation.leaseOwner(), operation.claimGeneration(), "failed")).isTrue();
                    default -> throw new IllegalArgumentException(action);
                }
            });
            assertThat(jdbc.queryForObject("SELECT claim_lease_until FROM ma_session_head WHERE head_kind = 'HARNESS'"
                    + " AND tenant_id = 'tenant' AND harness_session_id = ?", Long.class, fixture.session)).isNull();
            JdbcRuntimeBindingRepository.lockPlacementDomain(readView, "tenant");
            assertThatThrownBy(() -> RuntimeAdmissionFences.requireHarnessAdmission(readView, fixture.scope(),
                    fixture.session, authority))
                    .as("cleared " + action + " claim cannot be accepted from an old read view")
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            failure -> assertThat(failure.getCode()).isEqualTo("runtime_admission_closed"));
            readView.rollback();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"retry", "block"})
    void admittedAuthorityHoldsItsMirrorUntilTheAdmissionTransactionEnds(String action) throws Exception {
        var fixture = new WorkspaceLifecycleStoreTest.Fixture(database.source());
        var operation = fixture.admit(OperationKind.CLOSE);
        var authority = new RuntimeLifecycleAuthority(operation.operationId(), operation.claimGeneration());
        try (Connection admission = database.source().getConnection(); var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            admission.setAutoCommit(false);
            JdbcRuntimeBindingRepository.lockPlacementDomain(admission, "tenant");
            RuntimeAdmissionFences.requireHarnessAdmission(admission, fixture.scope(), fixture.session, authority);
            Future<?> mutation = executor.submit(() -> fixture.transactions.executeWithoutResult(status -> {
                if ("retry".equals(action)) {
                    fixture.store.retryOperation("tenant", fixture.session, operation.operationId(),
                            operation.leaseOwner(), operation.claimGeneration(), System.currentTimeMillis() + 1_000);
                } else {
                    fixture.store.blockLifecycleOperation("tenant", fixture.session, operation.operationId(),
                            operation.leaseOwner(), operation.claimGeneration(), "blocked", System.currentTimeMillis() + 1_000);
                }
            }));
            boolean blocked;
            try {
                blocked = waitsForLock("admission-mirror-" + action, mutation);
            } finally {
                admission.rollback();
            }
            mutation.get(5, TimeUnit.SECONDS);
            assertThat(blocked).as("claim mirror mutation must wait for an admitted authority transaction").isTrue();
            assertThat(jdbc.queryForObject("SELECT claim_lease_until FROM ma_session_head WHERE head_kind = 'HARNESS'"
                    + " AND tenant_id = 'tenant' AND harness_session_id = ?", Long.class, fixture.session)).isNull();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"LOCAL", "SSH_LOCAL"})
    void physicalRecoveryKeysKeepTheirOriginalFenceSemantics(String kind) {
        storageWriters(false);
        jdbc.update("UPDATE ma_storage SET storage_kind = ?", kind);
        jdbc.update("UPDATE ma_storage_owner SET storage_kind = ?", kind);
        String readyKey = transactions.execute(status -> "LOCAL".equals(kind)
                ? LocalStorageOwners.key(jdbc, TENANT, "storage")
                : JdbcWorkspaceExecutionStore.storageKey(jdbc, TENANT, "storage", LockMode.UPDATE));
        assertThat(readyKey).isEqualTo("d".repeat(64));
        jdbc.update(fenceSql("physical"));
        if ("LOCAL".equals(kind)) {
            String recoveryKey = transactions.execute(status -> LocalStorageOwners.key(jdbc, TENANT, "storage"));
            assertThat(recoveryKey).isEqualTo(readyKey);
        } else {
            assertThatThrownBy(() -> transactions.execute(status ->
                    JdbcWorkspaceExecutionStore.storageKey(jdbc, TENANT, "storage", LockMode.UPDATE)))
                    .isInstanceOf(RuntimeBrokerException.class);
        }
        assertThatThrownBy(() -> transactions.executeWithoutResult(status ->
                WorkspaceMigrationAdmission.requirePhysicalOpenForAdmission(jdbc, TENANT, "storage")))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        failure -> assertThat(failure.getCode()).isEqualTo("workspace_unavailable"));
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void ordinaryCommitsSharingStorageDoNotWaitForEachOther(boolean distinctAliases) throws Exception {
        var journal = storageWriters(distinctAliases);
        CountDownLatch firstCommitted = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> first = executor.submit(() -> transactions.executeWithoutResult(status -> {
                journal.commit(TENANT, "storage-a", TOKEN, JournalLockContractTest.genesis());
                firstCommitted.countDown();
                try {
                    assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
            }));
            assertThat(firstCommitted.await(5, TimeUnit.SECONDS)).isTrue();
            Future<?> second = executor.submit(() -> transactions.executeWithoutResult(status ->
                    journal.commit(TENANT, "storage-b", TOKEN, JournalLockContractTest.genesis())));
            boolean blocked;
            try {
                blocked = waitsForLock("shared-storage-commit", second);
            } finally {
                release.countDown();
            }
            first.get(5, TimeUnit.SECONDS);
            second.get(5, TimeUnit.SECONDS);
            assertThat(blocked).as("unrelated Session commits do not lock shared storage").isFalse();
        } finally {
            release.countDown();
        }
    }

    @ParameterizedTest
    @CsvSource({"alias, commit", "physical, commit", "alias, tool-result", "physical, tool-result"})
    void ordinaryJournalDoesNotWaitForStorageMetadata(String domain, String route) throws Exception {
        var journal = storageWriters(false);
        try (var blocker = database.source().getConnection(); var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            blocker.setAutoCommit(false);
            String sql = "alias".equals(domain)
                    ? "SELECT storage_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ? FOR UPDATE"
                    : "SELECT physical_id FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE";
            try (var statement = blocker.prepareStatement(sql)) {
                statement.setString(1, "alias".equals(domain) ? TENANT : "d".repeat(64));
                if ("alias".equals(domain)) {
                    statement.setString(2, "storage");
                }
                try (var rows = statement.executeQuery()) {
                    assertThat(rows.next()).isTrue();
                    assertThat(rows.next()).isFalse();
                }
            }
            var operation = executor.submit(() -> transactions.execute(status -> "commit".equals(route)
                    ? journal.commit(TENANT, "storage-a", TOKEN, JournalLockContractTest.genesis())
                    : journal.publishToolResult(TENANT, "storage-a", TOKEN,
                            new PublishToolResultRequest("workspace", "writer", 1, "result",
                                    "managed-tool-result-content", 1, 1, DigestUtils.sha256Hex(new byte[] {1}), "AQ=="))));
            boolean blocked;
            try {
                blocked = waitsForLock(route + "-" + domain, operation);
            } finally {
                blocker.rollback();
            }
            assertThat(operation.get(5, TimeUnit.SECONDS)).isNotNull();
            assertThat(blocked).as("ordinary %s does not lock %s metadata", route, domain).isFalse();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"alias", "physical"})
    void metadataUpdatesDoNotWaitForJournalAndCommittedFencesStillReject(String domain) throws Exception {
        var journal = storageWriters(false);
        CountDownLatch admitted = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> reader = executor.submit(() -> transactions.executeWithoutResult(status -> {
                journal.commit(TENANT, "storage-a", TOKEN, JournalLockContractTest.genesis());
                admitted.countDown();
                try {
                    assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
            }));
            assertThat(admitted.await(5, TimeUnit.SECONDS)).isTrue();
            Future<?> writer = executor.submit(() -> transactions.executeWithoutResult(status ->
                    jdbc.update("alias".equals(domain)
                            ? "UPDATE ma_storage SET gmt_modified = 1 WHERE storage_id = 'storage'"
                            : "UPDATE ma_storage_owner SET member_count = member_count + 1 WHERE storage_id = 'storage'")));
            boolean blocked;
            try {
                blocked = waitsForLock(domain + "-mutation", writer);
            } finally {
                release.countDown();
            }
            reader.get(5, TimeUnit.SECONDS);
            writer.get(5, TimeUnit.SECONDS);
            assertThat(blocked).as("metadata updates do not wait for the journal transaction").isFalse();
            jdbc.update(fenceSql(domain));
            assertThatThrownBy(() -> transactions.executeWithoutResult(status ->
                    WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, TENANT, "storage")))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            failure -> assertThat(failure.getCode()).isEqualTo("workspace_unavailable"));
            if ("alias".equals(domain)) {
                var committed = transactions.execute(status -> journal.commit(TENANT, "storage-b", TOKEN,
                        JournalLockContractTest.genesis()));
                assertThat(committed).isNotNull();
            } else {
                assertThatThrownBy(() -> transactions.execute(status -> journal.commit(TENANT, "storage-b", TOKEN,
                        JournalLockContractTest.genesis())))
                        .isInstanceOfSatisfying(RuntimeBrokerException.class,
                                failure -> assertThat(failure.getCode()).isEqualTo("workspace_unavailable"));
            }
        } finally {
            release.countDown();
        }
    }

    /**
     * The Session-scoped read admission behind action responses: two Sessions
     * on one storage share it, and a fence writer still waits for it.
     */
    @Test
    void sessionScopedReadAdmissionSharesStorageAndHoldsOffTheFence() throws Exception {
        storageWriters(false);
        CountDownLatch admitted = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> reader = executor.submit(() -> transactions.executeWithoutResult(status -> {
                WorkspaceMigrationAdmission.requireSessionOpenForAdmission(jdbc, TENANT, "storage-a");
                admitted.countDown();
                try {
                    assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
            }));
            assertThat(admitted.await(5, TimeUnit.SECONDS)).isTrue();
            Future<?> neighbour = executor.submit(() -> transactions.executeWithoutResult(status ->
                    WorkspaceMigrationAdmission.requireSessionOpenForAdmission(jdbc, TENANT, "storage-b")));
            boolean neighbourBlocked;
            boolean fenceBlocked;
            Future<?> fence;
            try {
                neighbourBlocked = waitsForLock("session-read-admission", neighbour);
                fence = executor.submit(() -> transactions.executeWithoutResult(status -> jdbc.update(fenceSql("alias"))));
                fenceBlocked = waitsForLock("session-read-fence", fence);
            } finally {
                release.countDown();
            }
            reader.get(5, TimeUnit.SECONDS);
            neighbour.get(5, TimeUnit.SECONDS);
            fence.get(5, TimeUnit.SECONDS);
            assertThat(neighbourBlocked).as("Sessions sharing storage share read admission").isFalse();
            assertThat(fenceBlocked).as("the fence writer waits for the admitted reader").isTrue();
        } finally {
            release.countDown();
        }
    }

    /**
     * A held guard or Session root keeps a record lock alone (#21129): other
     * existing rows, and new rows on either side of the held key, proceed.
     */
    @ParameterizedTest
    @CsvSource({"REPEATABLE_READ, placement", "REPEATABLE_READ, publication", "REPEATABLE_READ, root",
            "READ_COMMITTED, placement", "READ_COMMITTED, publication", "READ_COMMITTED, root"})
    void heldRowLocksItsRecordAlone(String isolation, String kind) throws Exception {
        var locking = isolated(isolation, database.source());
        for (String key : List.of("key-1", "key-3")) {
            locking.executeWithoutResult(status -> lockRow(jdbc, kind, key));
        }
        CountDownLatch held = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> holder = executor.submit(() -> locking.executeWithoutResult(status -> {
                lockRow(jdbc, kind, "key-1");
                held.countDown();
                awaitRelease(release);
            }));
            assertThat(held.await(5, TimeUnit.SECONDS)).isTrue();
            try {
                assertThat(jdbc.queryForList("SELECT LOCK_MODE FROM performance_schema.data_locks"
                        + " WHERE OBJECT_SCHEMA = DATABASE() AND LOCK_TYPE = 'RECORD'", String.class))
                        .as("the holder keeps record locks only").isNotEmpty().containsOnly("X,REC_NOT_GAP");
                for (String key : List.of("key-0", "key-2", "key-3")) {
                    Future<?> other = executor.submit(() -> locking.executeWithoutResult(status -> lockRow(jdbc, kind, key)));
                    assertThat(waitsForLock(kind + "-" + key, other)).as(key + " proceeds beside the held key").isFalse();
                }
                Future<?> same = executor.submit(() -> locking.executeWithoutResult(status -> lockRow(jdbc, kind, "key-1")));
                assertThat(waitsForLock(kind + "-same", same)).as("the same key waits").isTrue();
                release.countDown();
                same.get(5, TimeUnit.SECONDS);
            } finally {
                release.countDown();
            }
            holder.get(5, TimeUnit.SECONDS);
        }
    }

    /**
     * Concurrent first callers all find one key missing before any inserts.
     * Under READ COMMITTED, four concurrent callers serialize on the new row
     * through the cold-path upsert without S -> X upgrade deadlocks. Under
     * REPEATABLE READ, two callers gap-lock each miss, so one is a deadlock
     * victim, named as retryable, and its retry finds the row (#21129).
     */
    @ParameterizedTest
    @CsvSource({"REPEATABLE_READ, placement", "REPEATABLE_READ, publication", "REPEATABLE_READ, root",
            "READ_COMMITTED, placement", "READ_COMMITTED, publication", "READ_COMMITTED, root"})
    void concurrentFirstCreationIsBoundedAndRetryable(String isolation, String kind) throws Exception {
        int concurrency = "READ_COMMITTED".equals(isolation) ? 4 : 2;
        DataSource source = pausedAfterFirstProbes(database.source(), new CyclicBarrier(concurrency));
        var probing = new ManagedSchemaJdbcTemplate(source);
        var locking = isolated(isolation, source);
        List<Throwable> failures = new ArrayList<>();
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            List<Future<?>> callers = new ArrayList<>();
            for (int index = 0; index < concurrency; index++) {
                callers.add(executor.submit(() -> locking.executeWithoutResult(status -> lockRow(probing, kind, "key-1"))));
            }
            for (Future<?> caller : callers) {
                try {
                    caller.get(10, TimeUnit.SECONDS);
                } catch (ExecutionException failure) {
                    failures.add(failure.getCause());
                }
            }
        }
        if ("READ_COMMITTED".equals(isolation)) {
            assertThat(failures).isEmpty();
        } else {
            assertThat(failures).singleElement().satisfies(failure -> assertThat(JournalFencing.deadlockVictim(failure)
                    || failure instanceof ManagedAgentException refusal
                            && "tenant_guard_contended".equals(refusal.getCode())).as(failure.toString()).isTrue());
            locking.executeWithoutResult(status -> lockRow(probing, kind, "key-1"));
        }
        assertThat("root".equals(kind)
                ? jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND session_id = 'key-1'"
                        + " AND is_publication_retention_registered = 1", Long.class, TENANT)
                : jdbc.queryForObject("SELECT COUNT(*) FROM ma_tenant_guard WHERE tenant_id = 'key-1'", Long.class))
                .isEqualTo(1);
    }

    /**
     * A tenant guard and its local-storage host sentinel are adjacent keys in the
     * unique business-key index. Acquiring them in sorted order keeps concurrent
     * cold inserts from forming the record/gap lock cycle that deadlocked
     * concurrent first workspace creation.
     */
    @Test
    void concurrentTenantAndHostSentinelColdCreationDoesNotDeadlock() throws Exception {
        var identity = new StorageIdentityReader.Identity("/workspace", "test-host", "1", "1", "1970-01-01T00:00:00Z");
        DataSource source = pausedAfterFirstProbes(database.source(), new CyclicBarrier(2));
        var probing = new ManagedSchemaJdbcTemplate(source);
        var locking = isolated("READ_COMMITTED", source);
        List<Throwable> failures = new ArrayList<>();
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            List<Future<?>> callers = List.of(
                    executor.submit(() -> locking.executeWithoutResult(status ->
                            LocalStorageOwners.lockGuards(probing, TENANT, identity))),
                    executor.submit(() -> locking.executeWithoutResult(status ->
                            LocalStorageOwners.lockGuards(probing, TENANT, identity))));
            for (Future<?> caller : callers) {
                try {
                    caller.get(10, TimeUnit.SECONDS);
                } catch (ExecutionException failure) {
                    failures.add(failure.getCause());
                }
            }
        }
        assertThat(failures).isEmpty();
        assertThat(jdbc.queryForList("SELECT tenant_id FROM ma_tenant_guard"
                + " WHERE guard_domain = 'placement' AND tenant_id IN (?, ?)", String.class,
                TENANT, "local-storage-host/test-host"))
                .containsExactlyInAnyOrder(TENANT, "local-storage-host/test-host");
    }

    /**
     * Creating and holding the very first row on an empty table under READ COMMITTED
     * acquires only a record lock and does not block an independent tenant or Session.
     */
    @ParameterizedTest
    @CsvSource({"placement", "publication", "root"})
    void firstCreationOnEmptyTableDoesNotBlockDistinctKeys(String kind) throws Exception {
        var locking = isolated("READ_COMMITTED", database.source());
        CountDownLatch held = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> holder = executor.submit(() -> locking.executeWithoutResult(status -> {
                lockRow(jdbc, kind, "key-a");
                held.countDown();
                awaitRelease(release);
            }));
            assertThat(held.await(5, TimeUnit.SECONDS)).isTrue();
            try {
                assertThat(jdbc.queryForList("SELECT LOCK_MODE FROM performance_schema.data_locks"
                        + " WHERE OBJECT_SCHEMA = DATABASE() AND LOCK_TYPE = 'RECORD'", String.class))
                        .as("first creation on an empty table holds record locks only")
                        .isNotEmpty().containsOnly("X,REC_NOT_GAP");
                Future<?> other = executor.submit(() -> locking.executeWithoutResult(status -> lockRow(jdbc, kind, "key-b")));
                assertThat(waitsForLock(kind + "-empty-distinct", other))
                        .as("independent key proceeds on an empty table").isFalse();
                other.get(5, TimeUnit.SECONDS);
            } finally {
                release.countDown();
            }
            holder.get(5, TimeUnit.SECONDS);
        }
    }

    private static void lockRow(ManagedSchemaJdbcTemplate jdbc, String kind, String key) {
        switch (kind) {
            case "placement" -> JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, key);
            case "publication" -> ToolPublicationRetentionStore.lockTenant(jdbc, key);
            default -> ToolPublicationRetentionStore.lockSessionRoot(jdbc, TENANT, key);
        }
    }

    private static TransactionTemplate isolated(String isolation, DataSource source) {
        var template = new TransactionTemplate(new DataSourceTransactionManager(source));
        template.setIsolationLevel(Isolation.valueOf(isolation).value());
        return template;
    }

    private static void awaitRelease(CountDownLatch release) {
        try {
            assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(error);
        }
    }

    // Holds the first lock-first probes until all callers have run, so all callers miss before any inserts.
    private static DataSource pausedAfterFirstProbes(DataSource source, CyclicBarrier probes) {
        int parties = probes.getParties();
        AtomicInteger arrivals = new AtomicInteger();
        return new DelegatingDataSource(source) {
            @Override
            public Connection getConnection() throws SQLException {
                Connection connection = super.getConnection();
                return (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[] {Connection.class},
                        (proxy, method, args) -> {
                            Object result = invoke(method, connection, args);
                            if (!(result instanceof PreparedStatement statement)
                                    || !((String) args[0]).startsWith("SELECT tenant_id FROM ma_tenant_guard")
                                            && !((String) args[0]).startsWith("SELECT is_publication_retention_registered")) {
                                return result;
                            }
                            return Proxy.newProxyInstance(PreparedStatement.class.getClassLoader(),
                                    new Class<?>[] {PreparedStatement.class}, (prepared, call, values) -> {
                                        Object value = invoke(call, statement, values);
                                        if ("executeQuery".equals(call.getName()) && arrivals.getAndIncrement() < parties) {
                                            probes.await(5, TimeUnit.SECONDS);
                                        }
                                        return value;
                                    });
                        });
            }
        };
    }

    private static Object invoke(Method method, Object target, Object[] args) throws Throwable {
        try {
            return method.invoke(target, args);
        } catch (InvocationTargetException error) {
            throw error.getCause();
        }
    }

    private String fenceSql(String domain) {
        return "alias".equals(domain)
                ? "UPDATE ma_storage SET fence_operation_id = 'fence' WHERE storage_id = 'storage'"
                : "UPDATE ma_storage_owner SET mount_state = 'FENCED' WHERE physical_id = '" + "d".repeat(64) + "'";
    }

    private JdbcManagedSessionStore storageWriters(boolean distinctAliases) {
        var journal = VerificationFixtures.managedSessionStore(jdbc);
        for (String session : List.of("storage-a", "storage-b")) {
            transactions.execute(status -> journal.acquireWriter(TENANT, session, TOKEN,
                    new AcquireWriterRequest("workspace", "writer", 60_000L)));
        }
        String physical = "d".repeat(64);
        for (String alias : distinctAliases ? List.of("storage", "storage-other") : List.of("storage")) {
            jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id,"
                            + " storage_kind, registration_state, registration_revision, registration_json)"
                            + " VALUES (?, ?, ?, 'LOCAL', 'REGISTERED', 1, '{}')",
                    TENANT, alias, physical);
        }
        jdbc.update("INSERT INTO ma_storage_owner (physical_id, storage_kind, tenant_id, storage_id, mount_state)"
                + " VALUES (?, 'LOCAL', ?, 'storage', 'READY')", physical, TENANT);
        jdbc.update("UPDATE ma_session SET workspace_storage_id = 'storage' WHERE tenant_id = ?", TENANT);
        if (distinctAliases) {
            jdbc.update("UPDATE ma_session SET workspace_storage_id = 'storage-other' WHERE tenant_id = ? AND session_id = 'storage-b'", TENANT);
        }
        return journal;
    }

    private void assertWithoutGuardWait(String label, String domain, Runnable operation) throws Exception {
        assertWithoutGuardWait(label, domain, TENANT, operation);
    }

    private void assertWithoutGuardWait(String label, String domain, String tenant, Runnable operation) throws Exception {
        try (Connection blocker = database.source().getConnection(); var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            blocker.setAutoCommit(false);
            if ("placement".equals(domain)) {
                JdbcRuntimeBindingRepository.lockPlacementDomain(blocker, tenant);
            } else {
                new TransactionTemplate(new DataSourceTransactionManager(database.source())).executeWithoutResult(status ->
                        ToolPublicationRetentionStore.lockTenant(jdbc, tenant));
                try (var lock = blocker.prepareStatement("SELECT tenant_id FROM ma_tenant_guard WHERE tenant_id = ? AND guard_domain = ? FOR UPDATE")) {
                    lock.setString(1, tenant);
                    lock.setString(2, domain);
                    lock.executeQuery().close();
                }
            }
            Future<?> invocation = executor.submit(operation);
            boolean blocked;
            try {
                blocked = waitsForLock(label, invocation);
            } finally {
                blocker.rollback();
            }
            invocation.get(5, TimeUnit.SECONDS);
            assertThat(blocked).as(label + " should complete while an unrelated tenant guard remains held").isFalse();
        }
    }

    private boolean waitsForLock(String label, Future<?> invocation) throws Exception {
        try {
            invocation.get(2, TimeUnit.SECONDS);
            System.out.println("LOCK_SCOPE_PROBE label=" + label + " completed_while_guard_held=true");
            return false;
        } catch (TimeoutException timeout) {
            var locks = jdbc.queryForList("SELECT r.OBJECT_NAME, r.INDEX_NAME FROM performance_schema.data_lock_waits w"
                    + " JOIN performance_schema.data_locks r ON w.REQUESTING_ENGINE_LOCK_ID = r.ENGINE_LOCK_ID");
            System.out.println("LOCK_SCOPE_PROBE label=" + label + " completed_while_guard_held=false locks=" + locks);
            assertThat(locks).as("the operation is observably waiting on an InnoDB lock").isNotEmpty();
            return true;
        }
    }
}
