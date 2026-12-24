package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationResult;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.sql.Connection;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Function;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Verifies on real MySQL 8.4 that concurrent Sessions of one tenant materialize
 * messages, commit journal/activity resources, and claim Turns without InnoDB
 * range locks or deadlocks (#18793).
 */
class ManagedSessionConcurrencyMySqlIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String EMPTY_DIGEST = "sha256:" + "0".repeat(64);

    private IsolatedManagedSchemaMySqlTestDatabase database;
    private ManagedSchemaJdbcTemplate adminJdbc;
    private TransactionTemplate setupTransactions;

    @BeforeEach
    void setup() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
        adminJdbc = new ManagedSchemaJdbcTemplate(database.source());
        setupTransactions = new TransactionTemplate(new DataSourceTransactionManager(database.source()));
        setupTransactions.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
    }

    @AfterEach
    void cleanup() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void adjacentSessionsMaterializeMessagesWithoutRangeLocksOrDeadlocks() throws Exception {
        String tenant = UUID.randomUUID().toString();
        List<String> sessions = List.of("mat-a", "mat-b", "mat-c", "mat-d");
        String largeText = "x".repeat(70 * 1024);
        setupTransactions.executeWithoutResult(tx -> {
            for (String session : sessions) {
                adminJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)", tenant, session);
                adminJdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, covered_sequence, gmt_modified) VALUES (?, ?, 'SESSION', '', 3, 0, 1)",
                        tenant, session);
                adminJdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, '[]', ?, 'RUNNING', 1, 1)",
                        tenant, session, "turn-" + session, "prompt-" + session, EMPTY_DIGEST);
                insertPublicEvent(tenant, session, 1, "turn-" + session, "turn.accepted",
                        "{\"input\":[{\"type\":\"text\",\"text\":\"hello\"}]}");
                insertPublicEvent(tenant, session, 2, "turn-" + session, "item.output_text.delta",
                        "{\"text\":\"hi\"}");
                insertPublicEvent(tenant, session, 3, "turn-" + session, "turn.completed", "{}");
            }
        });
        var paused = new PausingJdbc(database.source());
        var store = VerificationFixtures.managedAgentStore(paused, JSON, Clock.systemUTC(),
                ignored -> {}, new JdbcManagedWorkspaceRegistry(paused), new ManagedAgentProperties(),
                new SdkHarnessRules());
        long deadlocks = MySqlLockProbe.innodbDeadlocks(adminJdbc);

        List<MaterializationResult> firstRound = paused.beforeUpdate("INSERT INTO ma_message (",
                List.of("ma_message", "ma_resource", "ma_resource_ref"), sessions,
                session -> withoutTransaction(ManagedAgentStore.class, "materializeNextBatch", 3,
                        () -> store.materializeNextBatch(tenant, session, 200)));

        assertThat(paused.rangeLocks).as("range locks before INSERT INTO ma_message").isEmpty();
        assertThat(firstRound).allSatisfy(result -> {
            assertThat(result.advanced()).isTrue();
            assertThat(result.coveredSequence()).isEqualTo(3L);
        });

        // Second round appends >64 KiB deltas so flushParts exercises DELETE/INSERT on ma_resource_ref and ma_resource.
        setupTransactions.executeWithoutResult(tx -> {
            for (String session : sessions) {
                adminJdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, '[]', ?, 'RUNNING', 2, 2)",
                        tenant, session, "turn2-" + session, "prompt2-" + session, EMPTY_DIGEST);
                insertPublicEvent(tenant, session, 4, "turn2-" + session, "item.output_text.delta",
                        "{\"text\":\"" + largeText + "\"}");
                adminJdbc.update("UPDATE ma_event_stream SET last_sequence = 4 WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = ''", tenant, session);
            }
        });

        paused.rangeLocks.clear();
        List<MaterializationResult> secondRound = paused.beforeUpdate("INSERT INTO ma_resource_ref (",
                List.of("ma_message", "ma_resource", "ma_resource_ref"), sessions,
                session -> withoutTransaction(ManagedAgentStore.class, "materializeNextBatch", 3,
                        () -> store.materializeNextBatch(tenant, session, 200)));

        assertThat(paused.rangeLocks).as("range locks before INSERT INTO ma_resource_ref in flushParts").isEmpty();
        assertThat(secondRound).allSatisfy(result -> {
            assertThat(result.advanced()).isTrue();
            assertThat(result.coveredSequence()).isEqualTo(4L);
        });
        assertThat(MySqlLockProbe.innodbDeadlocks(adminJdbc) - deadlocks).as("InnoDB deadlocks").isZero();
    }

    @Test
    void adjacentSessionsCommitActivityDiagnosticsAndResourcesWithoutRangeLocksOrDeadlocks() throws Exception {
        String tenant = UUID.randomUUID().toString();
        List<String> sessions = List.of("commit-a", "commit-b", "commit-c", "commit-d");
        var paused = new PausingJdbc(database.source());
        var records = new JdbcManagedExtensionRecordStore(paused);
        var sessionsStore = VerificationFixtures.managedSessionStore(paused, records);
        var journals = new ConcurrentHashMap<String, ExtensionRecordJournal>();

        setupTransactions.executeWithoutResult(tx -> {
            for (String session : sessions) {
                adminJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)", tenant, session);
                journals.put(session, new ExtensionRecordJournal(sessionsStore, tenant, "w1", session).open());
            }
        });
        long deadlocks = MySqlLockProbe.innodbDeadlocks(adminJdbc);

        // First commit per Session writes inline resources, activity projection ma_resource and ma_resource_ref.
        var firstRequests = new ConcurrentHashMap<String, CommitTransactionRequest>();
        for (String session : sessions) {
            firstRequests.put(session, activityRequest(journals.get(session)));
        }
        paused.beforeUpdate("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id,"
                        + " kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)",
                List.of("ma_resource", "ma_resource_ref", "ma_session_record"), sessions,
                session -> withoutTransaction(JdbcManagedSessionStore.class, "commit", 5,
                        () -> sessionsStore.commit(tenant, session, ExtensionRecordJournal.TOKEN,
                                firstRequests.get(session), null)));
        assertThat(paused.transactionIsolations).as("commit transaction isolations before INSERT INTO ma_resource")
                .hasSize(sessions.size())
                .containsOnly(TransactionDefinition.ISOLATION_READ_COMMITTED);
        assertThat(paused.rangeLocks).as("range locks before INSERT INTO ma_resource").isEmpty();
        for (String session : sessions) {
            journals.get(session).committed(firstRequests.get(session));
        }

        // Second commit per Session triggers DELETE + INSERT on ma_resource_ref and discardUnreferenced on ma_resource.
        var secondRequests = new ConcurrentHashMap<String, CommitTransactionRequest>();
        for (String session : sessions) {
            secondRequests.put(session, activityResultRequest(tenant, session, journals.get(session)));
        }
        paused.rangeLocks.clear();
        paused.beforeUpdate("INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, tenant_id,"
                        + " workspace_id, session_id, resource_id, gmt_create) VALUES ('SESSION_RECORD'",
                List.of("ma_resource", "ma_resource_ref", "ma_session_record"), sessions,
                session -> withoutTransaction(JdbcManagedSessionStore.class, "commit", 5,
                        () -> sessionsStore.commit(tenant, session, ExtensionRecordJournal.TOKEN,
                                secondRequests.get(session), null)));

        assertThat(paused.transactionIsolations).as("commit transaction isolations before INSERT INTO ma_resource_ref")
                .hasSize(sessions.size())
                .containsOnly(TransactionDefinition.ISOLATION_READ_COMMITTED);
        assertThat(paused.rangeLocks).as("range locks before INSERT INTO ma_resource_ref").isEmpty();
        assertThat(MySqlLockProbe.innodbDeadlocks(adminJdbc) - deadlocks).as("InnoDB deadlocks").isZero();
        for (String session : sessions) {
            JsonNode summary = records.findActivityStatistics(tenant, session);
            assertThat(summary).isNotNull();
            assertThat(summary.path("tools").path("requested").longValue()).isEqualTo(1);
            assertThat(summary.path("tools").path("execution").path("success").longValue()).isEqualTo(1);
        }
    }

    @Test
    void adjacentSessionsClaimTurnsWithoutRangeLocksOrDeadlocks() throws Exception {
        String tenant = UUID.randomUUID().toString();
        List<String> sessions = List.of("turn-a", "turn-b", "turn-c", "turn-d");
        setupTransactions.executeWithoutResult(tx -> {
            for (String session : sessions) {
                adminJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)", tenant, session);
                adminJdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, '[]', ?, 'ACCEPTED', 1, 1)",
                        tenant, session, "turn-" + session, "prompt-" + session, EMPTY_DIGEST);
            }
        });
        var paused = new PausingJdbc(database.source());
        var store = VerificationFixtures.managedAgentStore(paused, JSON, Clock.systemUTC(),
                ignored -> {}, new JdbcManagedWorkspaceRegistry(paused), new ManagedAgentProperties(),
                new SdkHarnessRules());
        long deadlocks = MySqlLockProbe.innodbDeadlocks(adminJdbc);

        List<Optional<TurnRecord>> claimed = paused.afterUpdate("UPDATE ma_turn SET",
                List.of("ma_turn", "ma_session_worktree"), sessions,
                session -> inTransactionOf(ManagedAgentStore.class, "claimTurn", 5,
                        () -> store.claimTurn(tenant, session, "turn-" + session,
                                "owner-" + session, Duration.ofSeconds(30))));

        assertThat(paused.rangeLocks).as("range locks held after UPDATE ma_turn in claimTurn").isEmpty();
        assertThat(claimed).allSatisfy(record -> assertThat(record).isPresent());
        assertThat(MySqlLockProbe.innodbDeadlocks(adminJdbc) - deadlocks).as("InnoDB deadlocks").isZero();

        paused.rangeLocks.clear();
        List<Boolean> renewed = paused.afterUpdate("UPDATE ma_turn SET",
                List.of("ma_turn"), sessions,
                session -> withoutTransaction(ManagedAgentStore.class, "renewTurn", 5,
                        () -> store.renewTurn(tenant, session, "turn-" + session,
                                "owner-" + session, Duration.ofSeconds(30))));
        assertThat(paused.rangeLocks).as("range locks held after UPDATE ma_turn in renewTurn").isEmpty();
        assertThat(renewed).containsOnly(true);

        paused.rangeLocks.clear();
        paused.afterUpdate("UPDATE ma_turn SET",
                List.of("ma_turn"), sessions,
                session -> withoutTransaction(ManagedAgentStore.class, "releaseTurnLease", 4, () -> {
                    store.releaseTurnLease(tenant, session, "turn-" + session, "owner-" + session);
                    return Boolean.TRUE;
                }));
        assertThat(paused.rangeLocks).as("range locks held after UPDATE ma_turn in releaseTurnLease").isEmpty();
        assertThat(MySqlLockProbe.innodbDeadlocks(adminJdbc) - deadlocks).as("InnoDB deadlocks").isZero();
    }

    @Test
    void materializationRunsWhileSessionLockedAndCursorOnlyIngestRunsWhileStreamLocked() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = "decoupled-locks";
        String turnId = "turn-decoupled";
        String owner = "harness:boot-1";
        String epoch = "epoch-1";
        setupTransactions.executeWithoutResult(tx -> {
            adminJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, harness_boot_id,"
                            + " harness_event_epoch, gmt_create, gmt_modified) VALUES (?, ?, 'qwen-code', 'ACTIVE',"
                            + " 'boot-1', ?, 1, 1)", tenant, session, epoch);
            adminJdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                    + " last_sequence, covered_sequence, gmt_modified) VALUES (?, ?, 'SESSION', '', 2, 0, 1)",
                    tenant, session);
            adminJdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                            + " payload_digest, status, is_submission_attempted, harness_event_epoch,"
                            + " harness_last_event_id, dispatch_owner, dispatch_lease_until, gmt_create, gmt_modified)"
                            + " VALUES (?, ?, ?, 'prompt-decoupled', '[]', ?, 'RUNNING', TRUE, ?, 0, ?,"
                            + " UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000 + 60000, 1, 1)",
                    tenant, session, turnId, EMPTY_DIGEST, epoch, owner);
            insertPublicEvent(tenant, session, 1, turnId, "turn.accepted",
                    "{\"input\":[{\"type\":\"text\",\"text\":\"hello\"}]}");
            insertPublicEvent(tenant, session, 2, turnId, "item.output_text.delta",
                    "{\"text\":\"world\"}");
        });
        var store = VerificationFixtures.managedAgentStore(adminJdbc, JSON, Clock.systemUTC(),
                ignored -> {}, new JdbcManagedWorkspaceRegistry(adminJdbc), new ManagedAgentProperties(),
                new SdkHarnessRules());
        long deadlocks = MySqlLockProbe.innodbDeadlocks(adminJdbc);
        try (Connection blocker = database.source().getConnection();
                var executor = Executors.newSingleThreadExecutor()) {
            blocker.setAutoCommit(false);
            try (var lockSession = blocker.prepareStatement(
                    "SELECT version FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE")) {
                lockSession.setString(1, tenant);
                lockSession.setString(2, session);
                lockSession.executeQuery();
            }
            MaterializationResult materialized = executor.submit(() -> withoutTransaction(
                    ManagedAgentStore.class, "materializeNextBatch", 3,
                    () -> store.materializeNextBatch(tenant, session, 200)))
                    .get(5, TimeUnit.SECONDS);
            blocker.rollback();
            assertThat(materialized.advanced()).isTrue();
            assertThat(materialized.coveredSequence()).isEqualTo(2L);

            try (var lockStream = blocker.prepareStatement(
                    "SELECT covered_sequence FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                            + " AND stream_kind = 'SESSION' AND stream_id = '' FOR UPDATE")) {
                lockStream.setString(1, tenant);
                lockStream.setString(2, session);
                lockStream.executeQuery();
            }
            executor.submit(() -> withoutTransaction(ManagedAgentStore.class, "recordHarnessEvents", 6, () -> {
                store.recordHarnessEvents(tenant, session, turnId, owner, epoch,
                        List.of(new HarnessEvent(1, "boot-1:" + epoch + ":1", null)));
                return null;
            })).get(5, TimeUnit.SECONDS);
            blocker.rollback();
        }
        assertThat(adminJdbc.queryForObject("SELECT harness_last_event_id FROM ma_turn WHERE tenant_id = ?"
                + " AND session_id = ? AND turn_id = ?", Long.class, tenant, session, turnId)).isEqualTo(1L);
        assertThat(adminJdbc.queryForObject("SELECT last_sequence FROM ma_event_stream WHERE tenant_id = ?"
                + " AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''",
                Long.class, tenant, session)).isEqualTo(2L);
        assertThat(MySqlLockProbe.innodbDeadlocks(adminJdbc) - deadlocks).as("InnoDB deadlocks").isZero();
    }

    private void insertPublicEvent(String tenant, String session, long sequence, String turnId,
            String eventType, String dataJson) {
        adminJdbc.update("INSERT INTO ma_public_event (tenant_id, session_id, stream_kind, stream_id,"
                        + " sequence_id, event_id, turn_id, event_type, data_json, is_terminal, source_key, gmt_create)"
                        + " VALUES (?, ?, 'SESSION', '', ?, ?, ?, ?, ?, 0, ?, ?)",
                tenant, session, sequence, "evt-" + session + "-" + sequence, turnId, eventType, dataJson,
                ManagedSchemaKeys.identity("src:" + session + ":" + sequence), sequence);
    }

    private CommitTransactionRequest activityRequest(ExtensionRecordJournal journal) {
        var parts = JSON.createArrayNode();
        parts.addObject().putObject("functionCall").put("id", "call-0").put("name", "read_file").putObject("args");
        return activityMessage(journal, "assistant", "assistant", evidence("message:assistant"), parts);
    }

    private CommitTransactionRequest activityResultRequest(String tenant, String session,
            ExtensionRecordJournal journal) {
        ObjectNode evidence = evidence("message:results");
        var parts = JSON.createArrayNode();
        ObjectNode call = JSON.createObjectNode().put("id", "call-0").put("name", "read_file");
        ObjectNode fact = ManagedActivityDiagnostics.request(tenant, session, "assistant", 0, call, 1, 1000);
        fact.remove(List.of("requestSequence", "requestedAt"));
        fact.put("toolKind", "builtin").put("admission", "allowed").put("execution", "success").put("delivery", "complete");
        evidence.withArray("observations").add(fact);
        parts.addObject().putObject("functionResponse").put("id", "call-0").put("name", "read_file").putObject("response");
        return activityMessage(journal, "results", "tool_result", evidence, parts);
    }

    private CommitTransactionRequest activityMessage(ExtensionRecordJournal journal, String id, String role,
            ObjectNode evidence, JsonNode parts) {
        ObjectNode message = JSON.createObjectNode().put("uuid", id).put("type", role);
        message.putObject("message").set("parts", parts);
        byte[] body = ExtensionRecordJournal.bytes(message);
        CommitResource content = resource("managed-message", body);
        CommitResource diagnostics = resource(ManagedActivityDiagnostics.KIND, ExtensionRecordJournal.bytes(evidence));
        var base = journal.request("commitMessage", id, body, 1000, event -> {
            event.put("kind", "message.committed").put("eventId", "message:" + id);
            ObjectNode payload = event.putObject("payload").put("messageId", id).put("role", role).putNull("parentMessageId");
            payload.set("contentRef", ManagedExtensionRecordStoreTest.hookRef(content));
            payload.set("diagnosticsRef", ManagedExtensionRecordStoreTest.hookRef(diagnostics));
        }, lines -> lines);
        return new CommitTransactionRequest(base.workspaceId(), base.writerId(), base.writerGeneration(),
                base.expectedJournalRevision(), base.expectedCommittedSequence(), base.transactionId(),
                base.operation(), base.commandId(),
                ManagedActivityDiagnostics.commitDigest(content.digest(), ManagedExtensionRecordStoreTest.hookRef(diagnostics)),
                base.firstSequence(), base.lastSequence(), base.eventCount(), base.eventsDigest(),
                base.previousCommitDigest(), base.commitDigest(), base.activationEpoch(),
                base.latestCheckpointResourceId(), base.recordCount(), base.recordBytesBase64(),
                base.recordDigest(), List.of(content, diagnostics));
    }

    private static CommitResource resource(String kind, byte[] body) {
        String digest = ExtensionRecordJournal.sha256(body);
        return new CommitResource(kind + ":" + digest, kind, 1, body.length, digest,
                Base64.getEncoder().encodeToString(body));
    }

    private static ObjectNode evidence(String source) {
        ObjectNode value = JSON.createObjectNode().put("schemaVersion", 1).put("reducerVersion", 1)
                .put("epochId", "epoch-1").put("startEventId", "message:assistant").put("sourceEventId", source)
                .put("omittedObservationCount", 0);
        value.putArray("observations");
        value.putArray("coverageReasons");
        return value;
    }

    /** Runs {@code body} in the transaction that {@code method}'s own annotation starts in production. */
    private <T> T inTransactionOf(Class<?> type, String method, int parameterCount, Supplier<T> body) {
        var target = Arrays.stream(type.getMethods())
                .filter(candidate -> candidate.getName().equals(method)
                        && candidate.getParameterCount() == parameterCount)
                .findFirst().orElseThrow();
        var attribute = new AnnotationTransactionAttributeSource().getTransactionAttribute(target, type);
        assertThat(attribute).as("%s.%s/%d transaction", type.getSimpleName(), method, parameterCount).isNotNull();
        return new TransactionTemplate(new DataSourceTransactionManager(database.source()), attribute)
                .execute(status -> body.get());
    }

    // Verifies no declarative @Transactional wraps the method (auto-committed or programmatically transactional).
    private <T> T withoutTransaction(Class<?> type, String method, int parameterCount, Supplier<T> body) {
        var target = Arrays.stream(type.getMethods())
                .filter(candidate -> candidate.getName().equals(method)
                        && candidate.getParameterCount() == parameterCount)
                .findFirst().orElseThrow();
        assertThat(new AnnotationTransactionAttributeSource().getTransactionAttribute(target, type))
                .as("%s.%s/%d transaction", type.getSimpleName(), method, parameterCount).isNull();
        return body.get();
    }

    /**
     * Synchronizes concurrent operations at a chosen SQL prefix and records any
     * non-record (gap / next-key) InnoDB locks held by each transaction.
     */
    private final class PausingJdbc extends ManagedSchemaJdbcTemplate {
        private final List<String> rangeLocks = new CopyOnWriteArrayList<>();
        private final List<Integer> transactionIsolations = new CopyOnWriteArrayList<>();
        private final Set<Thread> pausedThreads = ConcurrentHashMap.newKeySet();
        private volatile String pauseOn;
        private volatile boolean pauseAfter;
        private volatile List<String> observedTables = List.of();
        private volatile CyclicBarrier together;

        PausingJdbc(DataSource source) {
            super(source);
        }

        @Override
        public int update(String sql, Object... arguments) {
            if (!pauseAfter && shouldPause(sql)) {
                recordRangeLocksAndAwait();
            }
            int updated = super.update(sql, arguments);
            if (pauseAfter && shouldPause(sql)) {
                recordRangeLocksAndAwait();
            }
            return updated;
        }

        private boolean shouldPause(String sql) {
            return pauseOn != null && sql.startsWith(pauseOn) && pausedThreads.add(Thread.currentThread());
        }

        private void recordRangeLocksAndAwait() {
            if (TransactionSynchronizationManager.isActualTransactionActive()) {
                Integer isolation = TransactionSynchronizationManager.getCurrentTransactionIsolationLevel();
                transactionIsolations.add(isolation == null ? TransactionDefinition.ISOLATION_DEFAULT : isolation);
            }
            String placeholders = String.join(", ", observedTables.stream().map(ignored -> "?").toList());
            rangeLocks.addAll(super.queryForList("SELECT CONCAT_WS(' ', OBJECT_NAME, INDEX_NAME, LOCK_MODE, LOCK_DATA)"
                            + " FROM performance_schema.data_locks WHERE THREAD_ID = PS_CURRENT_THREAD_ID()"
                            + " AND OBJECT_NAME IN (" + placeholders + ") AND LOCK_TYPE = 'RECORD'"
                            + " AND LOCK_MODE NOT LIKE '%REC_NOT_GAP%'",
                    String.class, observedTables.toArray()));
            try {
                together.await(10, TimeUnit.SECONDS);
            } catch (Exception interrupted) {
                throw new IllegalStateException("Peer never reached " + pauseOn, interrupted);
            }
        }

        <T> List<T> beforeUpdate(String statement, List<String> tables, List<String> sessions,
                Function<String, T> operation) throws Exception {
            return runAtOnce(statement, false, tables, sessions, operation);
        }

        <T> List<T> afterUpdate(String statement, List<String> tables, List<String> sessions,
                Function<String, T> operation) throws Exception {
            return runAtOnce(statement, true, tables, sessions, operation);
        }

        private <T> List<T> runAtOnce(String statement, boolean after, List<String> tables, List<String> sessions,
                Function<String, T> operation) throws Exception {
            pausedThreads.clear();
            transactionIsolations.clear();
            observedTables = tables;
            pauseAfter = after;
            together = new CyclicBarrier(sessions.size());
            pauseOn = statement;
            try (var executor = Executors.newFixedThreadPool(sessions.size())) {
                List<Future<T>> running = sessions.stream()
                        .map(session -> executor.submit(() -> operation.apply(session))).toList();
                List<T> results = new ArrayList<>();
                for (Future<T> result : running) {
                    try {
                        results.add(result.get(30, TimeUnit.SECONDS));
                    } catch (TimeoutException stuck) {
                        throw new AssertionError(MySqlLockProbe.describeLockWaits(adminJdbc,
                                adminJdbc.queryForObject("SELECT DATABASE()", String.class)), stuck);
                    }
                }
                assertThat(pausedThreads).as("concurrent sessions synchronized at %s", statement)
                        .hasSize(sessions.size());
                return results;
            } finally {
                pauseOn = null;
                pausedThreads.clear();
            }
        }
    }
}
