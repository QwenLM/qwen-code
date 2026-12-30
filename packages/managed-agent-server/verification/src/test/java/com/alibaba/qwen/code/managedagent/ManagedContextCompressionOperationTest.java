package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WakeStamp;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.session.ContextCompressionCoordinator;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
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
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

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

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void cleanIdleSuspendedSessionAdmitsCompressionAndSupportsRetryAfterWakeUp(boolean wakeStamped) {
        String token = "writer-token-" + wakeStamped + "-0123456789abcdef";
        sealCleanIdleSuspension(token, wakeStamped, false);

        assertThatThrownBy(() -> admit("stale-sealed", "stale-sealed", 1, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("compaction_revision_conflict"));
        assertThatThrownBy(() -> tx(() -> store.beginContextCompression("tenant", session, "outsider",
                "outsider-digest", "outsider-key", "outsider-digest", 0, true)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_not_found"));

        var admitted = admit("suspended-key", "suspended-digest", 0, true);
        assertThat(admitted.replayed()).isFalse();
        assertThat(admitted.operation().state()).isEqualTo("PENDING");
        assertThat(admitted.operation().createdAt()).isGreaterThan(0L);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn", Integer.class)).isZero();

        // Execution barrier holds against concurrent Turn and duplicate compression.
        assertThatThrownBy(() -> tx(() -> store.insertTurnCommand("tenant", "SUBMIT", "turn-during-compress",
                "turn-digest", session, List.of(), "payload")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_context_busy"));
        assertThatThrownBy(() -> admit("second-suspended", "second-suspended", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_context_busy"));

        // Same-key replay works before wake-up and after wake-up + completion.
        var beforeWakeReplay = admit("suspended-key", "suspended-digest", 0, true);
        assertThat(beforeWakeReplay.replayed()).isTrue();
        assertThat(beforeWakeReplay.operation().operationId()).isEqualTo(admitted.operation().operationId());

        // Simulate Harness wake-up acquiring writer and completing compression at revision 5.
        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        tx(() -> privateStore.acquireWriter("tenant", session, token,
                new AcquireWriterRequest("workspace", "writer-2", 60_000L)));
        var claimed = tx(() -> store.claimContextCompression("tenant", session,
                admitted.operation().operationId(), "owner", Duration.ofMinutes(1))).orElseThrow();
        assertThat(tx(() -> store.markContextCompressionSubmitted(claimed, "owner"))).isTrue();
        jdbc.update("UPDATE ma_session_record SET revision = 5, settled_at = 2"
                + " WHERE tenant_id = 'tenant' AND session_id = ? AND domain = 'hosted_context_compaction'"
                + " AND record_id = 'latest'", session);
        assertThat(tx(() -> store.settleContextCompression(claimed, "owner", "compressed", 5L, null))).isTrue();

        var afterWakeReplay = admit("suspended-key", "suspended-digest", 0, true);
        assertThat(afterWakeReplay.replayed()).isTrue();
        assertThat(afterWakeReplay.operation().state()).isEqualTo("COMPLETED");
        assertThatThrownBy(() -> admit("after-wake-stale", "after-wake-stale", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("compaction_revision_conflict"));
        var afterWakeFresh = admit("after-wake-fresh", "after-wake-fresh", 5, true);
        assertThat(afterWakeFresh.replayed()).isFalse();
        assertThat(afterWakeFresh.operation().state()).isEqualTo("PENDING");
    }

    @Test
    void residentActiveHeadAdmitsCompressionAndBlocksQueuedMessagesAndNonOpenHeads() {
        String token = "writer-token-resident-0123456789abcdef";
        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        tx(() -> privateStore.acquireWriter("tenant", session, token,
                new AcquireWriterRequest("workspace", "writer-1", 60_000L)));
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id,"
                + " revision, record_resource_id, gmt_create, settled_at, first_sequence, record_kind)"
                + " VALUES ('tenant', 'workspace', ?, 'hosted_context_compaction', 'latest', 0, 'res-empty', 1, 1, 0, 'DOMAIN')",
                session);

        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                + " actor_id, input_json, state) VALUES ('tenant', ?, 'msg-active', 1, 1, 'operator', '[]', 'queued')",
                session);
        assertThatThrownBy(() -> admit("resident-queued", "resident-queued", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_context_busy"));
        jdbc.update("DELETE FROM ma_user_message WHERE tenant_id = 'tenant' AND session_id = ?", session);

        jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING' WHERE tenant_id = 'tenant' AND session_id = ?",
                session);
        assertThatThrownBy(() -> admit("resident-draining", "resident-draining", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_context_busy"));
        jdbc.update("UPDATE ma_session_head SET phase = 'OPEN' WHERE tenant_id = 'tenant' AND session_id = ?",
                session);

        jdbc.update("UPDATE ma_session_head SET recovery_status = 'RECOVERY_BLOCKED'"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", session);
        assertThatThrownBy(() -> admit("resident-recovery-blocked", "resident-recovery-blocked", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_context_busy"));
        jdbc.update("UPDATE ma_session_head SET recovery_status = 'READY'"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", session);

        jdbc.update(
                "INSERT INTO ma_runtime_session (scope_id, runtime_session_id, tenant_id, workspace_id,"
                        + " workspace_generation, canonical_cwd, capability_digest, isolation_class,"
                        + " harness_session_id, turn_kind, binding_id, runtime_generation, session_state,"
                        + " record_version, last_active_at) VALUES (?, 'rt-active-shell', 'tenant', 'workspace',"
                        + " ?, '.', ?, 'standard', ?, 'terminal', 'binding-1', 1, 'RELEASED', 1, 0)",
                "scope-active-shell".getBytes(StandardCharsets.UTF_8), "1".getBytes(StandardCharsets.UTF_8),
                "cap".getBytes(StandardCharsets.UTF_8), session);
        jdbc.update(
                "INSERT INTO ma_tool_execution (execution_call_id, idempotency_key, binding_id,"
                        + " runtime_generation, harness_session_id, runtime_session_id, turn_id, tool_call_id,"
                        + " request_digest, reference_json, execution_state, last_sequence, is_cancel_requested,"
                        + " dispatch_generation, record_version) VALUES ('call-active-shell', 'idem-active-shell',"
                        + " 'binding-1', 1, ?, 'rt-active-shell', 'turn-1', 'cmd-active-1', 'sha256:digest', '{}',"
                        + " 'PREPARED', 0, 0, 0, 0)", session);
        assertThatThrownBy(() -> admit("resident-user-shell", "resident-user-shell", 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_context_busy"));
        jdbc.update("DELETE FROM ma_tool_execution WHERE execution_call_id = 'call-active-shell'");
        jdbc.update("DELETE FROM ma_runtime_session WHERE runtime_session_id = 'rt-active-shell'");

        var admitted = admit("resident-ok", "resident-ok", 0, true);
        assertThat(admitted.operation().state()).isEqualTo("PENDING");
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "unreleased-activation",
            "lagging-activation-projection",
            "recovery-blocked-head",
            "non-open-phase",
            "wake-seal-background",
            "wake-pending-unstamped",
            "wake-pending-stamped",
            "lagging-wake-projection",
            "stale-wake-seal",
            "parked-prompt-id",
            "parked-until",
            "parked-approval-revision",
            "parked-owner",
            "retained-runtime",
            "user-shell-hold",
            "staged-wake",
            "live-domain-run",
            "unsettled-child-run",
            "unsettled-monitor-run",
            "unsettled-hook",
            "unsettled-history-maintenance",
            "owed-cleanup",
            "queued-user-message",
            "claimed-user-message",
            "recovery-blocked-user-message",
            "active-turn",
            "recovery-blocked-turn",
            "decidable-action",
            "missing-head-after-attach",
            "missing-head-after-epoch",
            "closed"
    })
    void unsafeOrBusySealedSessionRefusesCompressionFailClosed(String shape) {
        if ("missing-head-after-attach".equals(shape)) {
            jdbc.update("UPDATE ma_session SET harness_boot_id = 'boot-old' WHERE tenant_id = 'tenant' AND session_id = ?",
                    session);
        } else if ("missing-head-after-epoch".equals(shape)) {
            jdbc.update("UPDATE ma_session SET harness_event_epoch = 'epoch-old'"
                    + " WHERE tenant_id = 'tenant' AND session_id = ?", session);
        } else {
            String token = "writer-token-" + shape + "-0123456789abcdef";
            sealCleanIdleSuspension(token, !"wake-pending-unstamped".equals(shape),
                    "wake-pending-stamped".equals(shape));
        }
        switch (shape) {
            case "unreleased-activation" -> jdbc.update(
                    "UPDATE ma_session_head SET activation_phase = 'active' WHERE tenant_id = 'tenant' AND session_id = ?",
                    session);
            case "lagging-activation-projection" -> jdbc.update(
                    "UPDATE ma_session_head SET activation_head_revision = 0 WHERE tenant_id = 'tenant' AND session_id = ?",
                    session);
            case "recovery-blocked-head" -> jdbc.update(
                    "UPDATE ma_session_head SET recovery_status = 'RECOVERY_BLOCKED' WHERE tenant_id = 'tenant' AND session_id = ?",
                    session);
            case "non-open-phase" -> jdbc.update(
                    "UPDATE ma_session_head SET phase = 'LIFECYCLE_ONLY' WHERE tenant_id = 'tenant' AND session_id = ?",
                    session);
            case "wake-seal-background" -> jdbc.update(
                    "UPDATE ma_session_head SET wake_seal_background = 1 WHERE tenant_id = 'tenant' AND session_id = ?",
                    session);
            case "wake-pending-unstamped" -> jdbc.update(
                    "UPDATE ma_session_head SET is_wake_pending = 1, wake_seal_revision = NULL"
                            + " WHERE tenant_id = 'tenant' AND session_id = ?", session);
            case "wake-pending-stamped" -> {
                // Already sealed with wakePending = true.
            }
            case "lagging-wake-projection" -> jdbc.update(
                    "UPDATE ma_session_head SET wake_head_revision = 0 WHERE tenant_id = 'tenant' AND session_id = ?",
                    session);
            case "stale-wake-seal" -> jdbc.update(
                    "UPDATE ma_session_head SET wake_seal_revision = 0 WHERE tenant_id = 'tenant' AND session_id = ?",
                    session);
            case "parked-prompt-id" -> jdbc.update(
                    "UPDATE ma_session_head SET wake_seal_parked_prompt_id = 'prompt-1'"
                            + " WHERE tenant_id = 'tenant' AND session_id = ?", session);
            case "parked-until" -> jdbc.update(
                    "UPDATE ma_session_head SET wake_seal_parked_until = 9999999999999"
                            + " WHERE tenant_id = 'tenant' AND session_id = ?", session);
            case "parked-approval-revision" -> jdbc.update(
                    "UPDATE ma_session_head SET wake_seal_parked_approval_revision = 1"
                            + " WHERE tenant_id = 'tenant' AND session_id = ?", session);
            case "parked-owner" -> jdbc.update(
                    "UPDATE ma_session_head SET wake_seal_parked_owner = 'wake'"
                            + " WHERE tenant_id = 'tenant' AND session_id = ?", session);
            case "retained-runtime" -> jdbc.update(
                    "INSERT INTO ma_runtime_session (scope_id, runtime_session_id, tenant_id, workspace_id,"
                            + " workspace_generation, canonical_cwd, capability_digest, isolation_class,"
                            + " harness_session_id, turn_kind, binding_id, runtime_generation, session_state,"
                            + " record_version, last_active_at) VALUES (?, 'rt-1', 'tenant', 'workspace',"
                            + " ?, '.', ?, 'standard', ?, 'shell', 'binding-1', 1, 'ACTIVE', 1, 0)",
                    "scope-rt".getBytes(StandardCharsets.UTF_8), "1".getBytes(StandardCharsets.UTF_8),
                    "cap".getBytes(StandardCharsets.UTF_8), session);
            case "user-shell-hold" -> {
                jdbc.update(
                        "INSERT INTO ma_runtime_session (scope_id, runtime_session_id, tenant_id, workspace_id,"
                                + " workspace_generation, canonical_cwd, capability_digest, isolation_class,"
                                + " harness_session_id, turn_kind, binding_id, runtime_generation, session_state,"
                                + " record_version, last_active_at) VALUES (?, 'rt-shell', 'tenant', 'workspace',"
                                + " ?, '.', ?, 'standard', ?, 'terminal', 'binding-1', 1, 'RELEASED', 1, 0)",
                        "scope-shell".getBytes(StandardCharsets.UTF_8), "1".getBytes(StandardCharsets.UTF_8),
                        "cap".getBytes(StandardCharsets.UTF_8), session);
                jdbc.update(
                        "INSERT INTO ma_tool_execution (execution_call_id, idempotency_key, binding_id,"
                                + " runtime_generation, harness_session_id, runtime_session_id, turn_id, tool_call_id,"
                                + " request_digest, reference_json, execution_state, last_sequence, is_cancel_requested,"
                                + " dispatch_generation, record_version) VALUES ('call-shell', 'idem-shell', 'binding-1',"
                                + " 1, ?, 'rt-shell', 'turn-1', 'cmd-1', 'sha256:digest', '{}', 'PREPARED', 0, 0, 0, 0)",
                        session);
            }
            case "staged-wake" -> jdbc.update(
                    "INSERT INTO ma_runtime_stage (execution_call_id_hash, execution_call_id, delivery_seq,"
                            + " runtime_session_key, binding_id, runtime_generation, entry_kind, entry_json,"
                            + " is_wake_worthy, staged_bytes, gmt_create) VALUES (?, ?, 1, ?, ?, 1, 'terminal', '{}', 1, 0, 1)",
                    DigestUtils.sha256Hex("call-stage"),
                    "call-stage".getBytes(StandardCharsets.UTF_8),
                    ManagedSessionStore.sessionScopeKey("tenant", session),
                    "binding-1".getBytes(StandardCharsets.UTF_8));
            case "live-domain-run" -> jdbc.update(
                    "INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                            + " record_resource_id, gmt_create, record_kind, state, runtime_state)"
                            + " VALUES ('tenant', 'workspace', ?, 'shell', 'run-1', 1, 'res-run', 1, 'DOMAIN', 'running', 'ready')",
                    session);
            case "unsettled-child-run" -> jdbc.update(
                    "INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                            + " record_resource_id, gmt_create, record_kind)"
                            + " VALUES ('tenant', 'workspace', ?, 'child_run', 'child-1', 1, 'res-child', 1, 'DOMAIN')",
                    session);
            case "unsettled-monitor-run" -> jdbc.update(
                    "INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                            + " record_resource_id, gmt_create, record_kind)"
                            + " VALUES ('tenant', 'workspace', ?, 'monitor_run', 'mon-1', 1, 'res-mon', 1, 'DOMAIN')",
                    session);
            case "unsettled-hook" -> jdbc.update(
                    "INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                            + " record_resource_id, gmt_create, record_kind)"
                            + " VALUES ('tenant', 'workspace', ?, 'hook_execution', 'hook-1', 1, 'res-hook', 1, 'DOMAIN')",
                    session);
            case "unsettled-history-maintenance" -> jdbc.update(
                    "INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                            + " record_resource_id, gmt_create, record_kind)"
                            + " VALUES ('tenant', 'workspace', ?, 'history_maintenance', 'hm-1', 1, 'res-hm', 1, 'DOMAIN')",
                    session);
            case "owed-cleanup" -> {
                jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind,"
                                + " schema_version, byte_length, sha256, storage_kind, state, gmt_create, last_verified_at)"
                                + " VALUES ('tenant', 'workspace', ?, 'res-clean', 'cleanup', 1, 2, ?, 'MYSQL_INLINE', 'REFERENCED', 1, 1)",
                        session, "0".repeat(64));
                jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, tenant_id,"
                                + " workspace_id, session_id, resource_id, gmt_create, runtime_binding_id)"
                                + " VALUES ('HOSTED_CLEANUP', ?, 1, 'tenant', 'workspace', ?, 'res-clean', 1, 'binding-1')",
                        "cleanup-1".getBytes(StandardCharsets.UTF_8), session);
            }
            case "queued-user-message", "claimed-user-message", "recovery-blocked-user-message" -> {
                String msgState = shape.equals("queued-user-message") ? "queued"
                        : shape.equals("claimed-user-message") ? "claimed" : "recovery_blocked";
                jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                                + " actor_id, input_json, state) VALUES ('tenant', ?, 'msg-1', 1, 1, 'operator', '[]', ?)",
                        session, msgState);
            }
            case "active-turn" -> {
                var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "running"));
                tx(() -> store.insertTurnCommand("tenant", "SUBMIT_TURN", "running-turn", "digest-running",
                        session, input, SubmitHarnessTurn.computePayloadDigest(input)));
            }
            case "recovery-blocked-turn" -> {
                var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "blocked"));
                tx(() -> store.insertTurnCommand("tenant", "SUBMIT_TURN", "blocked-turn", "digest-blocked",
                        session, input, SubmitHarnessTurn.computePayloadDigest(input)));
                jdbc.update("UPDATE ma_turn SET status = 'RECOVERY_BLOCKED' WHERE tenant_id = 'tenant' AND session_id = ?",
                        session);
            }
            case "decidable-action" -> jdbc.update(
                    "INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id, revision, gmt_create,"
                            + " record_kind, state, action_id, action_version, options_json)"
                            + " VALUES ('tenant', ?, 'action', 'action-1', 1, 1, 'ACTION', 'requested', 'action-1', 1, ?)",
                    session, "{\"expiresAt\":" + (System.currentTimeMillis() + 100_000) + "}");
            case "missing-head-after-attach", "missing-head-after-epoch" -> {
                // Already populated harness_boot_id or harness_event_epoch without a head.
            }
            case "closed" -> jdbc.update(
                    "UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = 'tenant' AND session_id = ?", session);
            default -> throw new IllegalArgumentException(shape);
        }

        String expectedCode = "closed".equals(shape) ? "session_state_conflict" : "session_context_busy";
        assertThatThrownBy(() -> admit("refused-" + shape, "refused-" + shape, 0, true))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo(expectedCode));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'CONTEXT_COMPRESSION'",
                Integer.class)).isZero();
    }

    @Test
    void preSubmissionFailureWithdrawsUnclaimedClaimDemandAndReleasesBarrier() {
        String token = "writer-token-demand-0123456789abcdef";
        sealCleanIdleSuspension(token, true, false);
        jdbc.update("UPDATE ma_session SET harness_claim_requested_at = 12345"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", session);

        String id = admit("capacity-fail", "capacity-fail", 0, true).operation().operationId();
        var claimed = tx(() -> store.claimContextCompression("tenant", session, id, "owner", Duration.ofMinutes(1)))
                .orElseThrow();
        // A stale claim that fails to settle must leave claim demand intact.
        assertThat(tx(() -> store.settleContextCompression(claimed, "other-owner", "failed", null,
                "hosted_harness_capacity_unavailable"))).isFalse();
        assertThat(jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", Long.class, session)).isEqualTo(12345L);

        assertThat(tx(() -> store.settleContextCompression(claimed, "owner", "failed", null,
                "hosted_harness_capacity_unavailable"))).isTrue();
        assertThat(store.findOperation("tenant", session, id).orElseThrow().state()).isEqualTo("FAILED");
        assertThat(store.findOperation("tenant", session, id).orElseThrow().failureCode())
                .isEqualTo("hosted_harness_capacity_unavailable");
        assertThat(jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", Long.class, session)).isNull();
        assertThat(store.contextCompressionState("tenant", session).operationId()).isNull();

        // Settling capacity failure from HARNESS_SUBMITTED also withdraws demand and frees admission.
        jdbc.update("UPDATE ma_session SET harness_claim_requested_at = 67890"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", session);
        String submittedId = admit("capacity-submitted", "capacity-submitted", 0, true).operation().operationId();
        var submittedClaim = tx(() -> store.claimContextCompression("tenant", session, submittedId,
                "owner", Duration.ofMinutes(1))).orElseThrow();
        assertThat(tx(() -> store.markContextCompressionSubmitted(submittedClaim, "owner"))).isTrue();
        var refreshedSubmitted = store.findOperation("tenant", session, submittedId).orElseThrow();
        assertThat(refreshedSubmitted.admissionStage()).isEqualTo("HARNESS_SUBMITTED");
        assertThat(tx(() -> store.settleContextCompression(refreshedSubmitted, "owner", "failed", null,
                "hosted_harness_capacity_unavailable"))).isTrue();
        assertThat(jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", Long.class, session)).isNull();

        // A fresh request succeeds once capacity returns.
        var retried = admit("capacity-retry", "capacity-retry", 0, true);
        assertThat(retried.operation().state()).isEqualTo("PENDING");
    }

    @Test
    void retryContextCompressionPreparationResetsSubmittedStageAndIgnoresConfirmed() {
        String id = admit("retry-stage", "retry-stage", 0, true).operation().operationId();
        var claimed = tx(() -> store.claimContextCompression("tenant", session, id, "owner", Duration.ofMinutes(1)))
                .orElseThrow();
        assertThat(tx(() -> store.markContextCompressionSubmitted(claimed, "owner"))).isTrue();
        assertThat(tx(() -> store.retryContextCompressionPreparation(claimed, "owner", 0L))).isTrue();

        var reset = store.findOperation("tenant", session, id).orElseThrow();
        assertThat(reset.state()).isEqualTo("PENDING");
        assertThat(reset.admissionStage()).isEqualTo("JAVA_DURABLE");
        assertThat(reset.leaseOwner()).isNull();

        var confirmedClaim = tx(() -> store.claimContextCompression("tenant", session, id, "owner",
                Duration.ofMinutes(1))).orElseThrow();
        assertThat(tx(() -> store.markContextCompressionSubmitted(confirmedClaim, "owner"))).isTrue();
        assertThat(tx(() -> store.settleContextCompression(confirmedClaim, "owner", "noop", null, null))).isTrue();
        assertThat(tx(() -> store.retryContextCompressionPreparation(confirmedClaim, "owner", 0L))).isFalse();

        var confirmed = store.findOperation("tenant", session, id).orElseThrow();
        assertThat(confirmed.state()).isEqualTo("COMPLETED");
        assertThat(confirmed.admissionStage()).isEqualTo("HARNESS_CONFIRMED");
    }

    @Test
    void expiredClaimOnSubmittedPreExecutionWaitRecoversViaReclaimInsteadOfStranding() {
        String id = admit("lease-expire", "lease-expire", 0, true).operation().operationId();
        var records = new JdbcManagedExtensionRecordStore(jdbc, store);
        var harness = mock(HarnessConnector.class);
        when(harness.prepareContextCompression(eq("tenant"), eq(session), any()))
                .thenReturn(() -> {
                    jdbc.update("UPDATE ma_operation SET claim_until = 1 WHERE tenant_id = 'tenant'"
                            + " AND session_id = ? AND operation_id = ?", session, id);
                    throw new HarnessAttachmentLostFailure(new RuntimeException("404"));
                });
        var executor = mock(ExecutorService.class);
        doAnswer(invocation -> {
            invocation.<Runnable>getArgument(0).run();
            return null;
        }).when(executor).execute(any());
        var properties = new ManagedAgentProperties();
        properties.getHarness().setClaimDeadline(Duration.ofSeconds(60));
        var coordinator = new ContextCompressionCoordinator(
                store, records, harness, executor, Clock.systemUTC(), properties);

        coordinator.dispatch("tenant", session, id);

        var recovered = store.findOperation("tenant", session, id).orElseThrow();
        assertThat(recovered.state()).isEqualTo("PENDING");
        assertThat(recovered.admissionStage()).isEqualTo("JAVA_DURABLE");
        assertThat(recovered.failureCode()).isNull();
    }

    protected void sealCleanIdleSuspension(String token, boolean wakeStamped, boolean wakePending) {
        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var grant = tx(() -> privateStore.acquireWriter("tenant", session, token,
                new AcquireWriterRequest("workspace", "writer-1", 60_000L)));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, wake_head_revision = 1,"
                + " activation_phase = 'released', activation_head_revision = 1, is_wake_pending = 0"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", session);
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id,"
                + " revision, record_resource_id, gmt_create, settled_at, first_sequence, record_kind)"
                + " VALUES ('tenant', 'workspace', ?, 'hosted_context_compaction', 'latest', 0, 'res-empty', 1, 1, 0, 'DOMAIN')",
                session);
        // Seed excluded-state rows that real idle sessions retain so admit assertions pin the SQL filters.
        jdbc.update("INSERT INTO ma_runtime_session (scope_id, runtime_session_id, tenant_id, workspace_id,"
                + " workspace_generation, canonical_cwd, capability_digest, isolation_class,"
                + " harness_session_id, turn_kind, binding_id, runtime_generation, session_state,"
                + " record_version, last_active_at) VALUES (?, 'rt-released', 'tenant', 'workspace',"
                + " ?, '.', ?, 'standard', ?, 'shell', 'binding-released', 1, 'RELEASED', 1, 0)",
                "scope-released".getBytes(StandardCharsets.UTF_8), "1".getBytes(StandardCharsets.UTF_8),
                "cap".getBytes(StandardCharsets.UTF_8), session);
        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                + " actor_id, input_json, state) VALUES ('tenant', ?, 'msg-consumed', 99, 1, 'operator', '[]', 'consumed')",
                session);
        jdbc.update("INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id, revision, gmt_create,"
                + " record_kind, state, action_id, action_version, options_json)"
                + " VALUES ('tenant', ?, 'action', 'action-expired', 1, 1, 'ACTION', 'requested', 'action-expired', 1, ?)",
                session, "{\"expiresAt\":1}");
        WakeStamp wake = wakeStamped ? new WakeStamp(1, wakePending, 0, false, null) : null;
        tx(() -> privateStore.sealWriter("tenant", session, token,
                new SealWriterRequest("workspace", "writer-1", grant.writerGeneration(), wake)));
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
