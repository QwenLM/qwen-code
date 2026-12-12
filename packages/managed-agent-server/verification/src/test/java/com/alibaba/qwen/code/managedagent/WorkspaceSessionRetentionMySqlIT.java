package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RenewWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedToolResultStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationRetentionStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.assertThrows;

class WorkspaceSessionRetentionMySqlIT {
    private static final String OWNER = "owner";
    private static final String ACTOR_DIGEST = "a".repeat(64);
    private static final String TOKEN = "mysql-retention-writer-token-00000000";
    private DriverManagerDataSource source;
    private JdbcTemplate jdbc;
    private JdbcTemplate admin;
    private String schema;
    private TransactionTemplate transactions;
    private final ObjectMapper mapper = new ObjectMapper();

    @BeforeEach
    void setup() {
        String url = required("mysql.url");
        if (!url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = required("mysql.user");
        String password = System.getProperty("mysql.password", "");
        admin = new ManagedSchemaJdbcTemplate(new DriverManagerDataSource(url, user, password));
        schema = "workspace_retention_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        source = new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
    }

    @AfterEach
    void removeTestSchema() {
        if (admin != null && schema != null) {
            admin.execute("DROP DATABASE IF EXISTS " + schema);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"UPDATE ma_session SET status = 'CLOSED'", "session.unarchived"})
    void unarchiveRollsBackItsCommandStateAndEvents(String failureSql) {
        var store = store(Clock.systemUTC());
        String tenant = "rollback";
        String session = closed(store, tenant, false);
        transaction(() -> store.beginWorkspaceLifecycle(tenant, session, OperationKind.ARCHIVE,
                OWNER, ACTOR_DIGEST, "archive", "archive-digest", false));
        var fault = faultStore(failureSql);
        assertThatThrownBy(() -> transaction(() -> fault.unarchiveWorkspaceSession(tenant, session,
                OWNER, "scoped-key", "digest"))).isInstanceOf(IllegalStateException.class);
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("ARCHIVED");
        assertThat(count("ma_request_receipt", "namespace = 'SESSION_COMMAND' AND operation = 'UNARCHIVE_WORKSPACE_SESSION'")).isZero();
        assertThat(count("ma_public_event", "event_type IN ('session.unarchive.requested', 'session.unarchived')")).isZero();
        assertThat(transaction(() -> store.unarchiveWorkspaceSession(tenant, session, OWNER, "scoped-key", "digest")).replayed()).isFalse();
    }

    @Test
    void handoverRollsBackOwnerAndReceiptWhenTheAuditEventCannotBeWritten() {
        var store = store(Clock.systemUTC());
        String tenant = "handover";
        String session = create(store, tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', 'recipient', 'OPERATOR')", tenant);
        assertThatThrownBy(() -> transaction(() -> {
            store.handoverWorkspaceSession(tenant, session, OWNER, "recipient ", "bad-recipient", "digest");
            return null;
        })).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("handover_recipient_forbidden"));

        jdbc.update("INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id, physical_id,"
                + " worktree_id, owner_actor_key, state, revision, plan_json, operation_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'workspace', 'storage', ?, ?, ?, 'READY', 1, '{}', ?, 1, 1)", tenant, session,
                com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.key(tenant, "storage"),
                "a".repeat(32), OWNER, "worktree-operation");
        var fault = faultStore("UPDATE ma_request_receipt SET result_json");
        assertThatThrownBy(() -> transaction(() -> {
            fault.handoverWorkspaceSession(tenant, session, OWNER, "recipient", "handover", "digest");
            return null;
        })).isInstanceOf(IllegalStateException.class);
        assertThat(jdbc.queryForObject("SELECT owner_actor_key FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo(OWNER);
        assertThat(jdbc.queryForObject("SELECT execution_actor_key FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isNull();
        assertThat(count("ma_request_receipt", "operation = 'HANDOVER_SESSION'")).isZero();
        assertThat(jdbc.queryForObject("SELECT owner_actor_key FROM ma_session_worktree WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo(OWNER);

        transaction(() -> {
            store.handoverWorkspaceSession(tenant, session, OWNER, "recipient", "handover", "digest");
            return null;
        });
        assertThat(jdbc.queryForObject("SELECT execution_actor_key FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo("recipient");
        assertThat(jdbc.queryForObject("SELECT owner_actor_key FROM ma_session_worktree WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo("recipient");
        assertThat(count("ma_request_receipt", "operation = 'HANDOVER_SESSION' AND result_json IS NOT NULL")).isEqualTo(1);
        assertThat(count("ma_public_event", "event_type = 'session.ownership.changed'")).isZero();
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void handoverAndTurnAdmissionObserveTheSessionLock(boolean handoverFirst) throws Exception {
        var store = store(Clock.systemUTC());
        String tenant = "handover-race";
        String session = create(store, tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace', 'recipient', 'OPERATOR')", tenant);

        Runnable transfer = () -> store.handoverWorkspaceSession(tenant, session, OWNER, "recipient", "handover", "digest");
        Runnable submit = () -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "turn", "turn-digest",
                session, List.of(), "payload-digest", "recipient");
        var started = new CountDownLatch(1);
        try (var pool = Executors.newSingleThreadExecutor()) {
            var contender = transaction(() -> {
                if (handoverFirst) {
                    transfer.run();
                    jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                                    + " WHERE tenant_id = ? AND workspace_id = 'workspace' AND actor_id = ?",
                            tenant, "recipient");
                } else {
                    submit.run();
                }
                var pending = pool.submit(() -> {
                    started.countDown();
                    try {
                        return transaction(() -> {
                            (handoverFirst ? submit : transfer).run();
                            return "admitted";
                        });
                    } catch (ManagedAgentException rejected) {
                        return rejected.getCode();
                    }
                });
                awaitLatch(started);
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
                while (jdbc.queryForList("SELECT 1 FROM performance_schema.data_lock_waits w"
                        + " JOIN performance_schema.data_locks l ON l.engine_lock_id = w.blocking_engine_lock_id"
                        + " JOIN performance_schema.threads t ON t.thread_id = w.blocking_thread_id"
                        + " WHERE t.processlist_id = CONNECTION_ID() AND l.object_schema = DATABASE()"
                        + " AND l.object_name = 'ma_session' LIMIT 1").isEmpty()) {
                    assertThat(pending.isDone()).isFalse();
                    assertThat(System.nanoTime()).isLessThan(deadline);
                    java.util.concurrent.locks.LockSupport.parkNanos(TimeUnit.MILLISECONDS.toNanos(20));
                }
                return pending;
            });
            assertThat(contender.get(5, TimeUnit.SECONDS)).isEqualTo(handoverFirst ? "workspace_unavailable" : "turn_active");
        }
        assertThat(count("ma_turn", "tenant_id = 'handover-race'")).isEqualTo(handoverFirst ? 0 : 1);
        assertThat(jdbc.queryForObject("SELECT owner_actor_key FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo(handoverFirst ? "recipient" : OWNER);
        assertThat(count("ma_request_receipt", "operation = 'HANDOVER_SESSION'")).isEqualTo(handoverFirst ? 1 : 0);
    }

    @Test
    void simultaneousUnarchiveHasOneCommandAndDigestConflictCannotChangeState() throws Exception {
        var first = store(Clock.systemUTC());
        var second = store(Clock.systemUTC());
        String tenant = "concurrent";
        String session = closed(first, tenant, false);
        transaction(() -> first.beginWorkspaceLifecycle(tenant, session, OperationKind.ARCHIVE,
                OWNER, ACTOR_DIGEST, "archive", "archive-digest", false));
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var one = pool.submit(() -> {
                start.await();
                return transaction(() -> first.unarchiveWorkspaceSession(tenant, session, OWNER, "key", "digest"));
            });
            var two = pool.submit(() -> {
                start.await();
                return transaction(() -> second.unarchiveWorkspaceSession(tenant, session, OWNER, "key", "digest"));
            });
            start.countDown();
            assertThat(List.of(one.get(5, TimeUnit.SECONDS).replayed(), two.get(5, TimeUnit.SECONDS).replayed()))
                    .containsExactlyInAnyOrder(false, true);
        }
        assertThat(count("ma_request_receipt", "namespace = 'SESSION_COMMAND' AND operation = 'UNARCHIVE_WORKSPACE_SESSION'")).isEqualTo(1);
        assertThat(count("ma_public_event", "event_type = 'session.unarchived'")).isEqualTo(1);
        assertThatThrownBy(() -> transaction(() -> first.unarchiveWorkspaceSession(tenant, session, OWNER, "key", "changed")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        assertThat(first.requireSession(tenant, session).status()).isEqualTo("CLOSED");
    }

    @ParameterizedTest
    // The retirement UPDATE advances gmt_modified first. A stale prefix here does not
    // fail loudly: it silently stops injecting the fault and leaves rollback untested.
    @ValueSource(strings = {
            "UPDATE ma_output_capture SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", retention_state",
            "UPDATE ma_session SET status = 'DELETED'",
            "UPDATE ma_operation SET failure_code = NULL, phase = 'COMPLETED', state =", "INSERT INTO ma_public_event"})
    void deletionRollsBackRetirementTombstoneReceiptAndEvent(String failureSql) {
        var store = store(Clock.systemUTC());
        String tenant = "rollback";
        String session = closed(store, tenant, true);
        publication(tenant, session);
        var claimed = deleteClaim(store, tenant, session);
        var fault = faultStore(failureSql);
        assertThatThrownBy(() -> transaction(() -> fault.completeOperation(tenant, session, claimed.operationId(),
                "delete-worker", claimed.claimGeneration(), false))).isInstanceOf(IllegalStateException.class);
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("DELETING");
        assertThat(store.findOperation(tenant, session, claimed.operationId()).orElseThrow().receiptId()).isNull();
        assertThat(count("ma_session", "retirement_generation > 0")).isZero();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION'", String.class)).isEqualTo("SEALED");
        assertThat(jdbc.queryForObject("SELECT retention_state FROM ma_output_capture", String.class)).isEqualTo("PINNED");
        assertThat(count("ma_public_event", "event_type = 'session.deleted'")).isZero();
        assertThat(transaction(() -> store.completeOperation(tenant, session, claimed.operationId(),
                "delete-worker", claimed.claimGeneration(), false))).isTrue();
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("DELETED");
        assertThat(count("ma_session", "retirement_generation > 0")).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION'", String.class)).isEqualTo("DELETED");
        assertThat(jdbc.queryForObject("SELECT retention_state FROM ma_output_capture", String.class)).isEqualTo("RETIRING");
    }

    @Test
    void expiredDeleteClaimAfterLockWaitCannotRetireAndAnotherInstanceCompletes() throws Exception {
        var first = store(Clock.systemUTC());
        var second = store(Clock.systemUTC());
        String tenant = "expired";
        String session = closed(first, tenant, true);
        var claimed = deleteClaim(first, tenant, session);
        var reachedPublicLock = new CountDownLatch(1);
        var completingStore = observingCompletion(reachedPublicLock);
        try (var pool = Executors.newSingleThreadExecutor()) {
            var queued = new java.util.concurrent.atomic.AtomicReference<java.util.concurrent.Future<Boolean>>();
            transaction(() -> {
                lock(tenant, session);
                queued.set(pool.submit(() -> {
                    return transaction(() -> completingStore.completeOperation(tenant, session, claimed.operationId(),
                            "delete-worker", claimed.claimGeneration(), false));
                }));
                awaitLatch(reachedPublicLock);
                assertThrows(TimeoutException.class, () -> queued.get().get(100, TimeUnit.MILLISECONDS));
                jdbc.update("UPDATE ma_operation SET claim_until = (" + ManagedSchemaTime.SQL_NOW + " + -1000) WHERE operation_id = ?", claimed.operationId());
                return true;
            });
            assertThat(queued.get().get(5, TimeUnit.SECONDS)).isFalse();
        }
        assertThat(count("ma_session", "retirement_generation > 0")).isZero();
        var takeover = transaction(() -> second.claimOperation(tenant, session, claimed.operationId(), "replacement", Duration.ofMinutes(1))).orElseThrow();
        assertThat(takeover.claimGeneration()).isGreaterThan(claimed.claimGeneration());
        assertThat(transaction(() -> second.completeOperation(tenant, session, claimed.operationId(), "replacement", takeover.claimGeneration(), false))).isTrue();
        assertThat(count("ma_public_event", "event_type = 'session.deleted'")).isEqualTo(1);
    }

    @Test
    void deletionProtectsNonReadyRecoveryAndDoesNotDependOnAdmissionAcl() {
        var store = store(Clock.systemUTC());
        String tenant = "recovery";
        String session = closed(store, tenant, true);
        publication(tenant, session);
        jdbc.update("UPDATE ma_session_head SET recovery_status = 'BLOCKED'");
        var claimed = deleteClaim(store, tenant, session);
        jdbc.update("DELETE FROM ma_workspace_access");
        assertThat(transaction(() -> store.completeOperation(tenant, session, claimed.operationId(), "delete-worker", claimed.claimGeneration(), false))).isTrue();
        assertThat(jdbc.queryForObject("SELECT is_recovery_protected FROM ma_session WHERE retirement_generation > 0", Boolean.class)).isTrue();
        var retention = new ToolPublicationRetentionStore(jdbc, new DataSourceTransactionManager(source));
        assertThat(retention.observe(Duration.ZERO)).singleElement().extracting(ToolPublicationRetentionStore.Candidate::blocker).isEqualTo("recovery_protected");
        assertThatThrownBy(() -> transaction(() -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).acquireWriter(tenant, session, TOKEN,
                new AcquireWriterRequest("workspace", "new-writer", 60_000L))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("tool_output_session_retired"));
    }

    @Test
    void completedCloseAllowsMetadataAfterFilesConfigurationIsRemoved() {
        var original = store(Clock.systemUTC());
        String tenant = "config-removed";
        String session = closed(original, tenant, false);
        var disabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(disabled.workspaceFilesEnabled()).isFalse();
        transaction(() -> disabled.beginWorkspaceLifecycle(tenant, session, OperationKind.ARCHIVE,
                OWNER, ACTOR_DIGEST, "archive", "archive-digest", false));
        assertThat(transaction(() -> disabled.unarchiveWorkspaceSession(tenant, session, OWNER, "unarchive", "digest")).session().status()).isEqualTo("CLOSED");
        var claimed = deleteClaim(disabled, tenant, session);
        assertThat(transaction(() -> disabled.completeOperation(tenant, session, claimed.operationId(), "delete-worker", claimed.claimGeneration(), false))).isTrue();
        assertThat(count("ma_session", "retirement_generation > 0")).isEqualTo(1);
        assertThat(count("ma_session_head", "head_kind = 'MANAGED_SESSION'")).isZero();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void retirementSerializesQueuedWriterAndProjectionCompletion(boolean withJournal) throws Exception {
        var store = store(Clock.systemUTC());
        String tenant = "late-write";
        String session = closed(store, tenant, withJournal);
        publication(tenant, session);
        var deletion = deleteClaim(store, tenant, session);
        String digest = "c".repeat(64);
        String projectionRef = com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.operationRef(
                com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind.TOOL_RESULT_PROJECTION.name(),
                tenant, "SESSION", session, digest, "result-1");
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, target_kind, target_id, operation_kind, operation_id, tenant_id, workspace_id, session_id, execution_call_id, request_json, request_digest, state, phase, claim_generation, claim_until, gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, 'TOOL_EXECUTION', ?, 'TOOL_RESULT_PROJECTION', 'result-1', ?, 'workspace', ?, ?, '{}', ?, 'LEASED', 'PROJECTING', 1, (" + ManagedSchemaTime.SQL_NOW + " + 60000), 0, 0)", projectionRef, session,
                digest, tenant, session, digest, digest);
        var projection = new JdbcManagedToolResultStore(jdbc, new DataSourceTransactionManager(source), store);
        var claim = new JdbcManagedToolResultStore.Claim(new JdbcManagedToolResultStore.Source("result-1", tenant,
                "workspace", session, "execution", 1, 1, mapper.createObjectNode(), mapper.createObjectNode(),
                mapper.createArrayNode(), digest), 1);
        var result = new JdbcManagedToolResultStore.Projection(mapper.createObjectNode(), "pub-1", mapper.createObjectNode(),
                mapper.createObjectNode(), List.of(), "policy");
        var publicLocked = new CountDownLatch(1);
        var completingPublicLock = new CountDownLatch(1);
        var completingStore = observingCompletion(completingPublicLock);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(4)) {
            var holder = pool.submit(() -> transaction(() -> {
                lock(tenant, session);
                publicLocked.countDown();
                awaitLatch(release);
                return true;
            }));
            try {
                awaitLatch(publicLocked);
                var deletionStarted = new CountDownLatch(1);
                var completed = pool.submit(() -> {
                    deletionStarted.countDown();
                    return transaction(() -> completingStore.completeOperation(tenant, session, deletion.operationId(), "delete-worker", deletion.claimGeneration(), false));
                });
                awaitLatch(deletionStarted);
                assertThrows(TimeoutException.class, () -> completed.get(100, TimeUnit.MILLISECONDS));
                awaitLatch(completingPublicLock);
                var writer = pool.submit(() -> {
                    try {
                        return transaction(() -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).acquireWriter(tenant, session, TOKEN,
                                new AcquireWriterRequest("workspace", "late", 60_000L)));
                    } catch (ManagedAgentException rejected) {
                        return rejected;
                    }
                });
                var projected = pool.submit(() -> projection.complete(claim, result, "policy"));
                assertThrows(TimeoutException.class, () -> writer.get(100, TimeUnit.MILLISECONDS));
                assertThrows(TimeoutException.class, () -> projected.get(100, TimeUnit.MILLISECONDS));
                release.countDown();
                assertThat(holder.get(5, TimeUnit.SECONDS)).isTrue();
                assertThat(completed.get(5, TimeUnit.SECONDS)).isTrue();
                assertThat(writer.get(5, TimeUnit.SECONDS)).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("tool_output_session_retired"));
                assertThat(projected.get(5, TimeUnit.SECONDS)).isFalse();
            } finally {
                release.countDown();
            }
        }
        assertThat(jdbc.queryForObject("SELECT state FROM ma_operation WHERE operation_kind = 'TOOL_RESULT_PROJECTION'", String.class)).isEqualTo("SUPPRESSED");
        assertThat(count("ma_public_event", "event_type = 'tool.result'")).isZero();
        assertThat(count("ma_artifact", "1=1")).isZero();
    }

    /**
     * A heartbeat queued behind a retirement must see it once the
     * retirement commits. renewWriter takes no tenant guard (#13800); it
     * waits on the Session root that retirement holds, and every consistent
     * read it runs comes after that wait, so it fails with the retirement's
     * name instead of renewing a retired writer.
     */
    @Test
    void retirementSerializesAQueuedWriterRenewal() throws Exception {
        var store = store(Clock.systemUTC());
        String tenant = "late-renewal";
        String session = closed(store, tenant, true);
        publication(tenant, session);
        // Restore the sealed writer with a lapsed lease: retirement then
        // proceeds, and a renewal that misses it fails on the lease instead.
        jdbc.update("UPDATE ma_session_head SET state = 'ACTIVE',"
                + " writer_lease_until = (" + ManagedSchemaTime.SQL_NOW + " + -60000)");
        var deletion = deleteClaim(store, tenant, session);
        var publicLocked = new CountDownLatch(1);
        var completingPublicLock = new CountDownLatch(1);
        var completingStore = observingCompletion(completingPublicLock);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(3)) {
            var holder = pool.submit(() -> transaction(() -> {
                lock(tenant, session);
                publicLocked.countDown();
                awaitLatch(release);
                return true;
            }));
            try {
                awaitLatch(publicLocked);
                var completed = pool.submit(() -> transaction(() -> completingStore.completeOperation(tenant,
                        session, deletion.operationId(), "delete-worker", deletion.claimGeneration(), false)));
                awaitLatch(completingPublicLock);
                MySqlLockProbe.awaitLockWaits(jdbc, schema, 1, "the queued writer renewal");
                var renewal = pool.submit(() -> {
                    try {
                        return transaction(() -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).renewWriter(tenant, session, TOKEN,
                                new RenewWriterRequest("workspace", "writer", 1, 60_000L)));
                    } catch (ManagedAgentException rejected) {
                        return rejected;
                    }
                });
                MySqlLockProbe.awaitLockWaits(jdbc, schema, 2, "both queued transactions");
                assertThrows(TimeoutException.class, () -> renewal.get(100, TimeUnit.MILLISECONDS));
                release.countDown();
                assertThat(holder.get(5, TimeUnit.SECONDS)).isTrue();
                assertThat(completed.get(5, TimeUnit.SECONDS)).isTrue();
                assertThat(renewal.get(5, TimeUnit.SECONDS)).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("tool_output_session_retired"));
            } finally {
                release.countDown();
            }
        }
    }

    @Test
    void retirementWaitsForWriterRenewalAndRefusesAResidualLiveWriter() throws Exception {
        var store = store(Clock.systemUTC());
        String tenant = "renewal";
        String session = closed(store, tenant, true);
        // Restore a residual private writer to exercise the retirement safety check.
        jdbc.update("UPDATE ma_session_head SET state = 'ACTIVE', writer_lease_until = (" + ManagedSchemaTime.SQL_NOW + " + 60000)");
        var deletion = deleteClaim(store, tenant, session);
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var renewed = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var renewal = pool.submit(() -> transaction(() -> {
                sessions.renewWriter(tenant, session, TOKEN, new RenewWriterRequest("workspace", "writer", 1, 60_000L));
                renewed.countDown();
                awaitLatch(release);
                return true;
            }));
            try {
                awaitLatch(renewed);
                var completed = pool.submit(() -> {
                    try {
                        return transaction(() -> store.completeOperation(tenant, session, deletion.operationId(), "delete-worker", deletion.claimGeneration(), false));
                    } catch (ManagedAgentException rejected) {
                        return rejected;
                    }
                });
                assertThrows(TimeoutException.class, () -> completed.get(100, TimeUnit.MILLISECONDS));
                release.countDown();
                assertThat(renewal.get(5, TimeUnit.SECONDS)).isTrue();
                assertThat(completed.get(5, TimeUnit.SECONDS)).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_writer_active"));
            } finally {
                release.countDown();
            }
        }
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("DELETING");
        assertThat(count("ma_session", "retirement_generation > 0")).isZero();
        transaction(() -> sessions.sealWriter(tenant, session, TOKEN, new SealWriterRequest("workspace", "writer", 1)));
        assertThat(transaction(() -> store.completeOperation(tenant, session, deletion.operationId(), "delete-worker", deletion.claimGeneration(), false))).isTrue();
    }

    private static void awaitLatch(CountDownLatch latch) {
        try {
            assertThat(latch.await(5, TimeUnit.SECONDS)).isTrue();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new AssertionError(error);
        }
    }

    @Test
    void freshBaselineRefusesLegacyCloseEvidenceWithoutChangingIt() {
        jdbc.execute("CREATE TABLE managed_agent_operation (operation_id VARCHAR(64) PRIMARY KEY, operation_kind VARCHAR(32), receipt_id VARCHAR(64))");
        jdbc.update("INSERT INTO managed_agent_operation VALUES ('legacy-close', 'CLOSE', 'legacy-close-receipt')");
        var before = jdbc.queryForMap("SELECT * FROM managed_agent_operation");
        assertThatThrownBy(() -> ManagedSchema.initialize(source)).isInstanceOf(IllegalStateException.class);
        assertThat(jdbc.queryForMap("SELECT * FROM managed_agent_operation")).isEqualTo(before);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = ? AND LEFT(table_name, 3) = 'ma_'", Integer.class, schema)).isZero();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void recoversBlockedClosedDeletionAfterItsBackoff(boolean archived) {
        var store = store(Clock.systemUTC());
        String tenant = "blocked-delete";
        String session = closed(store, tenant, true);
        if (archived) {
            transaction(() -> store.beginWorkspaceLifecycle(tenant, session, OperationKind.ARCHIVE,
                    OWNER, ACTOR_DIGEST, "archive", "archive-digest", false));
        }
        var old = deleteClaim(store, tenant, session);
        transaction(() -> {
            store.blockLifecycleOperation(tenant, session, old.operationId(), "delete-worker", old.claimGeneration(),
                    "workspace_close_identity_unverified", System.currentTimeMillis() + Duration.ofDays(1).toMillis());
            return null;
        });
        assertThat(store.findDeliverableOperations(Long.MAX_VALUE, 100)).isEmpty();
        assertThat(transaction(() -> store.claimOperation(tenant, session, old.operationId(), "replacement", Duration.ofMinutes(1)))).isEmpty();
        jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_id = ?", old.operationId());
        assertThat(store.findDeliverableOperations(0, 100)).extracting(target -> target.operationId()).containsExactly(old.operationId());
        var replacement = transaction(() -> store.claimOperation(tenant, session, old.operationId(), "replacement", Duration.ofMinutes(1))).orElseThrow();
        assertThat(replacement.claimGeneration()).isEqualTo(old.claimGeneration() + 1);
        assertThat(transaction(() -> store.completeOperation(tenant, session, old.operationId(), "delete-worker", old.claimGeneration(), false))).isFalse();
        assertThat(transaction(() -> store.completeOperation(tenant, session, old.operationId(), "replacement", replacement.claimGeneration(), false))).isTrue();
        var completed = store.findOperation(tenant, session, old.operationId()).orElseThrow();
        assertThat(completed.state()).isEqualTo("COMPLETED");
        assertThat(completed.failureCode()).isNull();
        assertThat(completed.admissionStage()).isEqualTo("JAVA_DURABLE");
        assertThat(store.requireSession(tenant, session).status()).isEqualTo("DELETED");
        assertThat(count("ma_session", "retirement_generation > 0")).isEqualTo(1);
        assertThat(count("ma_public_event", "event_type = 'session.deleted'")).isEqualTo(1);
    }

    private String closed(ManagedAgentStore store, String tenant, boolean journal) {
        String session = create(store, tenant);
        if (journal) {
            var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
            var grant = transaction(() -> sessions.acquireWriter(tenant, session, TOKEN,
                    new AcquireWriterRequest("workspace", "writer", 60_000L)));
            transaction(() -> sessions.sealWriter(tenant, session, TOKEN,
                    new SealWriterRequest("workspace", "writer", grant.writerGeneration())));
        }
        var close = transaction(() -> store.beginWorkspaceClose(tenant, session, OWNER, ACTOR_DIGEST, "close-" + session, "close-digest", true));
        var claim = transaction(() -> store.claimOperation(tenant, session, close.operation().operationId(), "close-worker", Duration.ofMinutes(1))).orElseThrow();
        transaction(() -> store.completeOperation(tenant, session, claim.operationId(), "close-worker", claim.claimGeneration(), true));
        return session;
    }

    private OperationRecord deleteClaim(ManagedAgentStore store, String tenant, String session) {
        var admitted = transaction(() -> store.beginWorkspaceLifecycle(tenant, session, OperationKind.DELETE, OWNER, ACTOR_DIGEST, "delete", "delete-digest", false));
        return transaction(() -> store.claimOperation(tenant, session, admitted.operation().operationId(), "delete-worker", Duration.ofMinutes(1))).orElseThrow();
    }

    private int count(String table, String condition) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM " + table + " WHERE " + condition, Integer.class);
    }

    private ManagedAgentStore observingCompletion(CountDownLatch reachedPublicLock) {
        var observedJdbc = new ManagedSchemaJdbcTemplate(source) {
            @Override
            public int update(String sql, org.springframework.jdbc.core.PreparedStatementSetter arguments) {
                if (sql.startsWith("INSERT INTO ma_session")) {
                    reachedPublicLock.countDown();
                }
                return super.update(sql, arguments);
            }
        };
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(observedJdbc, mapper, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    private ManagedAgentStore faultStore(String sqlPrefix) {
        var fault = new ManagedSchemaJdbcTemplate(source) {
            @Override
            public int update(String sql, Object... arguments) {
                if (sql.startsWith(sqlPrefix) || sqlPrefix.equals("session.unarchived")
                        && sql.startsWith("INSERT INTO ma_public_event") && java.util.Arrays.asList(arguments).contains(sqlPrefix)) {
                    throw new IllegalStateException("Injected transaction failure");
                }
                return super.update(sql, arguments);
            }
        };
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(fault, mapper, Clock.systemUTC(), ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    private void publication(String tenant, String session) {
        String key = "b".repeat(64);
        jdbc.update("INSERT INTO ma_output_capture (scope_ref, tenant_id, workspace_id, session_id,"
                + " publication_id, execution_call_id, capture_id, binding_json, binding_digest, token_hash, state,"
                + " capture_bytes, producer_bytes, admission_bytes, producer_phase, is_write_evidence, is_accepted_complete,"
                + " capture_held_bytes, producer_held_bytes, admission_held_bytes, capture_used_bytes)"
                + " VALUES (?, ?, 'workspace', ?, 'pub-1', ?, 'capture-1', '{}', ?, ?, 'FENCED',"
                + " 1000, 1000, 1000, 'REFERENCED', TRUE, TRUE, 1000, 1000, 1000, 123)",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.publicationScopeRef(tenant, "workspace", session),
                tenant, session, key, key, key);
    }

    private static byte[] sha256(String value) {
        try {
            return java.security.MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
        } catch (java.security.NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    private ManagedAgentStore store(Clock clock) {
        ManagedSchema.initialize(source);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, clock, ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    private String create(ManagedAgentStore store, String tenant) {
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace WHERE tenant_id = ?", Integer.class, tenant) == 0) {
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state) VALUES (?, 'workspace', 1, 'storage', 'Workspace', ?, ?, 'ACTIVE')",
                    tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, OWNER.getBytes(StandardCharsets.UTF_8));
        }
        return transaction(() -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId(OWNER)
                .idempotencyKey(UUID.randomUUID().toString())
                .requestDigest("create")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build())).sessionId();
    }

    private void lock(String tenant, String session) {
        jdbc.queryForObject("SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                String.class, tenant, session);
    }

    private <T> T transaction(Supplier<T> work) {
        return transactions.execute(ignored -> work.get());
    }

    private static String required(String name) {
        String value = System.getProperty(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException(name + " is required");
        }
        return value;
    }
}
