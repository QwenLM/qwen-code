package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedContextCompressionOperationTest {
    protected ManagedSchemaJdbcTemplate jdbc;
    protected ManagedAgentStore store;
    private TransactionTemplate transactions;
    private LockOrderProbeDataSource probe;
    protected String session;

    @BeforeEach
    void setUp() {
        probe = new LockOrderProbeDataSource(testDataSource());
        ManagedSchema.initialize(probe);
        jdbc = new ManagedSchemaJdbcTemplate(probe);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(probe));
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES ('tenant', 'workspace', 1, 'storage',"
                + " 'Workspace', 'config', 'policy', 'ACTIVE')");
        for (String actor : List.of("creator", "operator")) {
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, ?, ?, 'OPERATOR')", "tenant", "workspace", actor.getBytes(StandardCharsets.UTF_8));
        }
        session = tx(() -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant")
                .actorId("creator")
                .idempotencyKey("create")
                .requestDigest("create-digest")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build()).sessionId());
    }

    protected javax.sql.DataSource testDataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:context-compression-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }

    @Test
    void durableAdmissionCreatesNoTurnAndHoldsTheExecutionBarrier() {
        var admission = admit("key", "digest", 0, true);
        assertThat(admission.operation().kind()).isEqualTo(OperationKind.CONTEXT_COMPRESSION);
        assertThat(admission.operation().state()).isEqualTo("PENDING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn", Integer.class)).isZero();
        assertThat(store.contextCompressionState("tenant", session).compactionRevision()).isZero();
        assertThat(store.contextCompressionState("tenant", session).operationId())
                .isEqualTo(admission.operation().operationId());
        assertThat(store.contextCompressionStates("tenant", List.of(session)).get(session))
                .isEqualTo(store.contextCompressionState("tenant", session));
        assertThatThrownBy(() -> tx(() -> store.insertTurnCommand("tenant", "SUBMIT", "turn", "digest",
                session, List.of(), "payload"))).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_context_busy"));
        assertThat(store.requireSession("tenant", session).workspace().getContextRevision()).isEqualTo(1);
    }

    @Test
    void actorScopedReplayPrecedesMutableRoleCapabilityAndBusyChecks() {
        var first = admit("key", "digest", 0, true);
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE actor_id = ?",
                "operator".getBytes(StandardCharsets.UTF_8));
        var replay = admit("key", "digest", 0, false);
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.operation().operationId()).isEqualTo(first.operation().operationId());
        assertThatThrownBy(() -> admit("key", "different", 0, false))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        assertThatThrownBy(() -> admit("other", "digest", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_operation_forbidden"));
        jdbc.update("DELETE FROM ma_workspace_access WHERE actor_id = ?", "operator".getBytes(StandardCharsets.UTF_8));
        assertThatThrownBy(() -> admit("key", "digest", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
    }

    @Test
    void staleCompactionRevisionAndConcurrentCompressionRefuse() {
        assertThatThrownBy(() -> admit("stale", "stale", 1, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("compaction_revision_conflict"));
        admit("first", "first", 0, true);
        assertThatThrownBy(() -> admit("second", "second", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_context_busy"));
    }

    @Test
    void unknownAcceptanceIsDurableAndAStaleClaimCannotSettleIt() {
        String id = admit("first", "first", 0, true).operation().operationId();
        var first = tx(() -> store.claimContextCompression("tenant", session, id, "first", Duration.ofMinutes(1)))
                .orElseThrow();
        assertThat(tx(() -> store.markContextCompressionSubmitted(first, "first"))).isTrue();
        tx(() -> {
            store.awaitContextCompression(first, "first", false, null, 0);
            return null;
        });
        var parked = store.findOperation("tenant", session, id).orElseThrow();
        assertThat(parked.state()).isEqualTo("RECOVERY_BLOCKED");
        assertThat(parked.admissionStage()).isEqualTo("HARNESS_SUBMITTED");
        assertThat(parked.failureCode()).isEqualTo("context_compression_acceptance_unknown");
        var second = tx(() -> store.claimContextCompression("tenant", session, id, "second", Duration.ofMinutes(1)))
                .orElseThrow();
        assertThat(second.claimGeneration()).isGreaterThan(first.claimGeneration());
        assertThat(tx(() -> store.settleContextCompression(first, "first", "noop", null, null))).isFalse();
        assertThat(tx(() -> store.settleContextCompression(second, "second", "noop", null, null))).isTrue();
        assertThat(store.contextCompressionState("tenant", session).operationId()).isNull();
        assertThat(store.contextCompressionState("tenant", session).compactionRevision()).isZero();
    }

    @Test
    void contextCompactedRecordsOneIdempotentPublicEvent() {
        Map<String, Object> meta = Map.of("phase", "done", "originalTokenCount", 200L,
                "newTokenCount", 80L, "newTokenCountIsEstimated", true);
        tx(() -> {
            store.recordContextCompacted("tenant", session, 5L, meta);
            store.recordContextCompacted("tenant", session, 5L, meta);
            return null;
        });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND event_type = 'context.compacted'", Integer.class,
                "tenant", session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT data_json FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND event_type = 'context.compacted'", String.class,
                "tenant", session)).contains("compactionRevision").contains("originalTokenCount");
    }

    @Test
    void compressedSettlementRecordsContextCompactedWithTheSettlement() {
        String id = admit("atomic", "atomic", 0, true).operation().operationId();
        var operation = tx(() -> store.claimContextCompression("tenant", session, id, "owner",
                Duration.ofMinutes(1))).orElseThrow();
        assertThat(tx(() -> store.markContextCompressionSubmitted(operation, "owner"))).isTrue();
        Map<String, Object> meta = Map.of("phase", "done", "originalTokenCount", 200L,
                "newTokenCount", 80L, "newTokenCountIsEstimated", true);
        assertThat(tx(() -> store.settleContextCompression(operation, "owner", "compressed",
                7L, null, meta))).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND event_type = 'context.compacted'", Integer.class,
                "tenant", session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT data_json FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND event_type = 'context.compacted'", String.class,
                "tenant", session)).contains("\"compactionRevision\":7").contains("200");
        assertThat(tx(() -> store.settleContextCompression(operation, "owner", "compressed",
                7L, null, meta))).isFalse();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND event_type = 'context.compacted'", Integer.class,
                "tenant", session)).isEqualTo(1);
    }

    @Test
    void noopSettlementWithSixArgumentsDoesNotRecordContextCompacted() {
        assertNonCompressedSettlementDoesNotRecord("noop", null);
    }

    @Test
    void failedSettlementWithSixArgumentsDoesNotRecordContextCompacted() {
        assertNonCompressedSettlementDoesNotRecord("failed", "test_failure");
    }

    private void assertNonCompressedSettlementDoesNotRecord(String outcome, String failureCode) {
        String token = "gate-" + outcome;
        String id = admit(token, token, 0, true).operation().operationId();
        var operation = tx(() -> store.claimContextCompression("tenant", session, id, "owner",
                Duration.ofMinutes(1))).orElseThrow();
        assertThat(tx(() -> store.markContextCompressionSubmitted(operation, "owner"))).isTrue();
        Map<String, Object> meta = Map.of("phase", "done", "originalTokenCount", 200L,
                "newTokenCount", 80L, "newTokenCountIsEstimated", true);
        assertThat(tx(() -> store.settleContextCompression(operation, "owner", outcome,
                9L, failureCode, meta))).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND event_type = 'context.compacted'", Integer.class,
                "tenant", session)).isZero();
    }

    @Test
    void aRevokedInitiatorIsRefusedBeforeSubmissionAndReleasesTheBarrier() {
        String id = admit("before-send", "before-send", 0, true).operation().operationId();
        var operation = tx(() -> store.claimContextCompression("tenant", session, id, "owner", Duration.ofMinutes(1)))
                .orElseThrow();
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE actor_id = ?",
                "operator".getBytes(StandardCharsets.UTF_8));
        assertThat(tx(() -> store.markContextCompressionSubmitted(operation, "owner"))).isFalse();
        assertThat(store.findOperation("tenant", session, id).orElseThrow().state()).isEqualTo("FAILED");
        assertThat(store.contextCompressionState("tenant", session).operationId()).isNull();
    }

    @Test
    void revokedInitiatorCannotSendOrCommitAndAcceptedWorkKeepsItsBarrier() {
        String id = admit("authority", "authority", 0, true).operation().operationId();
        var operation = tx(() -> store.claimContextCompression("tenant", session, id, "owner", Duration.ofMinutes(1)))
                .orElseThrow();
        assertThat(tx(() -> store.markContextCompressionSubmitted(operation, "owner"))).isTrue();
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE actor_id = ?",
                "operator".getBytes(StandardCharsets.UTF_8));
        assertThatThrownBy(() -> tx(() -> {
            store.requireContextCompressionCommit("tenant", session, id);
            return null;
        })).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("context_compression_authorization_revoked"));
        assertThat(store.contextCompressionState("tenant", session).operationId()).isEqualTo(id);
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR' WHERE actor_id = ?",
                "operator".getBytes(StandardCharsets.UTF_8));
        tx(() -> {
            store.requireContextCompressionCommit("tenant", session, id);
            return null;
        });
    }

    @Test
    @Timeout(25)
    void compressedSettlementAndExtensionIdleCheckDoNotDeadlock() throws Exception {
        String id = admit("race", "race", 0, true).operation().operationId();
        var operation = tx(() -> store.claimContextCompression("tenant", session, id, "owner",
                Duration.ofMinutes(1))).orElseThrow();
        assertThat(tx(() -> store.markContextCompressionSubmitted(operation, "owner"))).isTrue();
        Map<String, Object> meta = Map.of("phase", "done", "originalTokenCount", 200L,
                "newTokenCount", 80L, "newTokenCountIsEstimated", true);
        probe.enabled = true;
        try (var executor = Executors.newFixedThreadPool(2)) {
            Future<String> configuration = executor.submit(() -> {
                Thread.currentThread().setName("config");
                try {
                    tx(() -> store.requireMcpManagement("tenant", "operator", session, "config-operation"));
                    return "accepted";
                } catch (ManagedAgentException error) {
                    return error.getCode();
                }
            });
            try {
                assertThat(probe.configPaused.await(10, TimeUnit.SECONDS)).isTrue();
                Future<Boolean> settlement = executor.submit(() -> {
                    Thread.currentThread().setName("settle");
                    return tx(() -> store.settleContextCompression(operation, "owner", "compressed",
                            42L, null, meta));
                });
                assertThat(probe.settlementAdvanced.await(10, TimeUnit.SECONDS)).isTrue();
                probe.releaseConfig.countDown();
                assertThat(settlement.get(20, TimeUnit.SECONDS)).isTrue();
                assertThat(configuration.get(20, TimeUnit.SECONDS)).isEqualTo("session_context_busy");
            } finally {
                probe.releaseConfig.countDown();
            }
        } finally {
            probe.enabled = false;
        }
        assertThat(store.findOperation("tenant", session, id).orElseThrow().state()).isEqualTo("COMPLETED");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND event_type = 'context.compacted'", Integer.class,
                "tenant", session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT data_json FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND event_type = 'context.compacted'", String.class,
                "tenant", session)).contains("\"compactionRevision\":42");
    }

    protected com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission admit(
            String key, String digest, long revision, boolean supported) {
        return tx(() -> store.beginContextCompression("tenant", session, "operator", "operator-digest",
                key, digest, revision, supported));
    }

    protected <T> T tx(Supplier<T> action) {
        return transactions.execute(status -> action.get());
    }

    private static final class LockOrderProbeDataSource extends DelegatingDataSource {
        private volatile boolean enabled;
        private final CountDownLatch configPaused = new CountDownLatch(1);
        private final CountDownLatch releaseConfig = new CountDownLatch(1);
        private final CountDownLatch settlementAdvanced = new CountDownLatch(1);

        LockOrderProbeDataSource(javax.sql.DataSource source) {
            super(source);
        }

        @Override
        public Connection getConnection() throws SQLException {
            return wrap(super.getConnection());
        }

        @Override
        public Connection getConnection(String user, String password) throws SQLException {
            return wrap(super.getConnection(user, password));
        }

        private Connection wrap(Connection connection) {
            return (Connection) Proxy.newProxyInstance(getClass().getClassLoader(),
                    new Class<?>[] {Connection.class}, (proxy, method, arguments) -> {
                        Object result = invoke(connection, method, arguments);
                        if (result instanceof PreparedStatement statement
                                && method.getName().equals("prepareStatement") && arguments != null
                                && arguments.length == 1 && arguments[0] instanceof String sql) {
                            return statement(statement, sql);
                        }
                        return result;
                    });
        }

        private PreparedStatement statement(PreparedStatement statement, String raw) {
            String sql = raw.replaceAll("\\s+", " ").trim().toLowerCase(Locale.ROOT);
            return (PreparedStatement) Proxy.newProxyInstance(getClass().getClassLoader(),
                    new Class<?>[] {PreparedStatement.class}, (proxy, method, arguments) -> {
                        if (!enabled || !method.getName().startsWith("execute")) {
                            return invoke(statement, method, arguments);
                        }
                        String thread = Thread.currentThread().getName();
                        if ("config".equals(thread)
                                && sql.startsWith("select operation_id from ma_operation")) {
                            configPaused.countDown();
                            if (!releaseConfig.await(20, TimeUnit.SECONDS)) {
                                throw new AssertionError("Configuration idle check was not released");
                            }
                            return invoke(statement, method, arguments);
                        }
                        if ("settle".equals(thread)) {
                            boolean advancesAfter = sql.startsWith("update ma_operation ");
                            if (!advancesAfter) {
                                settlementAdvanced.countDown();
                            }
                            Object value = invoke(statement, method, arguments);
                            if (advancesAfter) {
                                settlementAdvanced.countDown();
                            }
                            return value;
                        }
                        return invoke(statement, method, arguments);
                    });
        }

        private static Object invoke(Object target, Method method, Object[] arguments) throws Throwable {
            try {
                return method.invoke(target, arguments);
            } catch (InvocationTargetException error) {
                throw error.getCause();
            }
        }
    }
}
